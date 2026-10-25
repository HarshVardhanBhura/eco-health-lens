import { randomUUID } from 'crypto';
import { fetchFirstByBarcodes } from '../services/openFoodFacts.js';
import { matchByName, offIndexVersion, offProductFromEntry } from '../services/offIndex.js';
import { getSharedLabel, scheduleSharedLabelRead } from '../services/sharedLabels.js';
import { extractBarcodesFromBuffers, offHasUsableNutrition } from '../services/barcodeScan.js';
import { extractFromBrowserReads, extractFromProductImages } from '../services/imageOcr.js';
import { BROWSER_OCR_ENGINE, parseBrowserLabelReads } from '../services/browserLabelReads.js';
import { mergeProductData } from '../services/merge.js';
import { detectProductType } from '../scoring/detectProductType.js';
import { detectProduce, applyProduceNutrition } from '../scoring/produce.js';
import { detectWholeFood, applyWholeFoodNutrition } from '../scoring/wholeFoods.js';
import {
  detectCategoryHealth,
  applyCategoryHealthNutrition,
} from '../scoring/categoryHealth.js';
import { fetchProduceNutrition } from '../services/usdaFdc.js';
import { scoreAdditives, parseIngredientsWithSentiment } from '../scoring/ingredients.js';
import { buildHealthScore } from '../scoring/health.js';
import { buildEcoScore } from '../scoring/eco.js';
import { cacheKey, getCached, setCached } from '../services/cache.js';
import { OcrBusyError, ocrLimiter } from '../services/ocrLimiter.js';
import { OCR_TIME_SCALE } from '../services/ocrTiming.js';
import { paddleOcrWanted } from '../services/paddleOcr.js';
import { hasRichIngredientList } from '../scoring/ingredientInference.js';
import { buildMultiVariantAnalysis } from '../scoring/variants.js';
import {
  isConfidentLabelNutrition,
  isValidEan13,
  nutritionFieldCount,
  hasPackLabelSection,
  hasFullNutritionTable,
  hasCoreNutritionForScore,
} from '../scoring/nutritionParse.js';

const DISCLAIMER =
  'Informational only — not medical advice, not environmental certification, not affiliated with Amazon.';

/** Floor for the OCR budget after time spent queued for an OCR slot is deducted. */
const MIN_OCR_BUDGET_MS = 8_000;

/** Listing pages score many products at once; this many run in parallel. */
const BATCH_CONCURRENCY = 6;
export const MAX_BATCH_ITEMS = 24;

/**
 * Deep analyses (pack-image OCR) run as jobs the client polls, instead of one
 * request racing the host's timeout — OCR is no longer cut off part-way and
 * reported as "insufficient data". The budget grows on slow hosts (Render free
 * tier: 0.1 CPU). Jobs hold their payload (pack images) while queued, so the
 * queue stays short.
 */
const JOB_OCR_BUDGET_MS =
  Number(process.env.OCR_JOB_BUDGET_MS) || Math.min(240_000, 60_000 * OCR_TIME_SCALE);
const JOB_QUEUE = { maxQueue: Number(process.env.OCR_JOB_QUEUE) || 4, maxWaitMs: 15 * 60_000 };
const JOB_TTL_MS = 15 * 60_000;
const MAX_JOBS = 200;

/**
 * @param {object} payload
 */
export function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') return 'Invalid body';
  if (!payload.retailer) return 'retailer is required';
  if (!payload.asin && !payload.barcode) return 'asin or barcode is required';
  if (!payload.title && !payload.url) return 'title or url is required';
  return null;
}

/**
 * @param {object} merged
 * @param {string[]} sources
 */
function computeConfidence(merged, sources) {
  const hasOff = sources.includes('open_food_facts');
  const hasImageNutrition = Boolean(merged.nutrition?._fromImage);
  const hasCore = hasCoreNutritionForScore(merged.nutrition);
  const hasTableNutrition =
    merged.nutrition &&
    Object.keys(merged.nutrition).filter(
      (k) => !k.startsWith('_') && k !== 'per' && k !== 'pack_weight_g'
    ).length > 0 &&
    !merged.nutritionInferred;
  const hasInferredNutrition = Boolean(merged.nutritionInferred);
  const hasIngredients = (merged.ingredientsText || '').length > 10;
  const richIngredients = hasRichIngredientList(merged.ingredientsText || '');

  // Nutrition guessed from the ingredient list fills every core field, but it
  // is an estimate — never "high".
  if (hasInferredNutrition && !hasOff && !hasImageNutrition) {
    return richIngredients ? 'medium' : 'low';
  }
  // Matched by brand + name, not barcode: very likely the same product, never certain.
  if (hasOff && merged.offMatchedBy === 'name') return hasCore ? 'medium' : 'low';
  // Sparse OFF stubs (energy+fat only) must not look "medium/high".
  if (hasOff && hasCore && hasIngredients) return 'high';
  if ((hasImageNutrition || hasCore) && hasIngredients) return 'high';
  if (hasImageNutrition && richIngredients) return 'high';
  if (hasCore && hasOff) return 'medium';
  if (hasInferredNutrition && richIngredients) return 'medium';
  if (richIngredients && hasIngredients) return 'medium';
  if (hasCore && (hasTableNutrition || hasImageNutrition)) return 'medium';
  if (hasIngredients && hasCore) return 'medium';
  if (hasOff && !hasCore) return 'low';
  return 'low';
}

/**
 * @typedef {{
 *   ocrBudgetMs?: number,
 *   queue?: { maxQueue?: number, maxWaitMs?: number },
 *   onStart?: () => void,
 * }} AnalyzeOptions
 *   ocrBudgetMs: fixed OCR budget (background jobs; no client is waiting).
 *   queue: OCR-limiter overrides for this call. onStart: called when work begins.
 */

/**
 * Result cache key: the request's content plus the Open Food Facts index
 * build, so a refreshed index re-scores products instead of serving old matches.
 * @param {object} payload
 */
function resultKey(payload) {
  return `${cacheKey(payload)}:off-${offIndexVersion() || 'none'}`;
}

/**
 * @param {object} payload
 * @param {AnalyzeOptions} [options]
 */
export async function analyzeProduct(payload, options = {}) {
  const key = resultKey(payload);
  // A manual retry (forceRefresh) or a targeted gallery-image re-analysis must
  // re-run rather than return a previously cached (possibly weak) result.
  const bypassCache = payload.forceRefresh === true || payload.ocrSelectedOnly === true;
  const hit = bypassCache ? null : getCached(key);
  if (hit) return hit;

  // Requests carrying pack images run barcode decode + OCR, so they take a slot
  // from the OCR limiter (OcrBusyError when the server is saturated).
  const imageWork =
    payload.skipImageOcr !== true &&
    ((payload.productImageBuffers || []).length > 0 || (payload.productImages || []).length > 0);
  if (!imageWork) return runAnalysis(payload, key, 0, options);
  return ocrLimiter.run((waitedMs) => runAnalysis(payload, key, waitedMs, options), options.queue);
}

/**
 * @param {object} payload
 * @param {string} key cache key for this payload
 * @param {number} ocrWaitMs time spent queued for an OCR slot
 * @param {AnalyzeOptions} options
 */
async function runAnalysis(payload, key, ocrWaitMs, options) {
  options.onStart?.();
  let imageData = null;
  // Fresh fruit/veg has no barcode, label, or ingredient list — detect it early
  // so we can skip the (slow, pointless) image OCR and score it as a whole food.
  const produce = detectProduce(payload);
  const likelyFood =
    detectProductType(payload) !== 'non_food' ||
    Boolean(payload.nutrition) ||
    (payload.ingredientsText || '').length > 10 ||
    payload.rawHints?.hasNutrition ||
    payload.rawHints?.hasIngredients;
  const pageNutritionFields = payload.nutrition
    ? Object.keys(payload.nutrition).filter(
        (k) => !['per', 'pack_weight_g'].includes(k) && payload.nutrition[k] != null
      ).length
    : 0;
  const richPageData =
    pageNutritionFields >= 4 && (payload.ingredientsText || '').length > 15;

  const hasBuffers = (payload.productImageBuffers || []).length > 0;
  const skipHeavyOcr = payload.skipImageOcr === true;
  // The pack label as the extension read it on the user's device: its text is
  // parsed here instead of OCRing the uploads, and it only ever shapes this
  // request's result (browserLabelReads.js). The uploads are still decoded for
  // barcodes below.
  const browserReads = skipHeavyOcr ? null : parseBrowserLabelReads(payload.browserLabelReads);

  /** @type {string[]} */
  const pageBarcode =
    payload.barcode &&
    /^\d{8,14}$/.test(payload.barcode) &&
    (payload.barcode.length !== 13 || isValidEan13(payload.barcode))
      ? payload.barcode
      : null;
  if (payload.barcode && !pageBarcode) {
    console.warn('[EcoHealth] ignoring invalid page barcode:', payload.barcode);
  }
  const clientBarcode =
    payload.clientDetectedBarcode &&
    /^\d{8,14}$/.test(payload.clientDetectedBarcode) &&
    (payload.clientDetectedBarcode.length !== 13 ||
      isValidEan13(payload.clientDetectedBarcode))
      ? payload.clientDetectedBarcode
      : null;
  if (payload.clientDetectedBarcode && !clientBarcode) {
    console.warn('[EcoHealth] ignoring invalid client barcode:', payload.clientDetectedBarcode);
  }
  let barcodesToTry = [...new Set([pageBarcode, clientBarcode].filter(Boolean))];
  let offHit = barcodesToTry.length ? await fetchFirstByBarcodes(barcodesToTry) : null;

  // Fast barcode scan from pack photos BEFORE heavy nutrition-table OCR.
  // Strong retail EANs/UPCs from pack photos may override a page barcode;
  // weak/noisy pack hits must not displace a labeled Amazon UPC/EAN.
  if (likelyFood && hasBuffers && !skipHeavyOcr && !produce.isProduce) {
    const quickScan = await extractBarcodesFromBuffers(payload.productImageBuffers, {
      maxImages: 8,
    });
    const packCodes = [quickScan.barcode, ...(quickScan.barcodes || [])].filter(Boolean);
    const isStrongRetailCode = (code) => {
      if (!code) return false;
      if (code.length === 13 && isValidEan13(code)) return true;
      if (code.length === 12 && isValidEan13(`0${code}`)) return true;
      return false;
    };
    const strongPack = packCodes.filter(isStrongRetailCode);
    if (strongPack.length) {
      barcodesToTry = [...new Set([...strongPack, ...barcodesToTry])];
      offHit = await fetchFirstByBarcodes(barcodesToTry);
    } else if (packCodes.length && !barcodesToTry.length) {
      barcodesToTry = [...new Set(packCodes)];
      offHit = await fetchFirstByBarcodes(barcodesToTry);
    } else if (!offHit && barcodesToTry.length) {
      // Keep prior page/client OFF miss as-is.
    }
    if (quickScan.barcode && !imageData) {
      imageData = {
        barcode: quickScan.barcode,
        barcodes: quickScan.barcodes,
        sources: quickScan.sources,
        text: '',
        ocrAttempted: true,
        ocrImageCount: 0,
      };
    }
  }

  // Instant sources of real label values, needing no image work (all a listing
  // card gets): a pack read other users' visits established for this exact
  // gallery — derived by the server from Amazon's own images, see
  // sharedLabels.js — then the local Open Food Facts index by brand + name.
  // A selected gallery image asks for this pack's own label to be read, and a
  // read made on the device is this pack's own label already.
  const readOwnLabel = payload.ocrSelectedOnly === true || payload.forceImageOcr === true || Boolean(browserReads);
  // Where PaddleOCR reads labels (here, or on the device), the pack's own label
  // outranks a barcode's Open Food Facts record (merge.js), so it is read even
  // when there is one.
  const labelOutranksOff = paddleOcrWanted() || Boolean(browserReads);
  // A manual refresh reads this pack again rather than reusing the stored read.
  const shared =
    likelyFood &&
    !produce.isProduce &&
    payload.forceRefresh !== true &&
    (labelOutranksOff || !offHasUsableNutrition(offHit?.product))
      ? getSharedLabel(payload)
      : null;
  if (shared?.offCode) {
    const sharedOff = await fetchFirstByBarcodes([shared.offCode]);
    if (sharedOff) offHit = { ...sharedOff, matchedBy: 'pack_barcode' };
  }
  if (shared?.nutrition && !readOwnLabel) {
    imageData = {
      ...(imageData || {}),
      sources: ['product_image_ocr'],
      nutrition: shared.nutrition,
      nutritionConfident: true,
      // Reads stored before engines were recorded came from Tesseract.
      nutritionEngine: shared.engine || 'tesseract',
      ingredientsText: shared.ingredientsText || '',
      text: '',
      ocrAttempted: true,
      ocrImageCount: shared.imageCount || 0,
      bestNutritionImageId: shared.imageId ?? null,
      sharedLabel: true,
    };
  }
  // A search card carries no breadcrumb ("Nagpur Aloo Bhujia" names no food
  // word); there a brand + name match is itself the sign that it is food.
  const nameMatch =
    (likelyFood || !payload.category) &&
    !produce.isProduce &&
    !richPageData &&
    !offHasUsableNutrition(offHit?.product)
      ? matchByName({ title: payload.title, brand: payload.brand })
      : null;
  /**
   * Matched by brand + name: no barcode vouches for it, so it must not stop the
   * pack's own label being read — it is only the fallback (below) when that
   * read is not confident or there are no pack images.
   */
  const nameHit = nameMatch
    ? {
        product: offProductFromEntry(nameMatch.entry),
        barcode: null,
        code: nameMatch.entry.code,
        matchedBy: 'name',
      }
    : null;

  let offProduct = offHit?.product || null;
  const offSufficient = offHasUsableNutrition(offProduct);

  const runImageOcr =
    !skipHeavyOcr &&
    !richPageData &&
    (!offSufficient || labelOutranksOff) &&
    !imageData?.sharedLabel &&
    !(produce.isProduce && !offHit) &&
    (likelyFood ||
      payload.ocrSelectedOnly === true ||
      payload.forceImageOcr === true);


  if (runImageOcr && (payload.productImages?.length || hasBuffers || browserReads)) {
    const ocrBudgetMs = payload.ocrSelectedOnly
      ? 18_000
      : hasBuffers && payload.autoNutritionOcr
        ? 22_000
        : offHit
          ? 12_000
          : 18_000;
    if (browserReads) {
      console.info(
        '[EcoHealth] pack label read on the device:',
        `${browserReads.photos.length} photos,`,
        [browserReads.engine.gpu.vendor, browserReads.engine.gpu.architecture].filter(Boolean).join(' ') || 'unknown GPU'
      );
    }
    const fullOcr = browserReads
      ? extractFromBrowserReads(browserReads, {
          selectedImageUrl: payload.selectedImageUrl,
          ocrSelectedOnly: payload.ocrSelectedOnly === true,
        })
      : await extractFromProductImages(payload.productImages || [], {
          selectedImageUrl: payload.selectedImageUrl,
          imageBuffers: payload.productImageBuffers,
          ocrSelectedOnly: payload.ocrSelectedOnly === true,
          autoNutritionOcr: payload.autoNutritionOcr === true,
          // Time spent queued comes out of the budget so the response still lands
          // before the extension's request timeout (jobs have no such deadline).
          ocrBudgetMs: options.ocrBudgetMs ?? Math.max(MIN_OCR_BUDGET_MS, ocrBudgetMs - ocrWaitMs),
        });
    imageData = fullOcr || imageData;
    for (const b of [imageData?.barcode, ...(imageData?.barcodes || [])].filter(Boolean)) {
      if (!barcodesToTry.includes(b)) barcodesToTry.push(b);
    }
    if (!offHit && barcodesToTry.length) {
      offHit = await fetchFirstByBarcodes(barcodesToTry);
      offProduct = offHit?.product || offProduct;
    }
  }
  if (nameHit && !offHasUsableNutrition(offHit?.product) && !imageData?.nutritionConfident) {
    offHit = nameHit;
  }

  offProduct = offHit?.product || offProduct;

  const { merged, sources } = await mergeProductData(payload, offProduct, imageData);
  if (offProduct && offHit?.matchedBy === 'name') merged.offMatchedBy = 'name';

  // Pack barcode from gallery OCR beats a page-text EAN that missed OFF.
  if (offHit?.barcode && merged.barcode && offHit.barcode !== merged.barcode) {
    merged.barcode = offHit.barcode;
  } else if (imageData?.barcode && !offHit) {
    const packBc = imageData.barcode;
    const packOff = await fetchFirstByBarcodes([packBc]);
    if (packOff) {
      offHit = packOff;
      offProduct = packOff.product;
      merged.barcode = packBc;
    }
  }

  // Fresh produce with no OFF match: supply nutrition from the bundled USDA table,
  // falling back to the live USDA API for items we don't ship.
  if (produce.isProduce && !offProduct) {
    let produceNutrition = produce.nutrition;
    let produceSource = /** @type {'produce_db' | 'usda'} */ ('produce_db');
    if (!produceNutrition) {
      produceNutrition = await fetchProduceNutrition(produce.query || produce.name);
      produceSource = 'usda';
    }
    if (produceNutrition && nutritionFieldCount(produceNutrition) >= 2) {
      applyProduceNutrition(merged, produceNutrition, produce, produceSource, sources);
    }
  }

  // Single-ingredient whole foods (hemp seeds, almonds, oats, …) with no pack table
  // and no usable OFF macros: use bundled typical values (or live USDA) as an estimate.
  if (
    !merged.isFreshProduce &&
    !hasCoreNutritionForScore(merged.nutrition) &&
    !merged.nutritionInferred
  ) {
    const whole = detectWholeFood(merged);
    if (whole.isWholeFood) {
      let wholeNutrition = whole.nutrition;
      let wholeSource = /** @type {'whole_food_db' | 'usda'} */ ('whole_food_db');
      if (!wholeNutrition || nutritionFieldCount(wholeNutrition) < 2) {
        const live = await fetchProduceNutrition(whole.query || whole.name);
        if (live && nutritionFieldCount(live) >= 2) {
          wholeNutrition = live;
          wholeSource = 'usda';
        }
      }
      if (wholeNutrition && nutritionFieldCount(wholeNutrition) >= 2) {
        applyWholeFoodNutrition(merged, whole, wholeNutrition, wholeSource, sources);
      }
    }
  }

  // Packaged grocery with no label / OFF / ingredient macros: typical category
  // profile (instant noodles, chips, …) so we still publish a low-confidence score.
  // Do NOT overwrite a partial OCR/OFF read — only fill a near-empty nutrition gap.
  if (
    !merged.isFreshProduce &&
    !merged.isWholeFoodReference &&
    !hasCoreNutritionForScore(merged.nutrition) &&
    !merged.nutritionInferred &&
    nutritionFieldCount(merged.nutrition) < 2
  ) {
    const cat = detectCategoryHealth(merged);
    if (cat) applyCategoryHealthNutrition(merged, cat, sources);
  }

  const productType = merged.isFreshProduce ? 'food' : detectProductType(merged);
  const confidence = merged.isFreshProduce
    ? merged.produceNutritionSource === 'usda'
      ? 'medium'
      : 'high'
    : merged.isWholeFoodReference
      ? 'medium'
      : merged.categoryHealthEstimate
        ? 'low'
        : computeConfidence(merged, sources);
  const labelNutritionConfident =
    Boolean(merged.nutrition?._fromImage) ||
    isConfidentLabelNutrition(merged.nutrition, imageData?.text || '');

  const additiveResult = scoreAdditives(merged.ingredientsText || '');
  let ingredients =
    additiveResult.ingredients.length > 0
      ? additiveResult.ingredients
      : parseIngredientsWithSentiment(merged.ingredientsText || '');

  /** @type {object} */
  const result = {
    productType,
    confidence,
    health: null,
    eco: null,
    ingredients,
    sources,
    disclaimer: DISCLAIMER,
    title: merged.title,
    asin: merged.asin,
  };

  const showHealth = productType === 'food' || productType === 'ambiguous';
  const showEco = productType === 'non_food' || productType === 'ambiguous';

  const multiVariant = showHealth
    ? buildMultiVariantAnalysis(
        merged,
        imageData?.text || '',
        merged.title || payload.title || '',
        imageData?.variants
      )
    : null;

  if (multiVariant) {
    result.variants = multiVariant.variants;
    result.health = multiVariant.averageHealth;
    result.ingredients = multiVariant.variants[0]?.ingredients || ingredients;
    if (!sources.includes('combo_variants')) sources.push('combo_variants');
    result.message =
      'Multi-flavour pack — scores reflect all flavours in this listing. Expand below to compare.';
    result.confidence = 'medium';
  } else if (showHealth) {
    result.health = buildHealthScore(merged, additiveResult);
    const macroCount = result.health.components?.macros?.items?.length || 0;
    const estimatedFromIngredients = Boolean(merged.nutritionInferred);
    const hasCore = hasCoreNutritionForScore(merged.nutrition);
    const hasRichNutrition =
      hasCore ||
      labelNutritionConfident ||
      estimatedFromIngredients ||
      (macroCount >= 4 && !merged.offNutritionSparse);
    // An ingredient-based estimate is a usable (if rough) score — surface it
    // clearly as an estimate rather than failing with "insufficient data".
    if (estimatedFromIngredients) {
      result.health.estimated = true;
      result.estimated = true;
    }
    // Sparse OFF / energy+fat-only stubs: do not publish a lookalike final score.
    if (!hasRichNutrition || (merged.offNutritionSparse && !hasCore && !labelNutritionConfident)) {
      result.health.insufficientData = true;
      if (confidence !== 'high') result.confidence = 'low';
    } else if (confidence === 'low' && !hasRichNutrition) {
      result.health.insufficientData = true;
    }
  }
  if (showEco) {
    result.eco = buildEcoScore(merged);
  }
  if (productType === 'non_food' && !result.eco) {
    result.eco = buildEcoScore(merged);
  }

  if (result.eco?.estimated) {
    result.estimated = true;
    result.confidence = 'low';
  }

  if (productType === 'non_food' && result.eco?.insufficientData) {
    result.message =
      'No reliable eco rating — material or fabric composition was not found on this listing (e.g. Material / Fabric field).';
  } else if (productType === 'non_food' && result.eco?.estimated) {
    result.message =
      'Estimated eco score from product type (no material list on this page). Low confidence — not a materials rating.';
  } else if (merged.isFreshProduce && !result.variants?.length) {
    const kind =
      merged.produceType === 'fruit'
        ? 'fruit'
        : merged.produceType === 'vegetable'
          ? 'vegetable'
          : 'produce';
    const src =
      merged.produceNutritionSource === 'usda'
        ? 'USDA FoodData Central'
        : 'a USDA / IFCT reference table';
    result.message = `Fresh ${kind} — scored as a whole, unprocessed food. Nutrition shown is typical for this produce (varies by variety and ripeness), from ${src}.`;
  } else if (
    (productType === 'food' || productType === 'ambiguous') &&
    sources.includes('open_food_facts') &&
    (merged.offNutritionSparse || !hasCoreNutritionForScore(merged.nutrition)) &&
    result.health?.insufficientData &&
    !result.variants?.length
  ) {
    result.message = `${
      merged.offMatchedBy === 'name' ? "This product's" : "This barcode's"
    } Open Food Facts record is incomplete, so a comparable health rating cannot be calculated. Select a pack photo with the nutrition table if available.`;
  } else if (
    (productType === 'food' || productType === 'ambiguous') &&
    merged.labelOverOff &&
    !result.variants?.length
  ) {
    result.message = `Nutrition read from the pack label; Open Food Facts${
      offHit?.barcode ? ` (barcode ${offHit.barcode})` : ''
    } filled in what the label doesn't print.`;
  } else if (
    (productType === 'food' || productType === 'ambiguous') &&
    sources.includes('open_food_facts') &&
    !result.variants?.length
  ) {
    result.message = offHit?.barcode
      ? `Nutrition from Open Food Facts (barcode ${offHit.barcode}).`
      : 'Nutrition from Open Food Facts.';
  } else if (
    (productType === 'food' || productType === 'ambiguous') &&
    (merged.nutrition?._fromImage ||
      isConfidentLabelNutrition(merged.nutrition, imageData?.text || '')) &&
    !result.variants?.length
  ) {
    result.message =
      imageData?.nutritionEngine === BROWSER_OCR_ENGINE
        ? 'Nutrition read from product packaging images on your device (pack label OCR).'
        : 'Nutrition read from product packaging images (pack label OCR).';
  } else if (
    (productType === 'food' || productType === 'ambiguous') &&
    merged.packLabelRead &&
    !result.variants?.length
  ) {
    result.message =
      'Pack label read from product images (ingredients from label). Open Food Facts had no barcode match.';
  } else if (
    (productType === 'food' || productType === 'ambiguous') &&
    merged.isWholeFoodReference &&
    !result.variants?.length
  ) {
    const foodName = merged.wholeFoodName || 'this food';
    const src =
      merged.wholeFoodNutritionSource === 'usda'
        ? 'USDA FoodData Central'
        : 'a USDA-aligned reference table';
    result.message = `No pack nutrition table found — scored using typical values for ${foodName} from ${src} (varies by brand and processing). Not this pack’s label.`;
  } else if (
    (productType === 'food' || productType === 'ambiguous') &&
    merged.categoryHealthEstimate &&
    !result.variants?.length
  ) {
    result.message = `Estimated from typical values for ${
      merged.categoryHealthName || 'this product type'
    } (no pack nutrition found). Low confidence — not this pack’s label.`;
  } else if (
    (productType === 'food' || productType === 'ambiguous') &&
    merged.nutritionInferred &&
    !result.variants?.length
  ) {
    result.message =
      'Macros estimated from ingredient list and pack weight — not from an official nutrition label.';
  } else if (
    (productType === 'food' || productType === 'ambiguous') &&
    imageData?.ocrAttempted &&
    !labelNutritionConfident &&
    !merged.nutritionInferred &&
    !result.variants?.length
  ) {
    result.message =
      'Could not read the nutrition table from pack images — try clicking the nutrition label thumbnail in the gallery, then refresh.';
  } else if ((productType === 'food' || productType === 'ambiguous') && confidence === 'low') {
    result.message =
      'Limited product data — a full ingredient list or nutrition table on the listing improves accuracy.';
  } else if (
    productType === 'non_food' &&
    result.eco &&
    !result.eco.insufficientData &&
    !result.eco.estimated &&
    result.eco.total != null
  ) {
    result.message =
      'Eco score based on materials mentioned on this listing (not a food / health rating).';
    if (confidence === 'low') result.confidence = 'medium';
  } else if (confidence === 'low') {
    result.message = 'Limited product data — scores may be incomplete.';
  }

  if (
    (productType === 'food' || productType === 'ambiguous') &&
    confidence === 'low' &&
    !result.variants?.length
  ) {
    /** @type {string[]} */
    const tips = [];
    if (merged.offNutritionSparse || (offProduct && !hasCoreNutritionForScore(merged.nutrition))) {
      tips.push(
        `${
          merged.offMatchedBy === 'name' ? 'This product' : 'This barcode'
        } is in Open Food Facts, but key nutrients (sugar, salt, protein/carbs) are missing — pack-label photos are needed for a comparable score.`
      );
    } else if (!offProduct && barcodesToTry.length) {
      tips.push(
        'This barcode is not in Open Food Facts — we try to read nutrition from pack photos when available.'
      );
    } else if (!offProduct) {
      tips.push('No product barcode found on this page — select a pack photo showing the barcode.');
    }
    if (imageData?.ocrAttempted && !labelNutritionConfident && !merged.packLabelRead) {
      tips.push(
        'Click the nutrition facts thumbnail in the product gallery, then refresh the page.'
      );
    } else if (!imageData?.ocrAttempted && !labelNutritionConfident) {
      tips.push(
        'Select a gallery image showing the back-of-pack nutrition table for a better read.'
      );
    }
    if ((merged.ingredientsText || '').length < 20) {
      tips.push(
        'This Amazon listing has little or no ingredient list — expand Ingredients on the page if available.'
      );
    }
    if (tips.length) result.tips = tips;
  }
  if (
    showHealth &&
    !result.health?.components?.macros?.items?.length &&
    !sources.includes('open_food_facts') &&
    !merged.nutritionInferred
  ) {
    result.message =
      result.message ||
      'No nutrition table found — health score uses ingredients and heuristics only.';
  }

  result.enrichment = {
    barcode: merged.barcode || offHit?.barcode || null,
    barcodesTried: [...new Set(barcodesToTry)],
    offMatched: Boolean(offProduct),
    // 'barcode' (page or pack), 'pack_barcode' (shared gallery read) or 'name'.
    offMatchedBy: offProduct ? offHit?.matchedBy || 'barcode' : null,
    offProductName: offProduct?.product_name || null,
    offCode: offProduct ? offHit?.code || offHit?.barcode || null : null,
    sharedLabel: Boolean(imageData?.sharedLabel),
    offNutritionSparse: Boolean(merged.offNutritionSparse),
    nutritionComplete: hasCoreNutritionForScore(merged.nutrition),
    ocrRan: Boolean(imageData?.sources?.includes('product_image_ocr')),
    ocrImageCount: imageData?.ocrImageCount ?? 0,
    // The label was read on the user's device; which engine and GPU read it.
    ocrOnDevice: imageData?.nutritionEngine === BROWSER_OCR_ENGINE,
    ocrDeviceEngine: imageData?.nutritionEngine === BROWSER_OCR_ENGINE ? browserReads.engine : null,
    ocrParsedFields: imageData?.ocrParsedFields ?? nutritionFieldCount(merged.nutrition),
    bestNutritionImageId: imageData?.bestNutritionImageId ?? null,
    imageClarity: payload.productImageClarity ?? null,
    labelTableDetected:
      hasFullNutritionTable(imageData?.text || '') ||
      (Boolean(merged.nutrition?._fromImage) &&
        nutritionFieldCount(merged.nutrition) >= 2 &&
        merged.nutrition?.energy_kcal != null),
    autoNutritionOcr: Boolean(payload.autoNutritionOcr),
    nutritionSource: merged.isFreshProduce
      ? merged.produceNutritionSource || 'produce_db'
      : merged.isWholeFoodReference
        ? merged.wholeFoodNutritionSource || 'whole_food_db'
      : merged.categoryHealthEstimate
        ? 'category_estimate'
      : merged.labelOverOff
        ? 'label_ocr'
      : sources.includes('open_food_facts')
      ? 'open_food_facts'
      : labelNutritionConfident
        ? 'label_ocr'
        : merged.packLabelRead
          ? 'pack_label_partial'
          : merged.nutritionInferred
            ? 'ingredient_estimate'
            : merged.nutrition
              ? 'page'
              : 'none',
    packLabelRead: Boolean(merged.packLabelRead),
    parsedNutrition: merged.nutrition
      ? {
          energy_kcal: merged.nutrition.energy_kcal,
          sugar_g: merged.nutrition.sugar_g,
          carbs_g: merged.nutrition.carbs_g,
          fieldCount: nutritionFieldCount(merged.nutrition),
          fromImage: Boolean(merged.nutrition._fromImage),
          confident: labelNutritionConfident,
        }
      : null,
  };


  const WEAK_TTL_SECONDS = 6 * 60 * 60;
  const strongResult =
    labelNutritionConfident ||
    merged.packLabelRead ||
    sources.includes('open_food_facts') ||
    (!merged.nutritionInferred && confidence !== 'low');
  // Cache weak/estimated/insufficient results too, but only briefly — so reloads
  // are instant instead of re-running the full OCR pipeline, while still being
  // re-checked within hours (and bypassable via the badge retry / image click).
  const weakResult =
    merged.nutritionInferred ||
    confidence === 'low' ||
    Boolean(result.health?.insufficientData) ||
    Boolean(result.eco?.estimated);
  if (strongResult) {
    setCached(key, result);
  } else if (weakResult) {
    setCached(key, result, WEAK_TTL_SECONDS);
  }

  return result;
}

/**
 * Fast tier for listing pages: scores many products from their page data alone
 * (no pack-image OCR), so every card on screen gets a score within seconds.
 * matchOnly is for search cards before their product page is loaded: an item
 * is scored only when the local Open Food Facts index recognises its title and
 * brand, and the rest come back { unmatched: true } for the client to load.
 * @param {object[]} items product payloads
 * @param {{ matchOnly?: boolean }} [options]
 * @returns {Promise<Array<{ asin: string | null, result?: object, error?: string, unmatched?: true }>>}
 */
export async function analyzeBatch(items, options = {}) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      const item = items[i];
      const error = validatePayload(item);
      if (error) {
        results[i] = { asin: item?.asin ?? null, error };
        continue;
      }
      try {
        if (options.matchOnly && !matchByName({ title: item.title, brand: item.brand })) {
          results[i] = { asin: item.asin, unmatched: true };
          continue;
        }
        // Listing scores use page data and the server's own reads only.
        const page = {
          ...item,
          productImageBuffers: undefined,
          browserLabelReads: undefined,
          forceRefresh: undefined,
          skipImageOcr: true,
        };
        const result = await analyzeProduct(page);
        // The analysis can still turn the match down (produce, non-food).
        results[i] =
          options.matchOnly && result.enrichment?.nutritionSource !== 'open_food_facts'
            ? { asin: item.asin, unmatched: true }
            : { asin: item.asin, result };
      } catch (e) {
        console.error(e);
        results[i] = { asin: item.asin, error: 'Analysis failed' };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, items.length) }, worker));
  return results;
}

/** @type {Map<string, { id: string, key: string, status: 'queued' | 'running' | 'done' | 'error', result?: object, error?: string, finishedAt?: number }>} */
const jobs = new Map();
/** Cache key → job id: identical payloads share one job (results are content-addressed). */
const jobIdByKey = new Map();

/**
 * Start a deep analysis (pack-image OCR) in the background.
 * @param {object} payload
 * @returns {{ jobId: string, status: string, result?: object, error?: string }}
 */
export function submitAnalysisJob(payload) {
  pruneJobs();
  const key = resultKey(payload);
  const same = jobs.get(jobIdByKey.get(key));
  if (same && (same.status === 'queued' || same.status === 'running')) return jobView(same);
  if (same?.status === 'done' && payload.forceRefresh !== true) return jobView(same);
  // Refuse up front (HTTP 503) rather than accept a job that cannot get a slot.
  if (jobs.size >= MAX_JOBS || ocrLimiter.stats().waiting >= JOB_QUEUE.maxQueue) {
    throw new OcrBusyError();
  }

  const job = { id: randomUUID(), key, status: 'queued' };
  jobs.set(job.id, job);
  jobIdByKey.set(key, job.id);
  analyzeProduct(payload, {
    ocrBudgetMs: JOB_OCR_BUDGET_MS,
    queue: JOB_QUEUE,
    onStart: () => {
      job.status = 'running';
    },
  })
    .then((result) => {
      job.status = 'done';
      job.result = result;
      // Let every user's listing scores use this product's pack data, read by
      // the server from Amazon's own images — unless it came from the page's
      // own barcode, which listing cards already see.
      const fromPageBarcode =
        result?.enrichment?.offMatchedBy === 'barcode' && result.enrichment.barcode === payload.barcode;
      if (result?.productType !== 'non_food' && !fromPageBarcode) scheduleSharedLabelRead(payload);
    })
    .catch((e) => {
      job.status = 'error';
      job.error = e?.code === 'OCR_BUSY' ? e.message : 'Analysis failed';
      if (e?.code !== 'OCR_BUSY') console.error(e);
    })
    .finally(() => {
      job.finishedAt = Date.now();
    });
  return jobView(job);
}

/** @param {string} id */
export function getAnalysisJob(id) {
  const job = jobs.get(id);
  return job ? jobView(job) : null;
}

function jobView(job) {
  return {
    jobId: job.id,
    status: job.status,
    ...(job.result ? { result: job.result } : {}),
    ...(job.error ? { error: job.error } : {}),
  };
}

function pruneJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.finishedAt == null || now - job.finishedAt < JOB_TTL_MS) continue;
    jobs.delete(id);
    if (jobIdByKey.get(job.key) === id) jobIdByKey.delete(job.key);
  }
}

/** Fastify route registration (optional entry: server-fastify.js) */
export async function registerAnalyzeRoutes(fastify) {
  const busy = (reply, e) =>
    reply.code(503).header('Retry-After', String(e.retryAfterSeconds)).send({ error: e.message });

  fastify.post('/v1/analyze', async (request, reply) => {
    const err = validatePayload(request.body);
    if (err) return reply.code(400).send({ error: err });
    try {
      return await analyzeProduct(request.body);
    } catch (e) {
      if (e?.code === 'OCR_BUSY') return busy(reply, e);
      request.log.error(e);
      return reply.code(500).send({ error: 'Analysis failed' });
    }
  });

  fastify.post('/v1/analyze/batch', async (request, reply) => {
    const items = request.body?.items;
    if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_ITEMS) {
      return reply.code(400).send({ error: `items must be an array of 1–${MAX_BATCH_ITEMS} products` });
    }
    return { results: await analyzeBatch(items, { matchOnly: request.body.matchOnly === true }) };
  });

  fastify.post('/v1/jobs', async (request, reply) => {
    const err = validatePayload(request.body);
    if (err) return reply.code(400).send({ error: err });
    try {
      return reply.code(202).send(submitAnalysisJob(request.body));
    } catch (e) {
      if (e?.code === 'OCR_BUSY') return busy(reply, e);
      throw e;
    }
  });

  fastify.get('/v1/jobs/:id', async (request, reply) => {
    const job = getAnalysisJob(request.params.id);
    return job || reply.code(404).send({ error: 'Unknown or expired job' });
  });
}

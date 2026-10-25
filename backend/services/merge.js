import {
  inferNutritionFromIngredients,
  hasRichIngredientList,
} from '../scoring/ingredientInference.js';
import {
  parseBestNutritionBlock,
  nutritionFieldCount,
  hasPackLabelSection,
  isConfidentLabelNutrition,
  sanitizeNutritionPer100g,
  hasCoreNutritionForScore,
  isRealNutriscoreGrade,
  extractSaturatedFatRange,
  hasDroppedDecimalEvidence,
} from '../scoring/nutritionParse.js';
import { sanitizeIngredientsText } from '../scoring/ingredients.js';
import { extractFromProductImages } from './imageOcr.js';
import { BROWSER_OCR_ENGINE } from './browserLabelReads.js';

/**
 * Merge page payload with Open Food Facts enrichment.
 * @param {object} page
 * @param {object | null} offProduct raw OFF product
 * @param {Awaited<ReturnType<typeof extractFromProductImages>> | null} [imageData]
 */
export async function mergeProductData(page, offProduct, imageData = null) {
  /** @type {string[]} */
  const sources = ['page'];
  /** @type {object} */
  const merged = {
    retailer: page.retailer,
    asin: page.asin,
    url: page.url,
    title: page.title,
    category: page.category,
    barcode: page.barcode,
    ingredientsText: sanitizeIngredientsText(page.ingredientsText || ''),
    materialsText: page.materialsText || '',
    packWeightG: page.packWeightG,
    nutrition: page.nutrition ? { ...page.nutrition } : undefined,
    rawHints: { ...(page.rawHints || {}) },
  };

  if (imageData) {
    applyImageExtraction(merged, sources, imageData);
  }

  applyPageNutritionText(merged, page);

  if (!offProduct) {
    applyIngredientInference(merged, sources, imageData, page);
    return { merged, sources };
  }

  sources.push('open_food_facts');

  const offIngredients = offProduct.ingredients_text || offProduct.ingredients_text_en;
  if (offIngredients && (!merged.ingredientsText || merged.ingredientsText.length < offIngredients.length)) {
    merged.ingredientsText = offIngredients;
  }

  const n = offProduct.nutriments || {};
  const offNutrition = {
    per: '100g',
    protein_g: n.proteins_100g ?? n.proteins,
    carbs_g: n.carbohydrates_100g ?? n.carbohydrates,
    fat_g: n.fat_100g ?? n.fat,
    saturated_fat_g: n['saturated-fat_100g'] ?? n['saturated-fat'],
    fiber_g: n.fiber_100g ?? n.fiber,
    sugar_g: n.sugars_100g ?? n.sugars,
    salt_g: n.salt_100g ?? n.salt,
    energy_kcal: n['energy-kcal_100g'] ?? n['energy-kcal'],
  };
  if (n.sodium_100g != null) {
    // OFF stores sodium in grams; our scorer uses salt_g preferentially.
    offNutrition.salt_g = offNutrition.salt_g ?? n.sodium_100g * 2.5;
  }

  const offDefined = pickDefined(offNutrition);
  const hasOffNutrients = Object.keys(offDefined).some((k) => k !== 'per');
  const offHasCore = hasCoreNutritionForScore(offDefined);
  const existingHasCore = hasCoreNutritionForScore(merged.nutrition);
  // A confident PaddleOCR read of this pack's own label (by the server, or on
  // the user's device) outranks the record, which can be out of date or scaled
  // up from a small serving; the record only fills what the label doesn't print.
  // A Tesseract read still defers to the record: those can be confidently wrong.
  const labelWins =
    (imageData?.nutritionEngine === 'paddle' || imageData?.nutritionEngine === BROWSER_OCR_ENGINE) &&
    Boolean(imageData.nutritionConfident) &&
    Boolean(merged.nutrition?._fromImage) &&
    !merged.nutrition?._fromPage &&
    existingHasCore;

  if (hasOffNutrients) {
    if (labelWins) {
      merged.nutrition = { ...offFillFor(merged.nutrition, offDefined), ...merged.nutrition };
      merged.labelOverOff = true;
    } else if (!offHasCore && existingHasCore) {
      // Sparse OFF stub must not overwrite a fuller pack-label OCR read.
      merged.nutrition = { ...offDefined, ...merged.nutrition };
      merged.offNutritionSparse = true;
    } else if (!offHasCore) {
      merged.nutrition = { ...(merged.nutrition || {}), ...offDefined };
      merged.offNutritionSparse = true;
    } else {
      merged.nutrition = { ...(merged.nutrition || {}), ...offDefined };
    }
  } else {
    merged.offNutritionSparse = true;
  }

  const grade = offProduct.nutriscore_grade || offProduct.nutrition_grades;
  if (isRealNutriscoreGrade(grade)) {
    merged.nutriscore_grade = String(grade).toLowerCase().trim();
  }
  if (isRealNutriscoreGrade(offProduct.ecoscore_grade)) {
    merged.ecoscore_grade = String(offProduct.ecoscore_grade).toLowerCase().trim();
  }
  if (offProduct.nova_group != null) merged.nova_group = offProduct.nova_group;
  if (offProduct.product_name && !merged.title) merged.title = offProduct.product_name;

  // OFF product found — never fall back to ingredient macro guessing (that
  // contradicts "Nutrition from Open Food Facts" even when OFF nutriments are sparse).
  merged.offEnriched = true;
  merged.nutritionInferred = false;

  return { merged, sources };
}

function hasTableNutrition(nutrition) {
  return (
    nutrition &&
    Object.keys(nutrition).filter((k) => !k.startsWith('_') && k !== 'per' && k !== 'pack_weight_g').length > 0 &&
    !nutrition._inferred
  );
}

function hasLabelNutrition(nutrition) {
  return hasTableNutrition(nutrition) || Boolean(nutrition?._fromImage);
}

function applyPageNutritionText(merged, page) {
  const blob = page.nutritionPageText || '';
  if (!blob.trim()) return;

  const parsed = sanitizeNutritionPer100g(parseBestNutritionBlock(blob));
  if (!parsed || !isConfidentLabelNutrition(parsed, blob)) return;

  const fields = nutritionFieldCount(parsed);
  const mergedFields = nutritionFieldCount(merged.nutrition);
  if (fields >= mergedFields) {
    merged.nutrition = { ...parsed, _fromImage: true, _fromPage: true };
    merged.nutritionInferred = false;
    merged.packLabelRead = true;
  }
}

function applyImageExtraction(merged, sources, imageData) {
  for (const s of imageData.sources || ['product_image_ocr']) {
    if (!sources.includes(s)) sources.push(s);
  }

  if (imageData.barcode && !merged.barcode) merged.barcode = imageData.barcode;
  if (!merged.barcode && imageData.barcodes?.length) {
    merged.barcode = imageData.barcodes.find((b) => b.length === 13) || imageData.barcodes[0];
  }

  const ocrIngredients = sanitizeIngredientsText(imageData.ingredientsText || '');
  const ocrHasMacros =
    /palm|oil|seasoning|refined|sugar|salt|spice|flour|grits|potato/i.test(ocrIngredients);
  if (ocrIngredients.length > 20) {
    const pageLen = merged.ingredientsText?.length || 0;
    const pageStub =
      pageLen < 80 &&
      !/palm|oil|seasoning|refined|sugar|salt|spice/i.test(merged.ingredientsText || '');
    const pageHasBoilerplate = /legal disclaimer|warnings?\b|directions before/i.test(
      merged.ingredientsText || ''
    );
    if (
      ocrIngredients.length > pageLen ||
      pageHasBoilerplate ||
      pageStub ||
      (ocrHasMacros && ocrIngredients.length >= pageLen) ||
      !merged.ingredientsText
    ) {
      merged.ingredientsText = ocrIngredients;
    }
  }

  const imgNutrition = sanitizeNutritionPer100g(
    imageData.nutrition || parseBestNutritionBlock(imageData.text || '')
  );
  const imgFields = nutritionFieldCount(imgNutrition);
  const mergedFields = nutritionFieldCount(merged.nutrition);

  const labelText = imageData.text || '';
  const compositionText = imageData.compositionText || '';
  const packText = `${labelText}\n${compositionText}`;
  if (
    /\bpalmolein\b/i.test(packText) &&
    /batch|specific\s+type\s+of\s+oil|rice\s+bran/i.test(packText)
  ) {
    merged.palmOilBatchDependent = true;
    if (!/\bpalm(?:olein|\s+oil)\b/i.test(merged.ingredientsText || '')) {
      merged.ingredientsText = `${merged.ingredientsText || ''}, Palmolein (batch-dependent oil)`.replace(
        /^,\s*/,
        ''
      );
    }
  }
  const saturatedFatRange = extractSaturatedFatRange(labelText);
  if (saturatedFatRange) {
    merged.saturatedFatRangeG = saturatedFatRange;
    if (imgNutrition) imgNutrition.saturated_fat_g = saturatedFatRange[1];
  }

  if (
    (imgNutrition && isConfidentLabelNutrition(imgNutrition, labelText)) ||
    (imageData.nutritionConfident && imgNutrition)
  ) {
    merged.nutrition = { ...imgNutrition, _fromImage: true };
    merged.nutritionInferred = false;
    merged.packLabelRead = true;
  } else if (
    imgNutrition &&
    imgFields >= 2 &&
    // With no energy to cross-check them, readings from a table that is
    // dropping decimal points are ambiguous (protein "63" could be 6.3), so
    // such a partial read isn't used as the pack's nutrition.
    (imgNutrition.energy_kcal != null || !hasDroppedDecimalEvidence(imgNutrition, labelText)) &&
    (merged.nutritionInferred ||
      !hasLabelNutrition(merged.nutrition) ||
      imgFields > mergedFields ||
      (imgFields >= 3 && imgNutrition.energy_kcal != null))
  ) {
    merged.nutrition = { ...imgNutrition, _fromImage: true };
    merged.nutritionInferred = false;
    if (imgFields >= 3) merged.packLabelRead = true;
  }

  if (
    imageData.labelPackDetected ||
    (imageData.ocrImageCount > 0 && hasPackLabelSection(labelText))
  ) {
    merged.packLabelRead = true;
  }
}

/**
 * @param {object} merged
 * @param {Awaited<ReturnType<typeof extractFromProductImages>> | null} imageData
 */
function shouldSkipIngredientInference(merged, imageData) {
  if (hasLabelNutrition(merged.nutrition)) return true;
  if (merged.packLabelRead) return true;
  if (!imageData) return false;

  const text = imageData.text || '';
  const parsed =
    imageData.nutrition || parseBestNutritionBlock(text);

  if (imageData.ocrImageCount > 0 && imageData.sources?.includes('product_image_ocr')) {
    if (hasPackLabelSection(text)) return true;
    if (parsed?.energy_kcal >= 200 && parsed?.energy_kcal <= 700) return true;
    if ((imageData.ingredientsText || '').length > 15) return true;
    if (/noodles\s*:|tastemaker|refined wheat flour/i.test(text)) return true;
  }

  if (!hasPackLabelSection(text)) return false;

  const ocrIng = (imageData.ingredientsText || '').length > 25;
  const ocrNut = nutritionFieldCount(parsed) >= 2;

  return ocrIng || ocrNut;
}

function applyIngredientInference(merged, sources, imageData = null, page = null) {
  // Keep real label/OFF nutrition when we actually read it.
  if (shouldSkipIngredientInference(merged, imageData)) return;
  if (!merged.ingredientsText) return;

  // Only infer from a RICH ingredient list (has percentages or sugar/cocoa-type
  // detail). When that's present we produce a clearly-labelled estimate even if
  // pack photos were uploaded and label OCR failed — far more useful than an
  // "insufficient data" dead end. `inferNutritionFromIngredients` itself returns
  // null for cases where guessing would be bogus (e.g. plain chips w/o %).
  if (!hasRichIngredientList(merged.ingredientsText)) return;

  const inferred = inferNutritionFromIngredients(merged.ingredientsText, merged.packWeightG);
  if (!inferred) return;
  merged.nutrition = inferred;
  merged.nutritionInferred = true;
  if (!sources.includes('ingredient_inference')) {
    sources.push('ingredient_inference');
  }
}

/**
 * The record's values for what a label read doesn't print. The label's sodium
 * and the record's salt are the same nutrient, so the label's stands.
 * @param {Record<string, unknown>} label
 * @param {Record<string, unknown>} off
 */
function offFillFor(label, off) {
  const fill = { ...off };
  delete fill.per;
  if (label.sodium_mg != null || label.sodium_g != null || label.salt_g != null) delete fill.salt_g;
  return fill;
}

/** @param {Record<string, unknown>} obj */
function pickDefined(obj) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v != null && v !== '') out[k] = v;
  }
  return out;
}

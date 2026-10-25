import {
  parseBestNutritionBlock,
  extractBarcodeFromText,
  extractIngredientsFromOcr,
  normalizeOcrText,
  nutritionFieldCount,
  hasPackLabelSection,
  hasFullNutritionTable,
  isConfidentLabelNutrition,
  hasCoreNutritionForScore,
  refineEnergyFromLabel,
  sanitizeNutritionPer100g,
} from '../scoring/nutritionParse.js';
import { sanitizeIngredientsText } from '../scoring/ingredients.js';
import {
  collectAllNutritionBlocks,
  dedupeNutritionBlocks,
  parseVariantBlocks,
} from '../scoring/variantParse.js';
import {
  recognizeLabelImage,
  scoreLabelOcrText,
  recognizeRaced,
  OcrTimeoutError,
} from './labelOcr.js';
import { looksLightOnDark, extractTopLeftNutritionCrop, preprocessLabelBufferSoft, preprocessLabelBufferInverted } from './labelPreprocess.js';
import { createMemoizedOcrWorker } from './ocrMemo.js';
import { OCR_TIME_SCALE } from './ocrTiming.js';
import { linesFromBoxes, recognizeWithPaddle } from './paddleOcr.js';
import { BROWSER_OCR_ENGINE } from './browserLabelReads.js';

const NUTRITION_ALT_RE =
  /nutrition|ingredient|label|facts|back\s*of|pack|barcode|composition|allergen|per\s*100/i;

const MAX_IMAGES = 4;
const MAX_AUTO_NUTRITION_IMAGES = 3;

/** Keep OCR interactive — users abandon long waits; phase-1 estimate covers gaps. */
const DEFAULT_OCR_BUDGET_MS = 18_000;

function overOcrBudget(deadline) {
  return deadline != null && Date.now() >= deadline;
}

const FLAVOUR_ALT_RE = /cranberr|fruit\s*(?:&|and)\s*nut|intense|70\s*%?\s*dark|bournville/i;

/**
 * Amazon's product-image CDNs. Image URLs come from the client payload, so the
 * server fetches only from these hosts (every redirect hop included) — anything
 * else would let a request make the backend call arbitrary or internal addresses.
 */
const ALLOWED_IMAGE_HOSTS = new Set([
  'm.media-amazon.com',
  'images-na.ssl-images-amazon.com',
  'images-eu.ssl-images-amazon.com',
  'images-fe.ssl-images-amazon.com',
]);
const MAX_IMAGE_REDIRECTS = 3;

/**
 * @param {string} url
 */
export function isAllowedImageUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    parsed.port === '' &&
    !parsed.username &&
    !parsed.password &&
    ALLOWED_IMAGE_HOSTS.has(parsed.hostname)
  );
}

/**
 * Prefer full-resolution Amazon gallery URLs for OCR.
 * @param {string} url
 */
/**
 * @param {string} url
 */
function amazonImageIdFromUrl(url) {
  const m = url?.match(/\/images\/I\/([A-Za-z0-9+_-]+)/i);
  return m ? m[1].replace(/\._.*$/, '') : null;
}

function upgradeAmazonImageUrl(url) {
  if (!url) return url;

  const id = amazonImageIdFromUrl(url);
  // Prefer _UX1500_: for many pack/label slides Amazon caps _SL1500_ at 500×500
  // while _UX1500_ returns the real 1500×1500 bitmap.
  if (id && /_SX\d+|_SY\d+|_CR,0,0,\d+/i.test(url)) {
    const host = url.match(/^https?:\/\/[^/]+/)?.[0] || 'https://m.media-amazon.com';
    return `${host}/images/I/${id}._UX1500_.jpg`;
  }

  let u = url
    .replace(/\._AC_[A-Z0-9_]+_\./, '._AC_UX1500_.')
    .replace(/\._SX\d+_\./, '._UX1500_.')
    .replace(/\._SY\d+_\./, '._UX1500_.')
    .replace(/\._SL\d+_\./, '._UX1500_.');
  if (/\.webp(\?|$)/i.test(u)) u = u.replace(/\.webp(\?.*)?$/i, '.jpg$1');

  if (id && !/_UX1[0-9]{3}/i.test(u)) {
    const host = u.match(/^https?:\/\/[^/]+/)?.[0] || 'https://m.media-amazon.com';
    return `${host}/images/I/${id}._UX1500_.jpg`;
  }

  return u;
}

/**
 * @param {Buffer} buf
 * @param {string} [contentType]
 */
function isSupportedOcrImage(buf, contentType = '') {
  if (!buf || buf.length < 100) return false;
  if (looksLikeHtml(buf)) return false;

  const ct = contentType.toLowerCase();
  if (ct.includes('webp')) return false;
  if (ct.includes('svg') || ct.includes('text/html')) return false;

  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return true;

  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return false;

  if (ct.includes('image/jpeg') || ct.includes('image/jpg') || ct.includes('image/png')) {
    return true;
  }

  return false;
}

/**
 * @param {Buffer} buf
 */
function looksLikeHtml(buf) {
  const sample = buf.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
  return sample.startsWith('<!doctype') || sample.startsWith('<html') || sample.startsWith('<');
}

/**
 * @param {import('tesseract.js').Worker} worker
 * @param {Buffer} buffer
 * @param {string} url
 */
async function recognizeBufferSafe(worker, buffer, url, deadline = null) {
  try {
    const result = await recognizeRaced(worker, buffer, deadline);
    return result?.data?.text || '';
  } catch (e) {
    if (e instanceof OcrTimeoutError) throw e;
    console.warn('[EcoHealth] OCR skip (unreadable image):', url.slice(0, 100), e.message || e);
    return '';
  }
}

/**
 * @param {import('tesseract.js').Worker} worker
 * @param {Buffer} buffer
 * @param {string} url
 */
/**
 * @param {import('tesseract.js').Worker} worker
 * @param {Buffer} buffer
 * @param {string} url
 * @param {{ labelImage?: boolean }} [options]
 */
async function recognizeWithFallback(worker, buffer, url, options = {}) {
  const labelImage = Boolean(options.labelImage);
  const deadline = options.deadline ?? null;
  if (labelImage) {
    return recognizeLabelImage(worker, buffer, url, deadline);
  }

  let text = await recognizeBufferSafe(worker, buffer, url, deadline);
  // Gate on parse quality, not raw length: a glossy marketing pack easily yields
  // 80+ chars of non-table text, which used to short-circuit the better PSM passes
  // (and any escalation to the label pipeline) on the very image we care about.
  let best = scoreLabelOcrText(text).score;
  if (best >= 50) return text;

  for (const mode of ['3', '4']) {
    if (overOcrBudget(deadline)) break;
    try {
      await worker.setParameters({ tessedit_pageseg_mode: mode });
      const alt = await recognizeBufferSafe(worker, buffer, url, deadline);
      const altScore = scoreLabelOcrText(alt).score;
      if (altScore > best) {
        text = alt;
        best = altScore;
      }
    } finally {
      await worker.setParameters({ tessedit_pageseg_mode: '6' });
    }
  }

  return text;
}

/**
 * @param {Array<{ url: string, alt?: string }>} images
 * @returns {Promise<{ text: string, nutrition: object | null, barcode: string | null, ingredientsText: string, sources: string[], variants?: object[] } | null>}
 */
/**
 * @param {Set<string>} barcodesFound
 */
function collectBarcodesFromText(text, barcodesFound) {
  const b = extractBarcodeFromText(text);
  if (b) barcodesFound.add(b);
}

/**
 * @param {Set<string>} barcodesFound
 */
function ocrBufferKey(buf) {
  const url = buf?.url || '';
  if (url.includes('#label-crop')) {
    return `${amazonImageIdFromUrl(url) || url}:crop`;
  }
  if (url.includes('#back-crop')) {
    return `${amazonImageIdFromUrl(url) || url}:back-crop`;
  }
  return amazonImageIdFromUrl(url) || url;
}

/** Portrait/square gallery slides (dedicated nutrition tables) must not lose to side-crops. */
function bufferSortPriority(buf) {
  const url = buf?.url || '';
  const w = buf?.clarity?.width || 0;
  const h = buf?.clarity?.height || 0;
  const isCrop = url.includes('#label-crop');
  const isBackCrop = url.includes('#back-crop');
  const wide = w > 0 && h > 0 && w / h >= 1.25;
  let score = 0;
  const roleRank = { nutrition_table: 30, back_of_pack: 20, barcode: 10 };
  score += roleRank[buf?.imageRole] || 0;
  if (isBackCrop) score += 15;
  if (isCrop) score += wide ? 2 : -3;
  else if (wide) score += 1;
  if (h > w * 1.05) score += 2;
  return score;
}

function pickBestBarcode(barcodesFound) {
  const list = [...barcodesFound];
  if (!list.length) return null;
  const india = list.filter((b) => b.length === 13 && b.startsWith('890'));
  if (india.length) return india[0];
  const ean13 = list.filter((b) => b.length === 13);
  return ean13[0] || list.sort((a, b) => b.length - a.length)[0];
}

/**
 * Barcode for the OCR result: the best one read from the label text, else the
 * single barcode the per-flavour nutrition blocks agree on.
 * @param {Set<string>} barcodesFound
 * @param {Array<{ barcode?: string | null }>} variantBlocks
 */
export function pickResultBarcode(barcodesFound, variantBlocks) {
  const fromText = pickBestBarcode(barcodesFound);
  if (fromText) return fromText;
  const fromBlocks = new Set(variantBlocks.map((b) => b.barcode).filter(Boolean));
  return fromBlocks.size === 1 ? [...fromBlocks][0] : null;
}

/**
 * @param {object} state
 * @param {string | null} selectedImageId
 * @param {boolean} selectedOnly
 */
function pickNutritionWinner(state, selectedImageId, selectedOnly) {
  const { perImageNutrition, combinedText } = state;

  if (selectedImageId) {
    const fromSelected = perImageNutrition
      .filter((p) => p.imageId === selectedImageId && p.nutrition)
      .sort(
        (a, b) =>
          (b.ocrScore || 0) +
          (b.rowEvidence || 0) * 15 +
          (b.confident ? 20 : 0) +
          b.count -
          ((a.ocrScore || 0) +
            (a.rowEvidence || 0) * 15 +
            (a.confident ? 20 : 0) +
            a.count)
      )[0];
    if (fromSelected?.nutrition) {
      const labelText = fromSelected.text || combinedText;
      const n = refineEnergyFromLabel(
        labelText,
        sanitizeNutritionPer100g(fromSelected.nutrition)
      );
      const ok =
        n &&
        (isConfidentLabelNutrition(n, labelText) ||
          ((fromSelected.ocrScore || 0) >= 45 && nutritionFieldCount(n) >= 2) ||
          (selectedOnly &&
            nutritionFieldCount(n) >= 3 &&
            (hasPackLabelSection(labelText) || hasFullNutritionTable(labelText))));
      if (ok) {
        return {
          nutrition: n,
          count: nutritionFieldCount(n),
          imageId: selectedImageId,
        };
      }
    }
  }

  if (selectedOnly && selectedImageId && combinedText.trim()) {
    const parsed = refineEnergyFromLabel(
      combinedText,
      sanitizeNutritionPer100g(parseBestNutritionBlock(combinedText))
    );
    if (
      parsed &&
      nutritionFieldCount(parsed) >= 2 &&
      (isConfidentLabelNutrition(parsed, combinedText) ||
        hasFullNutritionTable(combinedText) ||
        nutritionFieldCount(parsed) >= 3)
    ) {
      return {
        nutrition: parsed,
        count: nutritionFieldCount(parsed),
        imageId: selectedImageId,
      };
    }
  }

  if (selectedOnly && selectedImageId) return null;

  const labelHits = perImageNutrition
    .filter((p) => hasPackLabelSection(p.text || '') && (p.confident || p.labelChunk))
    .sort((a, b) => {
      const scoreA =
        (a.ocrScore || 0) +
        (hasFullNutritionTable(a.text || '') ? 50 : 0) +
        (a.rowEvidence || 0) * 15 +
        (a.nutritionImage ? 30 : 0) +
        (a.confident ? 20 : 0) +
        a.count;
      const scoreB =
        (b.ocrScore || 0) +
        (hasFullNutritionTable(b.text || '') ? 50 : 0) +
        (b.rowEvidence || 0) * 15 +
        (b.nutritionImage ? 30 : 0) +
        (b.confident ? 20 : 0) +
        b.count;
      return scoreB - scoreA;
    });
  if (labelHits.length && labelHits[0].nutrition) {
    const top = labelHits[0];
    const n = refineEnergyFromLabel(top.text || combinedText, sanitizeNutritionPer100g(top.nutrition));
    const ok =
      n &&
      (isConfidentLabelNutrition(n, top.text || '') ||
        ((top.ocrScore || 0) >= 55 && nutritionFieldCount(n) >= 2));
    if (ok) {
      return { nutrition: n, count: nutritionFieldCount(n), imageId: top.imageId };
    }
  }

  return null;
}

/**
 * @param {object} state
 * @param {string} text
 */
function applyOcrText(state, text, imageId = null, options = {}) {
  state.combinedText += '\n' + text;

  const blocks = collectAllNutritionBlocks(text);
  for (const b of blocks) {
    state.perImageBlocks.push(b);
  }

  let nutrition = parseBestNutritionBlock(text);
  const labelScore = scoreLabelOcrText(text);
  // scoreLabelOcrText is often stronger on noisy BOP OCR (WickedGud top-left
  // tables). Prefer it when it recovers a fuller core macro set.
  {
    const scoredN = labelScore?.nutrition;
    if (
      scoredN &&
      nutritionFieldCount(scoredN) > nutritionFieldCount(nutrition) &&
      (hasCoreNutritionForScore(scoredN) ||
        nutritionFieldCount(scoredN) >= 4 ||
        !nutrition)
    ) {
      nutrition = scoredN;
    }
  }
  const supplemental = options.supplementalNutrition;
  if (nutrition && supplemental && (options.supplementalRowEvidence || 0) >= 3) {
    const primaryEnergy = Number(nutrition.energy_kcal);
    const supplementalEnergy = Number(supplemental.energy_kcal);
    const sameTable =
      !Number.isFinite(primaryEnergy) ||
      !Number.isFinite(supplementalEnergy) ||
      Math.abs(primaryEnergy - supplementalEnergy) <= Math.max(15, primaryEnergy * 0.04);
    if (sameTable) {
      // Supplement only fields the selected nutrition read missed. Both reads
      // come from the same image and agree on energy, so this recovers faint
      // rows without allowing a second OCR pass to overwrite stronger values.
      nutrition = { ...supplemental, ...nutrition };
      const primarySugar = Number(nutrition.sugar_g);
      const primaryAdded = Number(nutrition.added_sugar_g);
      const supplementalSugar = Number(supplemental.sugar_g);
      if (
        Number.isFinite(primarySugar) &&
        Number.isFinite(primaryAdded) &&
        Math.abs(primarySugar - primaryAdded) <= 0.05 &&
        Number.isFinite(supplementalSugar) &&
        supplementalSugar >= primaryAdded &&
        supplementalSugar > primarySugar
      ) {
        // Some partial reads see only Added Sugars, which the parser copies to
        // total sugar. A row-supported companion read can restore the missing
        // total while preserving the primary added-sugar value.
        nutrition.sugar_g = supplementalSugar;
      }
    }
  }
  if (
    nutrition &&
    nutrition.carbs_g == null &&
    nutrition.energy_kcal != null &&
    nutrition.protein_g != null &&
    nutrition.fat_g != null
  ) {
    const implied =
      (Number(nutrition.energy_kcal) -
        Number(nutrition.protein_g) * 4 -
        Number(nutrition.fat_g) * 9) /
      4;
    if (implied >= 0 && implied <= 90) {
      nutrition.carbs_g = Math.round(implied * 10) / 10;
      nutrition._carbsRecoveredFromEnergy = true;
    }
  }
  const count = nutritionFieldCount(nutrition);
  const labelChunk = hasPackLabelSection(text);
  const anchoredParse =
    labelScore.nutrition?.energy_kcal != null &&
    (labelScore.rowEvidence || 0) >= 1 &&
    nutritionFieldCount(labelScore.nutrition) >= 3;

  const coreComplete = hasCoreNutritionForScore(nutrition) && count >= 4;
  const tableLike =
    labelChunk ||
    hasFullNutritionTable(text) ||
    (labelScore.score || 0) >= 40 ||
    anchoredParse ||
    coreComplete;
  const effectiveOcrScore = anchoredParse
    ? Math.max(labelScore.score || 0, 60 + nutritionFieldCount(labelScore.nutrition) * 5)
    : labelScore.score || 0;
  if (nutrition && count > 0 && tableLike) {
    state.perImageNutrition.push({
      nutrition,
      count: nutritionFieldCount(nutrition),
      imageId,
      text,
      labelChunk: labelChunk || hasFullNutritionTable(text),
      confident:
        labelScore.confident ||
        isConfidentLabelNutrition(nutrition, text) ||
        coreComplete,
      ocrScore: effectiveOcrScore,
      rowEvidence: labelScore.rowEvidence || 0,
      nutritionImage: Boolean(options.nutritionImage),
    });
  }

  const score =
    effectiveOcrScore ||
    count + (labelChunk ? 3 : 0) + (options.nutritionImage ? 4 : 0) + (nutrition?.energy_kcal ? 2 : 0);
  const bestScore =
    (state.bestOcrScore || 0) +
    state.bestCount +
    (state.bestFromLabelChunk ? 3 : 0) +
    (state.bestNutritionImage ? 4 : 0) +
    (state.bestNutrition?.energy_kcal ? 2 : 0);

  const strongParse = count >= 3 || (labelScore.score || 0) >= 50;
  if (nutrition && (labelChunk || hasFullNutritionTable(text) || strongParse) && score > bestScore) {
    state.bestNutrition = nutrition;
    state.bestCount = nutritionFieldCount(state.bestNutrition);
    state.bestNutritionImageId = imageId;
    state.bestFromLabelChunk = labelChunk || hasFullNutritionTable(text);
    state.bestNutritionImage = Boolean(options.nutritionImage);
    state.bestOcrScore = effectiveOcrScore;
    state.bestRowEvidence = labelScore.rowEvidence || 0;
  }

  collectBarcodesFromText(text, state.barcodesFound);
  const ing = sanitizeIngredientsText(extractIngredientsFromOcr(text));
  if (ing.length > state.ingredientsText.length) state.ingredientsText = ing;
}

function applyCompositionText(state, text) {
  if (!text?.trim()) return;
  state.compositionText += `\n${text}`;
  collectBarcodesFromText(text, state.barcodesFound);
  const ing = sanitizeIngredientsText(extractIngredientsFromOcr(text));
  if (ing.length > state.ingredientsText.length) state.ingredientsText = ing;
}

/** What a read collects, photo by photo, before finishOcrState picks the result. */
function newOcrState() {
  return {
    combinedText: '',
    bestNutrition: null,
    bestCount: 0,
    bestNutritionImageId: null,
    bestFromLabelChunk: false,
    bestNutritionImage: false,
    bestOcrScore: 0,
    bestRowEvidence: 0,
    compositionText: '',
    ingredientsText: '',
    perImageBlocks: [],
    perImageNutrition: [],
    barcodesFound: new Set(),
    /** Engines whose text was read ('paddle' / 'tesseract' / 'paddle-browser'). */
    engines: new Set(),
  };
}

/**
 * Whether the photos read so far hold a confident nutrition table, so the
 * rest need not be read.
 * @param {ReturnType<typeof newOcrState>} state
 */
function haveConfidentTable(state) {
  const strongLabel = state.perImageNutrition.find(
    (p) =>
      p.nutritionImage &&
      p.nutrition?.energy_kcal > 0 &&
      ((p.confident &&
        p.count >= 6 &&
        p.rowEvidence >= 5 &&
        p.ocrScore >= 120) ||
        (hasCoreNutritionForScore(p.nutrition) && p.count >= 5))
  );
  const bestEnergy = Number(state.bestNutrition?.energy_kcal);
  const beverageEnergy =
    String(state.bestNutrition?.per || '').toLowerCase().includes('ml') &&
    bestEnergy >= 15 &&
    bestEnergy <= 150;
  const coreFromBest =
    hasCoreNutritionForScore(state.bestNutrition) &&
    nutritionFieldCount(state.bestNutrition) >= 5 &&
    (bestEnergy >= 150 || beverageEnergy);
  return Boolean(strongLabel || coreFromBest);
}

/**
 * The read extractFromProductImages makes, from pack photos the extension has
 * already read on the user's device with PaddleOCR (browserLabelReads.js
 * checked them): each photo's lines become text as the server's own PaddleOCR
 * reads do, and go through the same parsing, order and winner choice. No image
 * is fetched or OCRed. Null when no photo had text.
 * @param {import('./browserLabelReads.js').BrowserLabelReads} reads
 * @param {{ selectedImageUrl?: string, ocrSelectedOnly?: boolean }} [options]
 */
export function extractFromBrowserReads(reads, options = {}) {
  const selectedImageId = amazonImageIdFromUrl(options.selectedImageUrl || '');
  const ocrSelectedOnly = options.ocrSelectedOnly === true;
  let photos = reads.photos;
  if (ocrSelectedOnly && selectedImageId) {
    const selected = photos.filter((p) => p.imageId === selectedImageId);
    if (selected.length) photos = selected;
  }
  // The order the server reads uploads in (orderedBuffers below).
  const roleRank = (r) => (r === 'nutrition_table' ? 0 : r === 'back_of_pack' ? 1 : 2);
  photos = [...photos].sort(
    (a, b) =>
      Number(a.preferInvert) - Number(b.preferInvert) ||
      roleRank(a.imageRole) - roleRank(b.imageRole) ||
      b.triageScore - a.triageScore
  );

  const state = newOcrState();
  let ocrSuccess = 0;
  for (const photo of photos) {
    const text = linesFromBoxes(photo.lines);
    if (!text.trim()) continue;
    ocrSuccess += 1;
    state.engines.add(BROWSER_OCR_ENGINE);
    // As ocrWithEscalation marks a PaddleOCR read: a label photo, or a complete table.
    const paddle = scoreLabelOcrText(text);
    const complete = paddle.confident && paddle.nutrition?.fat_g != null && nutritionFieldCount(paddle.nutrition) >= 5;
    const labelImage = photo.labelImage || photo.imageRole === 'nutrition_table' || photo.imageRole === 'back_of_pack';
    applyOcrText(state, normalizeOcrText(text), photo.imageId, { nutritionImage: complete || labelImage });
    applyCompositionText(state, text);
    if (haveConfidentTable(state)) break;
  }
  return finishOcrState(state, {
    selectedImageId,
    ocrSelectedOnly,
    ocrAttempts: photos.length,
    ocrSuccess,
    ocrBudgetExceeded: false,
    noText: () => null,
  });
}

/**
 * The read's result from the text applied to `state`: the winning nutrition
 * table (refined against all the text), ingredients, variants and barcodes.
 * `noText` gives the result when no text was read (null for none).
 * @param {ReturnType<typeof newOcrState>} state
 * @param {{ selectedImageId: string | null, ocrSelectedOnly: boolean, ocrAttempts: number, ocrSuccess: number, ocrBudgetExceeded: boolean, noText: () => object | null }} read
 */
function finishOcrState(state, { selectedImageId, ocrSelectedOnly, ocrAttempts, ocrSuccess, ocrBudgetExceeded, noText }) {
  let {
    combinedText,
    compositionText,
    bestNutrition,
    bestCount,
    ingredientsText,
    perImageBlocks,
    barcodesFound,
  } = state;

  const winner = pickNutritionWinner(state, selectedImageId, ocrSelectedOnly);
  if (winner) {
    bestNutrition = winner.nutrition;
    bestCount = winner.count;
    state.bestNutritionImageId = winner.imageId;
  } else if (!ocrSelectedOnly) {
    if (
      (!bestNutrition || bestCount < 3) &&
      hasPackLabelSection(combinedText)
    ) {
      const fromCombined = refineEnergyFromLabel(
        combinedText,
        sanitizeNutritionPer100g(parseBestNutritionBlock(combinedText))
      );
      const combinedCount = nutritionFieldCount(fromCombined);
      if (
        fromCombined &&
        isConfidentLabelNutrition(fromCombined, combinedText) &&
        combinedCount > bestCount
      ) {
        bestNutrition = fromCombined;
        bestCount = combinedCount;
      }
    }
  } else if (bestNutrition) {
    const labelText =
      (ocrSelectedOnly &&
        state.perImageNutrition.find((p) => p.imageId === state.bestNutritionImageId)?.text) ||
      combinedText;
    bestNutrition = refineEnergyFromLabel(labelText, sanitizeNutritionPer100g(bestNutrition));
    bestCount = nutritionFieldCount(bestNutrition);
  }

  if (bestNutrition && combinedText.trim()) {
    bestNutrition = refineEnergyFromLabel(
      combinedText,
      sanitizeNutritionPer100g(bestNutrition)
    );
    bestCount = nutritionFieldCount(bestNutrition);
  }

  const combinedIng = sanitizeIngredientsText(extractIngredientsFromOcr(combinedText));
  if (combinedIng.length > ingredientsText.length) {
    ingredientsText = combinedIng;
  }

  if (ocrAttempts > 0 && ocrSuccess === 0) {
    console.warn('[EcoHealth] OCR: no images could be read — using alt text only');
    const altOnly = noText();
    if (altOnly) {
      altOnly.ocrAttempted = true;
      altOnly.ocrImageCount = 0;
      altOnly.ocrBudgetExceeded = ocrBudgetExceeded;
    }
    return altOnly;
  }

  if (!combinedText.trim()) {
    const altOnly = noText();
    if (altOnly && ocrAttempts > 0) {
      altOnly.ocrAttempted = true;
      altOnly.ocrImageCount = 0;
      altOnly.ocrBudgetExceeded = ocrBudgetExceeded;
    }
    return altOnly;
  }

  let variantBlocks = dedupeNutritionBlocks(perImageBlocks);
  if (variantBlocks.length < 2) {
    variantBlocks = dedupeNutritionBlocks([
      ...variantBlocks,
      ...collectAllNutritionBlocks(combinedText),
      ...parseVariantBlocks(combinedText),
    ]);
  }

  const barcode = pickResultBarcode(barcodesFound, variantBlocks);

  const labelPackDetected =
    hasPackLabelSection(combinedText) &&
    (ingredientsText.length > 15 ||
      nutritionFieldCount(bestNutrition) >= 2 ||
      bestNutrition?.energy_kcal != null);

  return {
    text: combinedText,
    compositionText,
    nutrition: bestNutrition,
    barcode,
    barcodes: [...barcodesFound],
    ingredientsText,
    variants: variantBlocks.length >= 2 ? variantBlocks : undefined,
    sources: ocrSuccess > 0 ? ['product_image_ocr'] : ['product_image_alt'],
    ocrImageCount: ocrSuccess,
    ocrAttempted: ocrAttempts > 0,
    ocrBudgetExceeded,
    labelPackDetected,
    bestNutritionImageId: state.bestNutritionImageId,
    ocrParsedFields: nutritionFieldCount(bestNutrition),
    nutritionConfident: isConfidentLabelNutrition(bestNutrition, combinedText),
    // A read made only by PaddleOCR may outrank an Open Food Facts record
    // (merge.js); one Tesseract helped with may not.
    nutritionEngine: state.engines.size === 1 ? [...state.engines][0] : state.engines.size ? 'mixed' : null,
  };
}

/**
 * @param {Array<{ url: string, alt?: string }>} images
 * @param {{ selectedImageUrl?: string, imageBuffers?: Array<{ base64: string, mimeType?: string, alt?: string, url?: string }>, timeScale?: number }} [options]
 *   timeScale stretches the per-pass windows on hosts slower than one full core.
 */
export async function extractFromProductImages(images, options = {}) {
  const deadline =
    options.deadline ??
    (options.ocrBudgetMs ? Date.now() + options.ocrBudgetMs : Date.now() + DEFAULT_OCR_BUDGET_MS);
  const timeScale = Math.max(1, options.timeScale ?? OCR_TIME_SCALE);

  let imageBuffers = options.imageBuffers || [];
  const selectedImageId = amazonImageIdFromUrl(options.selectedImageUrl || '');
  const ocrSelectedOnly = options.ocrSelectedOnly === true;

  if (ocrSelectedOnly && selectedImageId) {
    const filtered = imageBuffers.filter(
      (b) => amazonImageIdFromUrl(b.url || '') === selectedImageId
    );
    if (filtered.length) imageBuffers = filtered;
  }

  imageBuffers = [...imageBuffers].sort(
    (a, b) => bufferSortPriority(b) - bufferSortPriority(a)
  );

  if (options.autoNutritionOcr && imageBuffers.length && !ocrSelectedOnly) {
    // Barcode-role buffers don't consume Tesseract slots (they're decoded by
    // zxing in the analyze route, and skipped by the OCR loop below).
    const cap = MAX_AUTO_NUTRITION_IMAGES;
    const seen = new Set();
    /** @type {typeof imageBuffers} */
    const merged = [];
    const countOcr = () => merged.filter((b) => b.imageRole !== 'barcode').length;
    const pushBuf = (b) => {
      if (!b) return;
      if (b.imageRole !== 'barcode' && countOcr() >= cap) return;
      const id = ocrBufferKey(b);
      if (id && seen.has(id)) return;
      if (id) seen.add(id);
      merged.push(b);
    };
    // Always keep the user-selected gallery thumb (e.g. nutrition table slide).
    if (selectedImageId) {
      const selectedBuf = imageBuffers.find(
        (b) => amazonImageIdFromUrl(b.url || '') === selectedImageId
      );
      pushBuf(selectedBuf);
    }
    for (const b of imageBuffers) pushBuf(b);
    if (merged.length) imageBuffers = merged;
    else imageBuffers = imageBuffers.slice(0, cap);
  } else {
    imageBuffers = [...imageBuffers].sort(
      (a, b) => (b.nutritionImage ? 1 : 0) - (a.nutritionImage ? 1 : 0)
    );
  }

  let ranked = [...(images || [])]
    .filter((img) => img?.url?.startsWith('http'))
    .map((img) => ({ ...img, url: upgradeAmazonImageUrl(img.url) }))
    .filter((img) => isAllowedImageUrl(img.url));

  const selected = options.selectedImageUrl
    ? upgradeAmazonImageUrl(options.selectedImageUrl)
    : null;
  if (selected && isAllowedImageUrl(selected)) {
    const hit = ranked.find((i) => urlsMatch(i.url, selected));
    if (hit) hit.priority = (hit.priority || 0) + 100;
    else ranked.unshift({ url: selected, alt: '', priority: 100 });
  }

  ranked = ranked
    .sort(
      (a, b) =>
        (b.priority || 0) + scoreImage(b) - ((a.priority || 0) + scoreImage(a))
    )
    .slice(0, MAX_IMAGES);

  if (!ranked.length && !imageBuffers.length) return null;

  let createWorker;
  try {
    ({ createWorker } = await import('tesseract.js'));
  } catch {
    console.warn('[EcoHealth] tesseract.js not installed — run npm install in backend/');
    return extractFromImageAltsOnly(ranked);
  }

  let worker;
  try {
    worker = createMemoizedOcrWorker(() => createWorker('eng'));
    await worker.setParameters({ tessedit_pageseg_mode: '6' });

    const state = newOcrState();
    let ocrAttempts = 0;
    let ocrSuccess = 0;
    let ocrBudgetExceeded = false;

    // P0/P4: a candidate without a label flag still gets a cheap full-image OCR;
    // if that text looks like a nutrition table (but isn't yet confident), escalate
    // *this* image through the crop+preprocess label pipeline. Escalations are
    // capped so the extra heavy passes never blow the request's OCR budget.
    let labelEscalations = 0;
    const MAX_LABEL_ESCALATIONS = 1;
    // Per-image OCR ceiling: bounds each image so a single heavy composite can't
    // eat the whole request budget and starve the cleaner images behind it.
    const PER_IMAGE_OCR_MS = 8_000 * timeScale;
    // The cheap keyword-gate pass must show at least one
    // of these before we spend the expensive crop+preprocess escalation. Busy
    // lifestyle/food shots mis-triaged as nutrition slides produce none, so they
    // are discarded cheaply instead of eating the OCR budget.
    const NUTRITION_TEXT_HINT =
      /nutrition|energy|kcal|protein|carbohydrate|per\s*100|per\s*serve|%\s*(?:rda|gda)|saturated|sodium|sugars?/i;
    // Cap the cheap keyword-gate pass so it can't itself eat the per-image
    // budget (a busy composite's single flat pass is ~1.5s; multi-psm fallback
    // was burning 5s+ on images we end up discarding anyway).
    const GATE_PASS_MS = 2_500 * timeScale;
    // Label escalation must fit inside the global ~18–22s budget — one heavy
    // multi-region pass used to burn 35s alone.
    const PER_IMAGE_OCR_MS_LABEL = 12_000 * timeScale;
    const tesseractWithEscalation = async (buffer, url, labelImage, deadline, imageRole, opts = {}) => {
      // Fast top-left probe for full-frame BOP / nutrition slides where the
      // FSSAI table sits top-left (WickedGud etc.). Beats burning 30s+ on
      // right-side cooking-instruction crops.
      if (
        (imageRole === 'nutrition_table' || imageRole === 'back_of_pack') &&
        !/#(?:label|back)-crop/i.test(url || '') &&
        !overOcrBudget(deadline)
      ) {
        try {
          const tl = await extractTopLeftNutritionCrop(buffer);
          if (tl) {
            const soft = await preprocessLabelBufferSoft(tl);
            const tlDeadline = Math.min(deadline, Date.now() + 7_000 * timeScale);
            const tlText = await recognizeBufferSafe(
              worker,
              soft,
              `${url}#tl-probe`,
              tlDeadline
            ).catch((e) => {
              if (e instanceof OcrTimeoutError) return '';
              throw e;
            });
            const tlScore = scoreLabelOcrText(tlText);
            // Require a real core macro set (incl. fat or sat fat). Sparse
            // energy+carbs+sugar hits used to short-circuit before fat OCR and
            // left WickedGud-style packs on the category estimate path. The
            // fat row must be in the crop: fat back-solved from energy (crop
            // cut off above it, Troovy) would pass for the whole table.
            if (
              hasCoreNutritionForScore(tlScore.nutrition) &&
              nutritionFieldCount(tlScore.nutrition) >= 5 &&
              /\bfat\b/i.test(tlText)
            ) {
              console.info(
                '[EcoHealth] top-left nutrition probe hit:',
                url.slice(-40),
                `fields=${nutritionFieldCount(tlScore.nutrition)}`,
                `energy=${tlScore.nutrition.energy_kcal}`
              );
              return {
                text: tlText,
                compositionText: tlText,
                nutritionImage: true,
              };
            }
          }
        } catch (e) {
          if (!(e instanceof OcrTimeoutError)) {
            console.warn('[EcoHealth] top-left probe failed:', e.message || e);
          }
        }
      }

      // Fast invert probe for white-on-red / white-on-magenta brand nutrition
      // panels (WickedGud). Prefer the LEFT half — table is left, ingredients right.
      let lightOnDarkHint = Boolean(opts.preferInvert);
      if (
        !lightOnDarkHint &&
        (imageRole === 'nutrition_table' || labelImage) &&
        !overOcrBudget(deadline)
      ) {
        try {
          lightOnDarkHint = await looksLightOnDark(buffer);
        } catch {
          lightOnDarkHint = false;
        }
      }
      let invertProbeFailed = false;
      if (
        lightOnDarkHint &&
        !/#(?:label|back)-crop/i.test(url || '') &&
        !overOcrBudget(deadline)
      ) {
        try {
          let invTarget = buffer;
          try {
            const sharpMod = (await import('sharp')).default;
            const meta = await sharpMod(buffer).metadata();
            if (meta.width && meta.height && meta.width >= 400) {
              invTarget = await sharpMod(buffer)
                .extract({
                  left: 0,
                  top: 0,
                  width: Math.floor(meta.width * 0.58),
                  height: meta.height,
                })
                .jpeg({ quality: 92 })
                .toBuffer();
            }
          } catch {
            invTarget = buffer;
          }
          const inverted = await preprocessLabelBufferInverted(invTarget);
          const invDeadline = Math.min(deadline, Date.now() + 8_000 * timeScale);
          const invText = await recognizeBufferSafe(
            worker,
            inverted,
            `${url}#inv-probe`,
            invDeadline
          ).catch((e) => {
            if (e instanceof OcrTimeoutError) return '';
            throw e;
          });
          const invScore = scoreLabelOcrText(invText);
          if (
            hasCoreNutritionForScore(invScore.nutrition) &&
            nutritionFieldCount(invScore.nutrition) >= 5
          ) {
            console.info(
              '[EcoHealth] invert nutrition probe hit:',
              url.slice(-40),
              `fields=${nutritionFieldCount(invScore.nutrition)}`,
              `energy=${invScore.nutrition.energy_kcal}`
            );
            return {
              text: invText,
              compositionText: invText,
              nutritionImage: true,
            };
          }
          invertProbeFailed = true;
        } catch (e) {
          invertProbeFailed = true;
          if (!(e instanceof OcrTimeoutError)) {
            console.warn('[EcoHealth] invert probe failed:', e.message || e);
          }
        }
      }

      // Start with ONE cheap flat pass — it both reads clean infographic slides
      // outright and tells us (via keywords) whether escalation is worthwhile.
      const gateDeadline = Math.min(deadline, Date.now() + GATE_PASS_MS);
      const flat = await recognizeBufferSafe(worker, buffer, url, gateDeadline).catch((e) => {
        if (e instanceof OcrTimeoutError) return '';
        throw e;
      });
      const sc = scoreLabelOcrText(flat);
      // A "confident" flat parse that lacks fat/protein is usually column-bleed
      // (e.g. 583 kcal with no fat). Always escalate labeled nutrition slides so
      // the invert/whitelist pass can recover the full table.
      const flatComplete =
        sc.confident &&
        sc.nutrition?.fat_g != null &&
        nutritionFieldCount(sc.nutrition) >= 5;
      if (flatComplete) {
        return { text: flat, compositionText: flat, nutritionImage: true };
      }

      const hasSignal = NUTRITION_TEXT_HINT.test(flat) || sc.score >= 30;
      let lightOnDark = lightOnDarkHint;
      if (!hasSignal && !lightOnDark && labelImage && !overOcrBudget(deadline)) {
        try {
          lightOnDark = await looksLightOnDark(buffer);
        } catch {
          lightOnDark = false;
        }
      }
      const worthEscalate =
        hasSignal ||
        lightOnDark ||
        imageRole === 'back_of_pack' ||
        imageRole === 'nutrition_table';
      const canEscalate =
        (labelImage ||
          imageRole === 'back_of_pack' ||
          imageRole === 'nutrition_table' ||
          hasSignal) &&
        labelEscalations < MAX_LABEL_ESCALATIONS &&
        !overOcrBudget(deadline) &&
        // Invert probe already spent ~8s on this light-on-dark slide — don't
        // burn the rest of the request on a multi-region escalate that usually
        // still returns fields=0 (WickedGud red panel). Move on to BOP.
        !(invertProbeFailed && deadline - Date.now() < 12_000 * timeScale);
      if (!worthEscalate || !canEscalate) {
        return { text: flat, compositionText: flat, nutritionImage: labelImage };
      }
      labelEscalations += 1;
      console.info('[EcoHealth] escalating image to label OCR:', url.slice(-40), `flatScore=${sc.score}`, lightOnDark ? 'lightOnDark' : '');
      const labelResult = await recognizeLabelImage(worker, buffer, url, deadline, {
        returnDetails: true,
        backOfPack: imageRole === 'back_of_pack' || imageRole === 'nutrition_table',
      });
      const labelText = labelResult.text || '';
      const labelScore = scoreLabelOcrText(labelText);
      const compositionText = [flat, labelResult.compositionText].filter(Boolean).join('\n');
      const consensusNutrition = labelResult.consensusNutrition || null;
      const labelHasAnchoredNutrition = labelScore.nutrition?.energy_kcal != null;
      return labelText.trim() && (labelScore.score >= sc.score || labelHasAnchoredNutrition)
        ? {
            text: labelText,
            compositionText,
            nutritionImage: true,
            supplementalNutrition: consensusNutrition,
            supplementalRowEvidence: consensusNutrition ? 3 : 0,
          }
        : {
            text: flat,
            compositionText,
            nutritionImage: labelImage,
            supplementalNutrition: consensusNutrition,
            supplementalRowEvidence: consensusNutrition ? 3 : 0,
          };
    };
    // PaddleOCR reads the whole photo in one pass, far more accurately than the
    // Tesseract probes and passes above. Those stay as the fallback: where
    // PaddleOCR is off or missing, and for a photo whose PaddleOCR text looks
    // like a nutrition table that is not yet a complete one.
    const ocrWithEscalation = async (buffer, url, labelImage, deadline, imageRole, opts = {}) => {
      let paddleText = null;
      try {
        paddleText = await recognizeWithPaddle(buffer, deadline);
      } catch (e) {
        if (e instanceof OcrTimeoutError) throw e;
        console.warn('[EcoHealth] PaddleOCR pass failed:', e.message || e);
      }
      if (paddleText == null) {
        const read = await tesseractWithEscalation(buffer, url, labelImage, deadline, imageRole, opts);
        return { ...read, engine: 'tesseract' };
      }
      const paddle = scoreLabelOcrText(paddleText);
      const complete =
        paddle.confident &&
        paddle.nutrition?.fat_g != null &&
        nutritionFieldCount(paddle.nutrition) >= 5;
      if (complete) {
        console.info(
          '[EcoHealth] PaddleOCR read the table:',
          url.slice(-40),
          `fields=${nutritionFieldCount(paddle.nutrition)}`,
          `energy=${paddle.nutrition.energy_kcal}`
        );
        return { text: paddleText, compositionText: paddleText, nutritionImage: true, engine: 'paddle' };
      }
      const labelRole = imageRole === 'nutrition_table' || imageRole === 'back_of_pack';
      // No sign of a table anywhere in the photo: nothing for Tesseract to find.
      if ((!NUTRITION_TEXT_HINT.test(paddleText) && !labelRole) || overOcrBudget(deadline)) {
        return { text: paddleText, compositionText: paddleText, nutritionImage: labelImage, engine: 'paddle' };
      }
      const fallback = await tesseractWithEscalation(
        buffer,
        url,
        labelImage,
        deadline,
        imageRole,
        opts
      ).catch((e) => {
        if (e instanceof OcrTimeoutError) return null;
        throw e;
      });
      const compositionText = [paddleText, fallback?.compositionText].filter(Boolean).join('\n');
      if (!fallback?.text?.trim() || scoreLabelOcrText(fallback.text).score < paddle.score) {
        return { text: paddleText, compositionText, nutritionImage: labelImage || labelRole, engine: 'paddle' };
      }
      return { ...fallback, compositionText, engine: 'tesseract' };
    };
    const bufferedUrls = new Set(
      imageBuffers.map((b) => b.url).filter(Boolean)
    );

    // Process dedicated nutrition_table buffers first. Invert-preferring
    // marketing slides (coloured light-on-dark panels) run after — they often
    // look like labels but OCR poorly and used to starve the real FSSAI table.
    // Preferring back_of_pack over nutrition_table used to burn the ~18s budget
    // on manufacturer/lifestyle thumbs before juice/soda label composites ran.
    const orderedBuffers = [...imageBuffers].sort((a, b) => {
      // Non-invert first; saturated brand panels (preferInvert) run after.
      const invertRank = (x) => (x.preferInvert ? 1 : 0);
      const roleRank = (r) =>
        r === 'nutrition_table' ? 0 : r === 'back_of_pack' ? 1 : 2;
      const cropRank = (x) => (/#(?:label|back)-crop/i.test(x.url || '') ? 1 : 0);
      return (
        invertRank(a) - invertRank(b) ||
        roleRank(a.imageRole) - roleRank(b.imageRole) ||
        cropRank(a) - cropRank(b) ||
        (b.triageScore || 0) - (a.triageScore || 0)
      );
    });

    // Full-frame of the same Amazon image already covers client mid-right crops.
    const fullFrameIds = new Set(
      orderedBuffers
        .filter((b) => b?.url && !/#(?:label|back)-crop/i.test(b.url))
        .map((b) => amazonImageIdFromUrl(b.url))
        .filter(Boolean)
    );

    for (const bufImg of orderedBuffers) {
      if (overOcrBudget(deadline)) {
        ocrBudgetExceeded = true;
        console.warn('[EcoHealth] OCR budget reached — returning best result so far');
        break;
      }
      if (!bufImg?.base64) continue;
      // Barcode slides carry no nutrition text — zxing decodes them in the
      // analyze route; spending a Tesseract pass here would only add latency.
      if (bufImg.imageRole === 'barcode') continue;
      // Skip mid-right / back crops when the full frame is queued. Keep
      // #label-crop-left — brand panels need the left table band for invert OCR.
      if (/#(?:label-crop-midright|back-crop)/i.test(bufImg.url || '')) {
        const cropId = amazonImageIdFromUrl(bufImg.url || '');
        if (cropId && fullFrameIds.has(cropId)) continue;
      }
      let buffer;
      try {
        buffer = Buffer.from(bufImg.base64, 'base64');
      } catch {
        continue;
      }
      const contentType = bufImg.mimeType || 'image/jpeg';
      if (!isSupportedOcrImage(buffer, contentType)) continue;

      const labelImage =
        Boolean(bufImg.nutritionImage || bufImg.barcodeImage) ||
        bufImg.imageRole === 'back_of_pack' ||
        bufImg.imageRole === 'nutrition_table';
      ocrAttempts += 1;
      let rawText;
      let compositionText = '';
      let supplementalNutrition = null;
      let supplementalRowEvidence = 0;
      let nutritionImage = labelImage;
      let engine = 'tesseract';
      const perImageMs =
        bufImg.imageRole === 'nutrition_table' || bufImg.imageRole === 'back_of_pack'
          ? PER_IMAGE_OCR_MS_LABEL
          : PER_IMAGE_OCR_MS;
      const imgDeadline = Math.min(deadline, Date.now() + perImageMs);
      try {
        const r = await ocrWithEscalation(
          buffer,
          bufImg.url || 'extension-buffer',
          labelImage,
          imgDeadline,
          bufImg.imageRole,
          { preferInvert: Boolean(bufImg.preferInvert) }
        );
        rawText = r.text;
        compositionText = r.compositionText || '';
        supplementalNutrition = r.supplementalNutrition || null;
        supplementalRowEvidence = r.supplementalRowEvidence || 0;
        nutritionImage = r.nutritionImage;
        engine = r.engine || engine;
      } catch (e) {
        if (e instanceof OcrTimeoutError) {
          // Global budget gone → stop. Otherwise it was just this image's slice —
          // move on to the next (cleaner) image instead of aborting everything.
          if (overOcrBudget(deadline)) {
            ocrBudgetExceeded = true;
            console.warn('[EcoHealth] OCR budget exhausted — returning best result so far');
            break;
          }
          continue;
        }
        throw e;
      }
      if (!rawText?.trim()) continue;

      ocrSuccess += 1;
      state.engines.add(engine);
      applyOcrText(
        state,
        normalizeOcrText(rawText),
        amazonImageIdFromUrl(bufImg.url || ''),
        { nutritionImage, supplementalNutrition, supplementalRowEvidence }
      );
      applyCompositionText(state, compositionText);
      if (haveConfidentTable(state)) {
        console.info(
          '[EcoHealth] Found confident nutrition table, skipping remaining buffers'
        );
        break;
      }
    }

    // Pre-fetch remote images in parallel (network is the slow part) so OCR,
    // which must run sequentially on the single worker, isn't gated on fetches.
    const toFetch = ranked.filter((img) => !(img.url && bufferedUrls.has(img.url)));
    /** @type {Map<string, { buffer: Buffer, contentType: string }>} */
    const fetchedMap = new Map();
    await Promise.all(
      toFetch.slice(0, MAX_IMAGES).map(async (img) => {
        const f = await fetchImageBuffer(img.url);
        if (f) fetchedMap.set(img.url, f);
      })
    );

    for (const img of ranked) {
      if (overOcrBudget(deadline)) {
        ocrBudgetExceeded = true;
        break;
      }
      if (img.url && bufferedUrls.has(img.url)) continue;

      const altText = (img.alt || '').trim();
      if (altText.length > 20) state.combinedText += '\n' + altText;

      const fetched = fetchedMap.get(img.url);
      if (!fetched) continue;

      const { buffer, contentType } = fetched;
      if (!isSupportedOcrImage(buffer, contentType)) {
        console.warn(
          '[EcoHealth] OCR skip (unsupported format):',
          img.url.slice(0, 100),
          contentType || 'unknown'
        );
        continue;
      }

      const labelImage = isLikelyNutritionImage(img);
      ocrAttempts += 1;
      let rawText;
      let compositionText = '';
      let supplementalNutrition = null;
      let supplementalRowEvidence = 0;
      let nutritionImage = labelImage;
      let engine = 'tesseract';
      const imgDeadline = Math.min(deadline, Date.now() + PER_IMAGE_OCR_MS);
      try {
        const r = await ocrWithEscalation(buffer, img.url, labelImage, imgDeadline);
        rawText = r.text;
        compositionText = r.compositionText || '';
        supplementalNutrition = r.supplementalNutrition || null;
        supplementalRowEvidence = r.supplementalRowEvidence || 0;
        nutritionImage = r.nutritionImage;
        engine = r.engine || engine;
      } catch (e) {
        if (e instanceof OcrTimeoutError) {
          if (overOcrBudget(deadline)) {
            ocrBudgetExceeded = true;
            console.warn('[EcoHealth] OCR budget exhausted — returning best result so far');
            break;
          }
          continue;
        }
        throw e;
      }
      if (!rawText?.trim()) continue;

      ocrSuccess += 1;
      state.engines.add(engine);
      applyOcrText(state, normalizeOcrText(rawText), amazonImageIdFromUrl(img.url), {
        nutritionImage,
        supplementalNutrition,
        supplementalRowEvidence,
      });
      applyCompositionText(state, compositionText);

      if (
        (nutritionFieldCount(state.bestNutrition) >= 6 &&
          state.bestRowEvidence >= 5 &&
          isConfidentLabelNutrition(state.bestNutrition, state.combinedText)) ||
        (hasCoreNutritionForScore(state.bestNutrition) &&
          nutritionFieldCount(state.bestNutrition) >= 5 &&
          (Number(state.bestNutrition?.energy_kcal) >= 150 ||
            (String(state.bestNutrition?.per || '').toLowerCase().includes('ml') &&
              Number(state.bestNutrition?.energy_kcal) >= 15 &&
              Number(state.bestNutrition?.energy_kcal) <= 150)))
      ) {
        break;
      }
    }

    return finishOcrState(state, {
      selectedImageId,
      ocrSelectedOnly,
      ocrAttempts,
      ocrSuccess,
      ocrBudgetExceeded,
      noText: () => extractFromImageAltsOnly(ranked),
    });
  } catch (e) {
    console.warn('[EcoHealth] OCR pipeline failed:', e.message || e);
    return extractFromImageAltsOnly(ranked);
  } finally {
    if (worker) {
      const { hits, misses } = worker.memoStats();
      if (hits + misses) {
        console.info(`[EcoHealth] OCR passes: ${hits} from memo, ${misses} run`);
      }
      try {
        await worker.terminate();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * @param {{ url: string, alt?: string }} img
 */
function urlsMatch(a, b) {
  if (!a || !b) return false;
  const na = a.replace(/\?.*$/, '').replace(/\.webp$/i, '.jpg');
  const nb = b.replace(/\?.*$/, '').replace(/\.webp$/i, '.jpg');
  return na === nb || na.includes(nb.slice(-40)) || nb.includes(na.slice(-40));
}

/**
 * @param {{ alt?: string, url?: string }} img
 */
function isLikelyNutritionImage(img) {
  const alt = (img.alt || '').toLowerCase();
  const url = (img.url || '').toLowerCase();
  return (
    NUTRITION_ALT_RE.test(alt) ||
    /nutrition\s*information|per\s*100|ingredient|barcode|back\s*of/i.test(alt) ||
    /nutrition|ingredient|label|back/.test(url)
  );
}

function scoreImage(img) {
  let s = 0;
  const alt = (img.alt || '').toLowerCase();
  const url = (img.url || '').toLowerCase();
  if (NUTRITION_ALT_RE.test(alt)) s += 10;
  if (/nutrition(?:al)?\s*information|per\s*100\s*g|per\s*100g|net\s*quantity|fssai/i.test(alt))
    s += 12;
  if (/masala|instant\s+noodles|back\s*of|barcode/i.test(alt)) s += 6;
  if (FLAVOUR_ALT_RE.test(alt)) s += 8;
  const flavourHits = [
    /cranberr/,
    /fruit\s*(?:&|and)\s*nut/,
    /intense|70\s*%?\s*dark/,
  ].filter((re) => re.test(alt)).length;
  if (flavourHits >= 2) s += 14;
  if (/nutrition|ingredient|label|back|barcode|pack/.test(url)) s += 3;
  if (/\.webp/i.test(url)) s -= 5;
  if (alt.length > 30) s += 2;
  if (/_SL1[0-9]{3}|_AC_SL/.test(url)) s += 2;
  return s;
}

/**
 * @param {Array<{ url: string, alt?: string }>} images
 */
function extractFromImageAltsOnly(images) {
  let text = '';
  for (const img of images) {
    if (img.alt) text += '\n' + img.alt;
  }
  if (!text.trim()) return null;
  const variantBlocks = collectAllNutritionBlocks(text);
  return {
    text,
    nutrition: parseBestNutritionBlock(text),
    barcode: extractBarcodeFromText(text),
    ingredientsText: extractIngredientsFromOcr(text),
    variants: variantBlocks.length >= 2 ? variantBlocks : undefined,
    sources: ['product_image_alt'],
  };
}

/**
 * @param {string} url
 * @returns {Promise<{ buffer: Buffer, contentType: string } | null>}
 */
export async function fetchImageBuffer(url) {
  try {
    // One timeout across all hops; redirects are followed by hand so each
    // Location is re-checked against the host allowlist.
    const signal = AbortSignal.timeout(8000);
    let target = url;
    let res;
    for (let hop = 0; ; hop++) {
      if (!isAllowedImageUrl(target)) {
        console.warn('[EcoHealth] image fetch blocked (host not allowed):', String(target).slice(0, 100));
        return null;
      }
      res = await fetch(target, {
        headers: {
          Referer: 'https://www.amazon.in/',
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
        redirect: 'manual',
        signal,
      });
      const location = res.headers.get('location');
      if (res.status < 300 || res.status >= 400 || !location) break;
      await res.body?.cancel();
      if (hop >= MAX_IMAGE_REDIRECTS) return null;
      target = new URL(location, target).href;
    }
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 500 || buf.length > 12_000_000) return null;
    return { buffer: buf, contentType };
  } catch (e) {
    console.warn('[EcoHealth] image fetch failed', url, e.message);
    return null;
  }
}

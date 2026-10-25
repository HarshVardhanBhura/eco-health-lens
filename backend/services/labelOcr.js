import {
  normalizeOcrText,
  parseBestNutritionBlock,
  nutritionFieldCount,
  hasFullNutritionTable,
  isConfidentLabelNutrition,
  assessNutritionCoherence,
} from '../scoring/nutritionParse.js';
import {
  extractLabelRegionBuffers,
  preprocessLabelBuffer,
  preprocessLabelBufferSoft,
  preprocessLabelBufferBoostedContrast,
  preprocessLabelBufferInverted,
  looksLightOnDark,
} from './labelPreprocess.js';

/** Stop extra OCR passes once a label parse is this strong. */
const STRONG_LABEL_SCORE = 80;

/** Thrown when an OCR pass would exceed the request's wall-clock budget. */
export class OcrTimeoutError extends Error {}

function overDeadline(deadline) {
  return deadline != null && Date.now() >= deadline;
}

/**
 * Run a single Tesseract recognition bounded by the remaining budget. If the
 * pass would run past the deadline it rejects with OcrTimeoutError; the caller
 * then stops OCR and the worker is terminated by the pipeline's finally block.
 * @param {import('tesseract.js').Worker} worker
 * @param {Buffer} buffer
 * @param {number | null} [deadline]
 */
export async function recognizeRaced(worker, buffer, deadline = null) {
  // Memoized passes (see ocrMemo.js) come back at once, without Tesseract.
  const memoized = worker.lookup?.(buffer);
  if (memoized) return memoized;
  const remaining = deadline != null ? deadline - Date.now() : null;
  if (remaining != null && remaining <= 0) throw new OcrTimeoutError('ocr-budget');
  // A lazily created engine starts on the first miss; do that before the timer
  // so its start-up time isn't charged to this pass.
  await worker.ready?.();
  if (remaining == null) return worker.recognize(buffer);
  let timer;
  try {
    return await Promise.race([
      worker.recognize(buffer),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new OcrTimeoutError('ocr-pass-timeout')), remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Rebuild reading order from Tesseract line boxes (tables read top-to-bottom).
 * @param {import('tesseract.js').Page} data
 */
export function textFromTesseractLines(data) {
  const lines = data?.lines || [];
  if (!lines.length) return data?.text || '';

  const sorted = [...lines]
    .filter((l) => (l.confidence ?? 0) >= 25 && (l.text || '').trim())
    .sort((a, b) => {
      const dy = (a.bbox?.y0 ?? 0) - (b.bbox?.y0 ?? 0);
      if (Math.abs(dy) > 12) return dy;
      return (a.bbox?.x0 ?? 0) - (b.bbox?.x0 ?? 0);
    });

  return sorted.map((l) => l.text.trim()).join('\n');
}

/**
 * Score OCR output by how well it parses as a nutrition table (not raw length).
 * @param {string} text
 */
export function scoreLabelOcrText(text) {
  const norm = normalizeOcrText(text || '');
  if (!norm.trim()) return { score: 0, nutrition: null, confident: false, norm: '' };

  const nutrition = parseBestNutritionBlock(norm);
  const fields = nutritionFieldCount(nutrition);
  let score = fields * 15;
  const coherence = assessNutritionCoherence(nutrition);
  if (!coherence.valid) score -= 100;
  else if (coherence.energyCheck === 'consistent') score += 30;
  if (hasFullNutritionTable(norm)) score += 50;
  if (/nutrition/i.test(norm) && /per\s*100/i.test(norm)) score += 20;
  if (norm.length > 80) score += Math.min(15, Math.floor(norm.length / 120));

  // Structured rows = macro name and a number on the SAME line. Sparse-text
  // page-seg modes (psm 11) often split table columns onto separate lines;
  // the number-run fallback parser then produces plausible-but-wrong values.
  // Reward real row structure so a correct partial read beats scrambled text.
  let structuredRows = 0;
  for (const line of norm.split(/\n/)) {
    if (
      /energy|protein|carboh|sugar|total\s*fat|saturat|sodium/i.test(line) &&
      /\d/.test(line)
    ) {
      structuredRows++;
    }
  }
  score += Math.min(6, structuredRows) * 10;

  // Reward values that are visibly anchored to their own nutrient row. A
  // parser can otherwise assemble a plausible macro set from free-floating
  // %RDA / serving-column numbers. Decimal-drop repairs (324 -> 32.4) count.
  const rowDefs = [
    ['energy_kcal', /energy|kcal/i],
    ['protein_g', /protein/i],
    ['carbs_g', /carboh|carb\b/i],
    ['sugar_g', /total\s*sugars?/i],
    ['fat_g', /total\s*fat/i],
    ['saturated_fat_g', /saturat/i],
    ['sodium_mg', /sodium/i],
  ];
  let rowEvidence = 0;
  for (const [key, rowRe] of rowDefs) {
    const target = Number(nutrition?.[key]);
    if (!Number.isFinite(target)) continue;
    const lines = norm.split(/\n/).filter((line) => rowRe.test(line));
    const supported = lines.some((line) => {
      const nums = (line.match(/\d+(?:\.\d+)?/g) || []).map(Number);
      return nums.some((raw) =>
        [raw, raw / 10, raw / 100].some(
          (v) => Math.abs(v - target) <= Math.max(key === 'energy_kcal' ? 5 : 0.25, target * 0.025)
        )
      );
    });
    if (supported) rowEvidence++;
  }
  score += rowEvidence * 12;
  if (fields >= 4 && rowEvidence < Math.min(3, fields - 1)) score -= 80;
  // Many parsed fields but almost no structured rows means the values were
  // guessed from a free-floating number run — actively untrustworthy. Kill it:
  // wrong-but-plausible macros are worse than an honest partial read.
  if (fields >= 4 && structuredRows < 3) score -= 150;

  // Pale marketing slides often OCR nutrient names without the Per 100g
  // digits — then number-soup invents carbs like 79g. Penalize when the carb
  // column itself was never read (fat can still be inferred from energy).
  if (
    /nutrition/i.test(norm) &&
    Number(nutrition?.energy_kcal) >= 500 &&
    !/carb[^\n]{0,48}\d/i.test(norm)
  ) {
    score -= 120;
  }
  // Reward snack tables that kept energy + protein + carbs even if total-fat
  // digits were faint (common on grey FSSAI marketing panels).
  if (
    Number(nutrition?.energy_kcal) >= 500 &&
    Number(nutrition?.energy_kcal) <= 600 &&
    Number(nutrition?.protein_g) >= 4 &&
    Number(nutrition?.protein_g) <= 15 &&
    Number(nutrition?.carbs_g) >= 45 &&
    Number(nutrition?.carbs_g) <= 70 &&
    /carb[^\n]{0,48}\d/i.test(norm)
  ) {
    score += 80;
  }

  // A cleanly-read energy row (plausible kcal value on the "Energy" line) is
  // the strongest signal that this pass kept digits intact — losing the energy
  // anchor is how "546" becomes "56" and the whole parse drifts.
  const energyRowOk = norm.split(/\n/).some((line) => {
    if (!/energy|kcal/i.test(line)) return false;
    const m = line.match(/\d{3,4}(?:\.\d)?/);
    if (!m) return false;
    const v = parseFloat(m[0]);
    return v >= 100 && v <= 900;
  });
  if (energyRowOk) score += 25;

  const confident = Boolean(nutrition && isConfidentLabelNutrition(nutrition, norm));
  if (confident) score += 40;

  // "2g" OCR'd as "29" with sat 0.3 leaves sat << fat wrongly, OR after
  // sanitize drops fat when sat > fat — penalize inconsistent macros.
  if (nutrition?.fat_g != null && nutrition?.saturated_fat_g != null) {
    const fat = Number(nutrition.fat_g);
    const sat = Number(nutrition.saturated_fat_g);
    if (sat > fat + 0.2) score -= 40;
    if (
      fat >= 18 &&
      sat < fat * 0.2 &&
      (nutrition.protein_g == null || Number(nutrition.protein_g) < 10) &&
      Number(nutrition.carbs_g) < 25
    ) {
      // High fat + low sat + low carbs without high protein: classic g→9 fat
      // misread of a protein-concentrate label.
      score -= 60;
    }
  }
  // Prefer parses that kept a concentrate-level protein when the OCR text has it.
  if (/protein[^\n]{0,30}7[0-9]/i.test(norm) && Number(nutrition?.protein_g) >= 40) {
    score += 35;
  }
  if (/protein[^\n]{0,30}7[0-9]/i.test(norm) && (nutrition?.protein_g == null || Number(nutrition.protein_g) < 20)) {
    score -= 50;
  }

  return { score, nutrition, confident, norm, structuredRows, rowEvidence };
}

/**
 * @param {import('tesseract.js').Worker} worker
 * @param {Buffer} buffer
 * @param {string} url
 */
async function recognizeOnce(worker, buffer, url, psm, deadline = null) {
  try {
    if (psm) await worker.setParameters({ tessedit_pageseg_mode: psm });
    const result = await recognizeRaced(worker, buffer, deadline);
    const data = result?.data;
    const fromLines = textFromTesseractLines(data);
    const flat = data?.text || '';
    const text = fromLines.trim().length >= flat.trim().length * 0.6 ? fromLines : flat;
    const alt = text === fromLines ? flat : '';
    return { text, alt, data };
  } catch (e) {
    if (e instanceof OcrTimeoutError) throw e;
    console.warn('[EcoHealth] OCR pass failed:', url.slice(0, 80), psm, e.message || e);
    return { text: '', data: null };
  } finally {
    await worker.setParameters({ tessedit_pageseg_mode: '6' }).catch(() => {});
  }
}

/**
 * Label-focused OCR: preprocess, multiple page-seg modes, pick best parse.
 * @param {import('tesseract.js').Worker} worker
 * @param {Buffer} buffer
 * @param {string} url
 */
/**
 * @param {import('tesseract.js').Worker} worker
 * @param {Buffer} working
 * @param {string} url
 */
function bestScore(candidates) {
  return candidates.reduce((m, c) => Math.max(m, c.score), 0);
}

/**
 * A candidate good enough to stop scanning further regions/preprocess passes:
 * strong score alone is not enough — a partial 2-field read of a busy pack
 * photo can out-score the (unread) table region. Require a full-ish table.
 * @param {Array<{ score: number, fields?: number, confident?: boolean }>} candidates
 */
function haveCompleteRead(candidates) {
  return candidates.some((c) => {
    if (!(c.score >= STRONG_LABEL_SCORE && (c.fields || 0) >= 5 && c.confident)) return false;
    // One plausible OCR pass is not enough to stop scanning. Require support
    // from a different preprocess/PSM pass unless this is an exceptionally
    // complete, row-anchored read.
    const support = candidateSupport(c, candidates);
    if (support < 1 && !((c.fields || 0) >= 7 && (c.rowEvidence || 0) >= 6)) return false;
    const n = c.nutrition || {};
    const text = c.text || '';
    // Sugar row visible but unread ("Of Which Sugar (g) Wi") — keep scanning;
    // soft/invert passes often recover the digit the first pass dropped.
    if (
      n.sugar_g == null &&
      /(?:of\s*which\s*sugars?|total\s*sugars?)/i.test(text)
    ) {
      return false;
    }
    // Nutrition Facts rows named but digitless (jar labels / pale slides).
    if (
      /carbohydrates?\s*\(?\s*g/i.test(text) &&
      (n.carbs_g == null || Number(n.carbs_g) < 5) &&
      !/carb[^\n]{0,48}\d/i.test(text)
    ) {
      return false;
    }
    if (
      /\bprotein\s*\(?\s*g/i.test(text) &&
      n.protein_g == null &&
      !/protein[^\n]{0,48}\d/i.test(text)
    ) {
      return false;
    }
    // High fat without high protein on a low-carb label is usually a g→9 /
    // column-bleed false complete read of a protein-concentrate table.
    if (
      Number(n.fat_g) >= 18 &&
      (n.protein_g == null || Number(n.protein_g) < 40) &&
      (n.carbs_g == null || Number(n.carbs_g) < 30)
    ) {
      return false;
    }
    // Fried-snack band: need real carb + fat columns, not protein-bleed carbs
    // (69 from "Protein 69g") with energy-inferred fat.
    if (Number(n.energy_kcal) >= 500 && Number(n.energy_kcal) <= 600) {
      const p = Number(n.protein_g);
      const carbs = Number(n.carbs_g);
      const fat = Number(n.fat_g);
      if (!(p >= 4 && p <= 15 && carbs >= 40 && carbs <= 70 && fat >= 22 && fat <= 40)) {
        return false;
      }
      // Carb column must be present; fat may be energy-inferred when faint.
      if (!/carb[^\n]{0,48}\d/i.test(text)) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Prefer snack/marketing reads that actually kept carb/fat digit columns over
 * sparse name-only tables whose parser invented macros from sugar/%RDA bleed.
 */
function snackTableQuality(c) {
  const n = c?.nutrition || {};
  const text = c?.text || '';
  const e = Number(n.energy_kcal);
  if (!(e >= 480 && e <= 600)) return 0;
  let q = 0;
  const carbs = Number(n.carbs_g);
  const fat = Number(n.fat_g);
  const protein = Number(n.protein_g);
  if (/carb[^\n]{0,48}\d/i.test(text) && carbs >= 40 && carbs <= 70) q += 4;
  if (/(?:total\s*)?fat[^\n]{0,48}\d/i.test(text) && fat >= 22 && fat <= 40) q += 3;
  if (protein >= 4 && protein <= 15) q += 1;
  if (n.sugar_g != null && Number(n.sugar_g) >= 0.5 && Number(n.sugar_g) <= 12) q += 1;
  // Invented carbs (copied from added sugar) with no carb digit column.
  if (Number.isFinite(carbs) && carbs < 8 && !/carb[^\n]{0,48}\d/i.test(text)) q -= 6;
  return q;
}

const CONSENSUS_KEYS = [
  'energy_kcal',
  'protein_g',
  'carbs_g',
  'fat_g',
  'sugar_g',
  'saturated_fat_g',
  'sodium_mg',
];

/**
 * Generic agreement between two OCR parses. It compares only overlapping
 * nutrients, with unit-aware tolerances; no product-specific target values.
 */
function nutritionCandidatesAgree(a, b) {
  const na = a?.nutrition || {};
  const nb = b?.nutrition || {};
  let overlap = 0;
  let agree = 0;
  let energyOverlap = false;
  let energyAgree = false;
  for (const key of CONSENSUS_KEYS) {
    const x = Number(na[key]);
    const y = Number(nb[key]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    overlap++;
    const tol =
      key === 'energy_kcal'
        ? Math.max(12, Math.max(x, y) * 0.035)
        : key === 'sodium_mg'
          ? Math.max(80, Math.max(x, y) * 0.12)
          : Math.max(1.2, Math.max(x, y) * 0.1);
    const ok = Math.abs(x - y) <= tol;
    if (ok) agree++;
    if (key === 'energy_kcal') {
      energyOverlap = true;
      energyAgree = ok;
    }
  }
  if (energyOverlap && !energyAgree) return false;
  return overlap >= 3 && agree / overlap >= 0.75;
}

function candidateSupport(candidate, candidates) {
  const passKey = candidate.passKey || '';
  const supportingPasses = new Set();
  for (const other of candidates) {
    if (other === candidate) continue;
    if (passKey && other.passKey === passKey) continue;
    if (nutritionCandidatesAgree(candidate, other)) {
      supportingPasses.add(other.passKey || `${other.psm}:${other.text?.slice(0, 20)}`);
    }
  }
  return supportingPasses.size;
}

/**
 * Pick the strongest OCR parse, preferring independently repeated nutrient
 * values over a single high-scoring but unsupported read.
 */
export function selectBestLabelCandidate(candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  // Keep row-anchored energy reads even when garbled macro digits trigger a
  // coherence penalty. Dropping them here lets a fuller but anchorless
  // number-run candidate invent a completely different table.
  const plausible = candidates.filter(
    (c) => c.score >= 40 || (c.hasEnergy && (c.rowEvidence || 0) >= 1)
  );
  const ranked = plausible.length ? [...plausible] : [...candidates];
  ranked.sort(
    (a, b) =>
      snackTableQuality(b) - snackTableQuality(a) ||
      Number(Boolean(b.hasEnergy && b.rowEvidence)) -
        Number(Boolean(a.hasEnergy && a.rowEvidence)) ||
      candidateSupport(b, ranked) - candidateSupport(a, ranked) ||
      (b.rowEvidence || 0) - (a.rowEvidence || 0) ||
      Number(b.hasEnergy || 0) - Number(a.hasEnergy || 0) ||
      Number(isConcentrateShape(b.nutrition)) - Number(isConcentrateShape(a.nutrition)) ||
      // Prefer a real sugar read when both otherwise look complete (Mad Angles).
      Number(b.nutrition?.sugar_g != null) - Number(a.nutrition?.sugar_g != null) ||
      (b.fields || 0) - (a.fields || 0) ||
      b.score - a.score
  );
  return ranked[0] || null;
}

function buildConsensusNutrition(best, candidates) {
  const output = { ...(best?.nutrition || {}) };
  for (const key of CONSENSUS_KEYS) {
    const entries = candidates
      .map((candidate) => ({
        value: Number(candidate.nutrition?.[key]),
        passKey: candidate.passKey || `${candidate.psm}:${candidate.text?.slice(0, 20)}`,
        score: candidate.score || 0,
      }))
      .filter((entry) => Number.isFinite(entry.value));
    let winner = null;
    for (const seed of entries) {
      const tolerance =
        key === 'energy_kcal'
          ? Math.max(12, seed.value * 0.035)
          : key === 'sodium_mg'
            ? Math.max(80, seed.value * 0.12)
            : Math.max(1.2, seed.value * 0.1);
      const members = entries.filter((entry) => Math.abs(entry.value - seed.value) <= tolerance);
      const passes = new Set(members.map((entry) => entry.passKey));
      const sortedValues = members.map((entry) => entry.value).sort((a, b) => a - b);
      const median = sortedValues[Math.floor(sortedValues.length / 2)];
      const representative = [...members].sort(
        (a, b) => Math.abs(a.value - median) - Math.abs(b.value - median) || b.score - a.score
      )[0]?.value;
      const candidate = {
        support: passes.size,
        // Keep a value actually read by OCR; averaging can invent 15.0 from
        // repeated 14.6 and a nearby noisy read.
        value: representative,
        score: members.reduce((sum, entry) => sum + entry.score, 0),
      };
      if (
        !winner ||
        candidate.support > winner.support ||
        (candidate.support === winner.support && candidate.score > winner.score)
      ) {
        winner = candidate;
      }
    }
    if (winner?.support >= 2) {
      output[key] = Math.round(winner.value * 10) / 10;
    }
  }
  return output;
}

/** Protein concentrates: high protein with low carbs/fat — not chip OCR "69g". */
function isConcentrateShape(nutrition) {
  if (!nutrition) return false;
  const p = Number(nutrition.protein_g);
  if (!(p >= 40)) return false;
  const c = nutrition.carbs_g == null ? 0 : Number(nutrition.carbs_g);
  const f = nutrition.fat_g == null ? 0 : Number(nutrition.fat_g);
  return c < 30 && f < 15;
}

async function collectLabelOcrCandidates(worker, working, url, modes = ['6', '4'], deadline = null) {
  /** @type {Array<{ text: string, score: number, psm: string }>} */
  const candidates = [];

  for (const psm of modes) {
    if (overDeadline(deadline)) break;
    const { text, alt } = await recognizeOnce(worker, working, url, psm, deadline);
    // The bbox-rebuilt text and Tesseract's own flat text can parse very
    // differently (row order vs column bleed) — score both, keep both.
    for (const variant of [text, alt]) {
      if (!variant?.trim()) continue;
      const scored = scoreLabelOcrText(variant);
      candidates.push({
        text: scored.norm || variant,
        score: scored.score,
        psm,
        fields: nutritionFieldCount(scored.nutrition),
        hasEnergy: scored.nutrition?.energy_kcal != null,
        confident: scored.confident,
        nutrition: scored.nutrition,
        structuredRows: scored.structuredRows,
        rowEvidence: scored.rowEvidence,
        passKey: `${url}|${psm}`,
      });
    }
  }

  if (!haveCompleteRead(candidates) && !overDeadline(deadline)) {
    try {
      await worker.setParameters({
        tessedit_pageseg_mode: '6',
        tessedit_char_whitelist:
          '0123456789.,%()+-/kcalgmgKCALGMGABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz &',
      });
      const { text } = await recognizeOnce(worker, working, url, '6', deadline);
      if (text?.trim()) {
        const scored = scoreLabelOcrText(text);
        candidates.push({
          text: scored.norm || text,
          score: scored.score + 5,
          psm: 'whitelist',
          fields: nutritionFieldCount(scored.nutrition),
          hasEnergy: scored.nutrition?.energy_kcal != null,
          confident: scored.confident,
          nutrition: scored.nutrition,
          structuredRows: scored.structuredRows,
          rowEvidence: scored.rowEvidence,
          passKey: `${url}|whitelist`,
        });
      }
    } finally {
      await worker.setParameters({ tessedit_char_whitelist: '', tessedit_pageseg_mode: '6' }).catch(
        () => {}
      );
    }
  }
  return candidates;
}

async function collectFromBuffer(worker, buffer, url, modes = ['6', '4'], deadline = null) {
  let candidates = await collectLabelOcrCandidates(worker, buffer, url, modes, deadline);
  if (!haveCompleteRead(candidates) && !overDeadline(deadline)) {
    const fallback = await collectLabelOcrCandidates(worker, buffer, url, ['11', '3'], deadline);
    candidates = [...candidates, ...fallback];
  }
  return candidates;
}

export async function recognizeLabelImage(worker, buffer, url, deadline = null, options = {}) {
  /** @type {Array<{ text: string, score: number, psm: string }>} */
  let candidates = [];

  let regions;
  if (url.includes('#label-crop') || url.includes('#back-crop')) {
    regions = [buffer];
  } else {
    try {
      regions = await extractLabelRegionBuffers(buffer, { url });
    } catch {
      regions = [buffer];
    }
  }
  // Prefer focused table crops before the full frame so budget isn't burned on
  // logos/lifestyle art. Left-first covers packs with a top-left FSSAI grid;
  // right-first covers the more common mid-right Maggi/Bingo layout.
  // Peel marketing/jar panels off first so backOfPack reordering (which assumes
  // focusedRight/tallMidRight are last) keeps working.
  let mktPanel = null;
  let jarPanel = null;
  if (regions.length >= 11) {
    jarPanel = regions.pop();
    mktPanel = regions.pop();
  }
  if (options.backOfPack && regions.length > 4) {
    // regions: [full, leftCol, topLeft, rightCol, bottom, br, midRightBand, tallMidRight, focusedRight]
    const leftCol = regions[1];
    const topLeft = regions[2];
    const focusedRight = regions[regions.length - 1];
    const tallMidRight = regions[regions.length - 2];
    regions = [
      topLeft,
      leftCol,
      focusedRight,
      tallMidRight,
      regions[3] || regions[0],
      regions[0],
      ...regions.slice(4, -2),
    ].filter(Boolean);
  } else if (regions.length > 3) {
    // nutrition_table / auto path: try top-left + left column before full frame.
    const full = regions[0];
    const leftCol = regions[1];
    const topLeft = regions[2];
    regions = [topLeft, leftCol, full, ...regions.slice(3)].filter(Boolean);
  } else if (options.backOfPack && regions.length > 1) {
    regions = [regions[1], regions[0], ...regions.slice(2)];
  }
  if (mktPanel) regions.push(mktPanel);
  if (jarPanel) regions.push(jarPanel);

  // A mid-pass budget timeout must NOT discard the candidates gathered so far.
  // Catch it and fall through to return the best parse we already have, so the
  // caller commits a partial read instead of treating the image as unreadable.
    try {
    // Brand infographic slides (white text on saturated red/magenta) must invert
    // FIRST — contrast/soft passes burn the budget and return unusable text.
    const lightOnDark = await looksLightOnDark(regions[0]).catch(() => false);
    if (lightOnDark && !overDeadline(deadline)) {
      const inverted = await preprocessLabelBufferInverted(regions[0]);
      candidates.push(
        ...(await collectFromBuffer(worker, inverted, `${url}#inv-early`, ['6', '4'], deadline))
      );
      if (regions[1] && !haveCompleteRead(candidates) && !overDeadline(deadline)) {
        const invRight = await preprocessLabelBufferInverted(regions[1]);
        candidates.push(
          ...(await collectFromBuffer(worker, invRight, `${url}#inv-right`, ['6', '4'], deadline))
        );
      }
    }

    // Marketing-slide / jar Nutrition Facts crops (last two extracts): try raw
    // PSM4 before contrast burns budget on the lifestyle full frame.
    if (!haveCompleteRead(candidates) && !overDeadline(deadline) && regions.length > 5) {
      const mkt = regions[regions.length - 2];
      const jar = regions[regions.length - 1];
      for (const [buf, tag] of [
        [mkt, 'mkt'],
        [jar, 'jar'],
      ]) {
        if (!buf || haveCompleteRead(candidates) || overDeadline(deadline)) break;
        candidates.push(
          ...(await collectFromBuffer(worker, buf, `${url}#${tag}-raw`, ['4', '6'], deadline))
        );
      }
    }

    // Pale grey-on-white marketing nutrition panels (Lay's etc.): try a contrast
    // boost on the full frame FIRST. Soft multi-region passes often burn the
    // budget and return a sparse name-only table that out-ranks later contrast.
    if (!haveCompleteRead(candidates) && !overDeadline(deadline)) {
      const boosted = await preprocessLabelBufferBoostedContrast(regions[0]);
      candidates.push(
        ...(await collectFromBuffer(worker, boosted, `${url}#contrast-early`, ['4', '6'], deadline))
      );
    }

    // Soft pass on the full frame early when the first reads look snack-shaped
    // but missing sugar / carbs — soft recovers white-on-red star digits
    // (Mad Angles) that hard thresholding mangles.
    if (!haveCompleteRead(candidates) && !overDeadline(deadline)) {
      const softFull = await preprocessLabelBufferSoft(regions[0]);
      candidates.push(
        ...(await collectFromBuffer(worker, softFull, `${url}#soft-early`, ['6', '4'], deadline))
      );
    }

    for (let i = 0; i < regions.length; i++) {
      if (overDeadline(deadline)) break;
      if (haveCompleteRead(candidates)) break;
      const regionUrl = `${url}#r${i}`;
      candidates.push(...(await collectFromBuffer(worker, regions[i], regionUrl, ['6', '4'], deadline)));
      if (haveCompleteRead(candidates)) break;
    }

    if (!haveCompleteRead(candidates) && !overDeadline(deadline)) {
      for (let i = 0; i < regions.length; i++) {
        if (overDeadline(deadline)) break;
        // Preprocess every label-OCR region (not just manual #label-crop ones):
        // grayscale + normalize + threshold + upscale is what makes a glossy,
        // coloured or curved back-of-pack table legible to Tesseract. Escalated
        // auto-path images now get this treatment too.
        const soft = await preprocessLabelBufferSoft(regions[i]);
        const prepped =
          bestScore(candidates) < 45 ? await preprocessLabelBuffer(soft) : soft;
        const regionUrl = `${url}#prep${i}`;
        candidates.push(...(await collectFromBuffer(worker, prepped, regionUrl, ['6', '4'], deadline)));
        if (haveCompleteRead(candidates)) break;
      }
    }

    // Second contrast pass on the right-half region if the early full-frame
    // boost still missed carb/fat digit columns.
    if (!haveCompleteRead(candidates) && !overDeadline(deadline) && regions[1]) {
      const boosted = await preprocessLabelBufferBoostedContrast(regions[1]);
      candidates.push(
        ...(await collectFromBuffer(worker, boosted, `${url}#contrast-right`, ['4', '6'], deadline))
      );
    }

    // Brand infographic slides (white/yellow table text on a saturated dark
    // background) defeat the normal passes — Tesseract needs dark-on-light.
    if (
      !haveCompleteRead(candidates) &&
      !overDeadline(deadline) &&
      (await looksLightOnDark(regions[0]))
    ) {
      const inverted = await preprocessLabelBufferInverted(regions[0]);
      candidates.push(
        ...(await collectFromBuffer(worker, inverted, `${url}#inv`, ['6', '4'], deadline))
      );
    }
  } catch (e) {
    if (!(e instanceof OcrTimeoutError)) {
      console.warn('[EcoHealth] label OCR error:', url.slice(0, 80), e.message || e);
    }
  }

  if (!candidates.length) return options.returnDetails ? { text: '', compositionText: '' } : '';

  // Among plausible candidates (structure-penalised junk falls below the
  // floor), prefer the fullest table; score settles ties. If nothing clears
  // the floor, fall back to raw score so a partial read still surfaces.
  const best = selectBestLabelCandidate(candidates);
  console.info(
    '[EcoHealth] label OCR best:',
    url.slice(-40),
    `psm=${best.psm}`,
    `score=${best.score}`,
    `fields=${best.fields || 0}`,
    `energy=${best.nutrition?.energy_kcal ?? 'none'}`,
    `rowEvidence=${best.rowEvidence || 0}`
  );
  if (!options.returnDetails) return best.text;
  const consensusNutrition = buildConsensusNutrition(best, candidates);

  // Nutrition OCR deliberately chooses one coherent table read. Preserve a
  // separate composition read from the same pack image so ingredients,
  // allergens and symbol/footnote disclosures are not discarded with the
  // losing table candidates. This text is not fed back into nutrition parsing.
  const compositionPattern =
    /ingredients?|composition|allergen|contains|vegetable\s+oil|seasoning|additives?|preservatives?|specific\s+type\s+of\s+oil/i;
  const compositionCandidates = candidates
    .filter((c) => compositionPattern.test(c.text || ''))
    .sort((a, b) => {
      const hits = (c) =>
        (c.text || '').match(
          /ingredients?|composition|allergen|contains|vegetable\s+oil|seasoning|additives?|preservatives?|specific\s+type\s+of\s+oil/gi
        )?.length || 0;
      return hits(b) - hits(a) || (b.text?.length || 0) - (a.text?.length || 0);
    });
  const compositionText = compositionCandidates
    .slice(0, 2)
    .map((c) => c.text)
    .filter((text, i, all) => text && all.indexOf(text) === i)
    .join('\n');
  return { text: best.text, compositionText, consensusNutrition };
}

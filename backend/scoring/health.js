import {
  isConfidentLabelNutrition,
  nutritionFieldCount,
  sanitizeNutritionPer100g,
} from './nutritionParse.js';
import { buildPortionGuidance } from './produce.js';
import { sanitizeIngredientsText, splitIngredients } from './ingredients.js';
import {
  computeNutriScore,
  estimateFruitVegLegumePercent,
  hasNonNutritiveSweeteners,
  nutriScoreCategory,
  nutriScoreComponents,
  nutritionScoreFromNutriScore,
} from './nutriScore.js';

const DAILY_REF = {
  protein_g: 50,
  carbs_g: 275,
  fat_g: 70,
  fiber_g: 25,
  sugar_g: 50,
  salt_g: 6,
  saturated_fat_g: 20,
};

const NUTRISCORE_MAP = { a: 100, b: 82, c: 62, d: 42, e: 22 };

/**
 * Maps a 0-100 health total to a letter grade. Single source of truth — reused
 * by variant cards so every grade in the UI is computed the same way.
 * @param {number} total
 */
export function gradeFromTotal(total) {
  return total >= 85 ? 'A' : total >= 70 ? 'B' : total >= 55 ? 'C' : total >= 40 ? 'D' : 'E';
}

/** Weights of the health total. The nutrition part is our own Nutri-Score. */
const WEIGHTS = { macros: 0.6, processing: 0.25, additives: 0.15 };

/** The nutrients the score reads and the panel shows, in display order. */
const NUTRIENT_ROWS = [
  { name: 'Energy', key: 'energy_kcal', ref: 2000, dir: 'lower_better', unit: 'kcal' },
  { name: 'Protein', key: 'protein_g', ref: DAILY_REF.protein_g, dir: 'higher_better', unit: 'g' },
  { name: 'Carbs', key: 'carbs_g', ref: DAILY_REF.carbs_g, dir: 'lower_better', unit: 'g' },
  { name: 'Fat', key: 'fat_g', ref: DAILY_REF.fat_g, dir: 'lower_better', unit: 'g' },
  { name: 'Saturated fat', key: 'saturated_fat_g', ref: DAILY_REF.saturated_fat_g, dir: 'lower_better', unit: 'g' },
  { name: 'Fiber', key: 'fiber_g', ref: DAILY_REF.fiber_g, dir: 'higher_better', unit: 'g' },
  { name: 'Sugar', key: 'sugar_g', ref: DAILY_REF.sugar_g, dir: 'lower_better', unit: 'g' },
  { name: 'Salt', key: 'salt_g', ref: DAILY_REF.salt_g, dir: 'lower_better', unit: 'g' },
];

/**
 * A nutrient bar's colour sits on the same Nutri-Score ladder the score uses:
 * good up to the first number of points, warn up to the second, bad above.
 * That is ≤6.8 g / ≤24 g sugar, ≤2 g / ≤5 g saturated fat, ≤0.6 g / ≤1.6 g
 * salt and ≤320 / ≤560 kcal per 100 g (drinks: ≤2 g / ≤6 g sugar per 100 ml).
 */
const STATUS_POINTS = {
  energy: [3, 6],
  sugars: [1, 6],
  saturatedFat: [1, 4],
  salt: [2, 7],
  energyFromSaturates: [1, 4],
  saturatedFatRatio: [1, 4],
};
const STATUS_POINTS_BEVERAGE = { ...STATUS_POINTS, sugars: [1, 4] };
/** Nutri-Score components behind each row. Carbs and total fat have none. */
const ROW_COMPONENTS = {
  energy_kcal: ['energy'],
  saturated_fat_g: ['saturatedFat', 'energyFromSaturates', 'saturatedFatRatio'],
  sugar_g: ['sugars'],
  salt_g: ['salt'],
  protein_g: ['protein'],
  fiber_g: ['fibre'],
};

/**
 * @param {string} key
 * @param {ReturnType<typeof nutriScoreComponents>} components
 * @param {typeof STATUS_POINTS} cuts
 * @param {boolean} proteinCounted
 */
function nutrientStatus(key, components, cuts, proteinCounted) {
  const names = (ROW_COMPONENTS[key] || []).filter((name) => components[name]);
  if (!names.length) return 'neutral';
  if (key === 'protein_g') return proteinCounted && components.protein.points >= 3 ? 'good' : 'neutral';
  if (key === 'fiber_g') return components.fibre.points >= 2 ? 'good' : 'neutral';
  const worst = Math.max(
    ...names.map((name) => {
      const [good, warn] = cuts[name];
      const { points } = components[name];
      return points <= good ? 0 : points <= warn ? 1 : 2;
    })
  );
  return /** @type {const} */ (['good', 'warn', 'bad'])[worst];
}

/** @param {number} x @param {Array<[number, number]>} anchors */
function interpolate(x, anchors) {
  if (x <= anchors[0][0]) return anchors[0][1];
  for (let i = 1; i < anchors.length; i++) {
    const [x1, y1] = anchors[i];
    if (x <= x1) {
      const [x0, y0] = anchors[i - 1];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return anchors[anchors.length - 1][1];
}

/**
 * Per-100 g values as the score reads them: held only to physical limits (the
 * label parsers already ruled out OCR slips), with salt from sodium when the
 * label prints only sodium, as Indian labels do.
 * @param {Record<string, unknown> | null | undefined} nutrition
 * @param {boolean} beverage
 */
function nutritionForScore(nutrition, beverage) {
  const safe = sanitizeNutritionPer100g(nutrition, { beverage, physical: true });
  if (!safe) return null;
  if (safe.salt_g == null) {
    const sodiumMg =
      safe.sodium_mg != null ? Number(safe.sodium_mg) : safe.sodium_g != null ? Number(safe.sodium_g) * 1000 : null;
    if (sodiumMg != null && Number.isFinite(sodiumMg)) {
      safe.salt_g = Math.round(sodiumMg * 2.5) / 1000;
      safe._saltFromSodiumMg = sodiumMg;
    }
  }
  // Salt cannot outweigh the rest of 100 g: a unit slip (40 g "salt" in peanut butter).
  const solids = Number(safe.protein_g || 0) + Number(safe.carbs_g || 0) + Number(safe.fat_g || 0);
  if (safe.salt_g != null && Number(safe.salt_g) > 5 && solids + Number(safe.salt_g) > 105) {
    delete safe.salt_g;
    delete safe._saltFromSodiumMg;
  }
  return safe;
}

/**
 * Nutrition score when a value Nutri-Score needs is missing and Open Food Facts
 * has no grade either: the mean of per-nutrient curves that point the same way
 * (less energy, fat, sugar and salt; more protein and fibre). Carbs are not
 * scored on their own — their sugar already is.
 * @param {Record<string, unknown>} safe
 * @param {boolean} beverage
 */
function nutrientCurveScore(safe, beverage) {
  const parts = [];
  for (const row of NUTRIENT_ROWS) {
    const value = safe[row.key];
    if (value == null || row.key === 'carbs_g') continue;
    const pct = (Number(value) / row.ref) * 100;
    let part =
      row.dir === 'higher_better'
        ? interpolate(pct, [[0, 50], [15, 100]])
        : interpolate(pct, [[10, 100], [25, 55], [40, 30], [80, 20]]);
    if (beverage && row.key === 'sugar_g') part = interpolate(Number(value), [[2.5, 90], [5, 40], [10, 20]]);
    // Near-zero energy is normal for drinks — it must not dilute their sugar.
    if (beverage && row.key === 'energy_kcal') part = Math.min(part, 70);
    parts.push(part);
  }
  return parts.length ? Math.round(parts.reduce((a, b) => a + b, 0) / parts.length) : 50;
}

/**
 * Soft drinks / juices / sodas — sugar must be judged per 100 ml, not like a snack.
 * @param {object} merged
 */
export function isBeverageProduct(merged) {
  if (!merged) return false;
  if (String(merged.categoryHealthId || '').startsWith('soft_drinks')) return true;
  if (String(merged.nutrition?.per || '').toLowerCase().includes('ml')) return true;
  const category = (merged.category || '').toLowerCase();
  const title = (merged.title || '').toLowerCase();
  // Whole words: Amazon's "Chocolates" crumb contains "cola".
  if (/\b(?:soft drinks?|beverages?|sodas?|colas?|energy drinks?|juices?)\b/.test(category)) return true;
  if (/\b(cola|soda|soft drink|energy drink|lemon drink|fruit juice)\b/.test(title)) return true;
  return false;
}

/**
 * The nutrition part of the health score: our own Nutri-Score from the
 * product's per-100 g values, whatever their source, so a pack scores the same
 * from its label, Open Food Facts or a reference table. When a value Nutri-Score
 * needs is missing, Open Food Facts' grade stands in, then per-nutrient curves.
 * @param {Record<string, number | string>} nutrition
 * @param {{
 *   beverage?: boolean,
 *   kind?: ReturnType<typeof nutriScoreCategory>,
 *   sweeteners?: boolean,
 *   fruitVegLegumePercent?: number | null,
 *   offGrade?: string,
 * }} [opts]
 */
export function scoreMacros(nutrition, opts = {}) {
  const beverage = Boolean(opts.beverage);
  const safe = nutritionForScore(nutrition, beverage);
  if (!safe || nutritionFieldCount(safe) === 0) {
    return { score: 50, items: [], present: false };
  }

  const kind = opts.kind || { table: beverage ? 'beverage' : 'general' };
  const nsOpts = {
    ...kind,
    sweeteners: opts.sweeteners,
    fruitVegLegumePercent: opts.fruitVegLegumePercent,
  };
  const nutriScore = computeNutriScore(safe, nsOpts);
  const components = nutriScore?.components || nutriScoreComponents(safe, nsOpts);
  const cuts = kind.table === 'beverage' ? STATUS_POINTS_BEVERAGE : STATUS_POINTS;
  const proteinCounted = nutriScore ? nutriScore.proteinCounted : true;

  /** @type {Array<object>} */
  const items = [];
  for (const row of NUTRIENT_ROWS) {
    const value = safe[row.key];
    if (value == null) continue;
    const status = nutrientStatus(row.key, components, cuts, proteinCounted);
    const unitLabel = beverage && row.unit === 'g' ? 'g/100ml' : row.unit || 'g';
    const fromSodium = row.key === 'salt_g' && safe._saltFromSodiumMg != null;
    // A label that prints sodium is shown in sodium, as printed (scored as salt).
    items.push(
      fromSodium
        ? {
            name: 'Sodium',
            key: 'sodium_mg',
            dir: row.dir,
            value: Number(safe._saltFromSodiumMg),
            unit: beverage ? 'mg/100ml' : 'mg',
            refPercent: Math.round((Number(safe._saltFromSodiumMg) / ((DAILY_REF.salt_g * 1000) / 2.5)) * 100),
            status,
          }
        : {
            name: row.name,
            key: row.key,
            dir: row.dir,
            value: Number(value),
            unit: beverage && row.key === 'energy_kcal' ? 'kcal/100ml' : unitLabel,
            value_g: row.unit === 'g' ? Number(value) : undefined,
            refPercent: Math.round((Number(value) / row.ref) * 100),
            status,
          }
    );
  }

  const offGrade = String(opts.offGrade || '').toLowerCase().trim();
  if (nutriScore) {
    return { score: nutritionScoreFromNutriScore(nutriScore), items, present: true, nutriScore, basis: 'nutri-score' };
  }
  if (NUTRISCORE_MAP[offGrade] != null) {
    return { score: NUTRISCORE_MAP[offGrade], items, present: true, basis: 'open_food_facts' };
  }
  // No salt or saturated fat value: the grade it would have at best, which is
  // still far closer than averaging the nutrients that are there.
  const partial = computeNutriScore(safe, { ...nsOpts, allowMissing: true });
  if (partial) {
    return { score: nutritionScoreFromNutriScore(partial), items, present: true, nutriScore: partial, basis: 'nutri-score' };
  }
  return { score: nutrientCurveScore(safe, beverage), items, present: true, basis: 'nutrients' };
}

/**
 * NOVA's markers of an ultra-processed food (group 4), as Open Food Facts
 * applies them: additives that only change taste or texture, and industrial
 * ingredients. Not anticaking agents, acidity regulators or raising agents —
 * iodised salt and baking soda carry those too.
 */
const NOVA4_MARKERS =
  /\b(?:flavou?r enhancers?|flavou?rs?|flavou?ring|colou?rs?|emulsif(?:iers?|ying)|stabili[sz](?:ers?|ing)|thickeners?|gelling agents?|glazing agents?|foaming agents?|bulking agents?|sweeteners?|maltodextrin|dextrose|invert sugar|glucose syrup|liquid glucose|corn syrup|high fructose|hydroly[sz]ed|protein isolate|hydrogenated|interesterified|modified (?:\w+ )?starch)\b/;

/** Added salt, sugar, fat or additives make a processed food (NOVA 3). */
const NOVA3_MARKERS =
  /\b(?:sugar|salt|oils?|ghee|butter|jaggery|honey|vinegar|preservatives?|class ii|(?:ins|e)\s?\d{3})\b/;

/**
 * @param {object} merged
 */
export function scoreProcessing(merged) {
  const nova = merged.nova_group;
  if (nova != null) {
    const map = { 1: 100, 2: 82, 3: 55, 4: 25 };
    return { score: map[nova] ?? 50, nova, present: true };
  }

  const text = (merged.ingredientsText || '').toLowerCase();
  if (!text) return { score: 50, present: false };
  // No NOVA group from Open Food Facts: the same pack must not score as less
  // processed just because its entry lacks one, so guess the group from the
  // list the way NOVA defines it (within ~5 points of Open Food Facts' own
  // NOVA on the Indian products it covers).
  if (NOVA4_MARKERS.test(text)) return { score: 25, nova: 4, present: true };
  const parts = splitIngredients(sanitizeIngredientsText(text)).length;
  if (!parts) return { score: 50, present: false };
  if (parts === 1) return { score: 95, novaGuess: 1, present: true };
  if (NOVA3_MARKERS.test(text)) return { score: 55, novaGuess: 3, present: true };
  return { score: 82, novaGuess: 1, present: true };
}

/**
 * @param {string} grade
 */
export function scoreNutriscore(grade) {
  // Only real A–E grades count. OFF uses "unknown" / "not-applicable" as
  // placeholders — treating those as present (score 50, grade "U") skewed
  // sparse barcode stubs into lookalike final ratings.
  if (!grade || typeof grade !== 'string') return { score: 50, present: false };
  const g = grade.toLowerCase().trim();
  if (!/^[a-e]$/.test(g)) return { score: 50, present: false };
  return { score: NUTRISCORE_MAP[g] ?? 50, grade: g.toUpperCase(), present: true };
}

/**
 * @param {object} merged
 * @param {{ score: number, flags: object[] }} additiveResult
 * @param {ReturnType<typeof buildHealthScore>['components']} components
 * @returns {Array<{ text: string, type: 'positive' | 'negative' | 'neutral' }>}
 */
export function buildHealthRationale(merged, additiveResult, components) {
  /** @type {Array<{ text: string, type: 'positive' | 'negative' | 'neutral' }>} */
  const rationale = [];

  if (merged.labelOverOff) {
    rationale.push({
      type: 'positive',
      text: 'Nutrition read from this pack’s label; Open Food Facts filled in what the label doesn’t print.',
    });
  } else if (merged.offEnriched) {
    const byName = merged.offMatchedBy === 'name';
    if (merged.offNutritionSparse) {
      rationale.push({
        type: 'neutral',
        text: `Open Food Facts matched this ${byName ? 'product by name' : 'barcode'}, but the database record is incomplete — a comparable health rating needs a fuller nutrition table.`,
      });
    } else {
      rationale.push({
        type: 'positive',
        text: byName
          ? 'Nutrition data from Open Food Facts (matched by brand and product name, not barcode).'
          : 'Nutrition data from Open Food Facts (matched by product barcode).',
      });
    }
  } else if (merged.isWholeFoodReference) {
    rationale.push({
      type: 'neutral',
      text: `Nutrition is typical for ${merged.wholeFoodName || 'this whole food'} (reference values) — not from this pack’s nutrition label.`,
    });
  } else if (merged.categoryHealthEstimate) {
    rationale.push({
      type: 'neutral',
      text:
        merged.categoryHealthReason ||
        `Nutrition is a typical estimate for ${
          merged.categoryHealthName || 'this product type'
        } — not from this pack’s nutrition label.`,
    });
  } else if (merged.nutritionInferred) {
    rationale.push({
      type: 'neutral',
      text: 'Nutrition estimated from ingredients — not from an official pack label.',
    });
  } else if (
    merged.nutrition?._fromImage ||
    isConfidentLabelNutrition(merged.nutrition, '')
  ) {
    rationale.push({
      type: 'neutral',
      text: 'Score uses nutrition read from product packaging images.',
    });
  } else if (merged.packLabelRead) {
    rationale.push({
      type: 'neutral',
      text: 'Pack label detected in product images — ingredients from label; nutrition table partially used.',
    });
  }

  if (Array.isArray(merged.saturatedFatRangeG) && merged.saturatedFatRangeG.length === 2) {
    const [min, max] = merged.saturatedFatRangeG;
    rationale.push({
      type: 'neutral',
      text: `Saturated fat is batch-dependent (${min}–${max}g per 100g); score uses the conservative ${max}g value.`,
    });
  }
  if (merged.palmOilBatchDependent) {
    rationale.push({
      type: 'negative',
      text: 'Palmolein may be used depending on the batch/oil symbol printed on the pack.',
    });
  }

  const nutriScore = components.nutriscore;
  if (nutriScore?.grade) {
    const g = nutriScore.grade;
    const missing = (nutriScore.partial || [])
      .map((key) => ({ salt_g: 'salt', saturated_fat_g: 'saturated fat', fat_g: 'fat' })[key] || key)
      .join(' or ');
    rationale.push({
      type: g === 'A' || g === 'B' ? 'positive' : g === 'C' ? 'neutral' : 'negative',
      text:
        nutriScore.source === 'open_food_facts'
          ? `Nutri-Score ${g} from Open Food Facts`
          : missing
            ? `Nutri-Score ${g} at best — no ${missing} value to count`
            : `Nutri-Score ${g}, computed from these nutrition values`,
    });
  }

  const macroItems = components.macros?.items || [];
  // Protein/fiber are higher-is-better: a high % of daily ref per 100g is density,
  // not a junk-food concern — never list them as red "Elevated …" bullets.
  const concerns = macroItems
    .filter(
      (i) =>
        i.dir !== 'higher_better' &&
        (i.status === 'bad' || i.status === 'warn')
    )
    .sort((a, b) => (b.refPercent || 0) - (a.refPercent || 0));

  for (const item of concerns.slice(0, 2)) {
    const basis = /100ml/i.test(item.unit || '') ? '' : ' per 100g';
    const val =
      item.value != null ? ` (${item.value}${item.unit || 'g'}${basis})` : '';
    const label = item.name.replace(/\s*\(est\.\)/i, '').toLowerCase();
    if (item.status === 'bad') {
      rationale.push({
        type: 'negative',
        text: `High ${label}${val} — main factor lowering the score`,
      });
    } else {
      rationale.push({
        type: 'negative',
        text: `Elevated ${label}${val}`,
      });
    }
  }

  // Protein and fibre the Nutri-Score credits.
  const goodSources = macroItems
    .filter((i) => i.dir === 'higher_better' && i.status === 'good')
    .sort((a, b) => (b.refPercent || 0) - (a.refPercent || 0));
  for (const item of goodSources.slice(0, 1)) {
    const basis = /100ml/i.test(item.unit || '') ? '' : ' per 100g';
    const val =
      item.value != null ? ` (${item.value}${item.unit || 'g'}${basis})` : '';
    const label = item.name.replace(/\s*\(est\.\)/i, '').toLowerCase();
    rationale.push({
      type: 'positive',
      text: `Good source of ${label}${val}`,
    });
  }

  const positives = macroItems
    .filter((i) => i.dir !== 'higher_better' && i.status === 'good')
    .slice(0, 1);
  for (const item of positives) {
    const label = item.name.replace(/\s*\(est\.\)/i, '').toLowerCase();
    rationale.push({ type: 'positive', text: `Favourable ${label} level for a daily diet` });
  }

  // "info" flags (palm oil) are shown on the ingredient, not as additives.
  const flags = (components.additives?.flags || []).filter((f) => f.severity !== 'info');
  if (flags.length) {
    const names = [...new Set(flags.slice(0, 3).map((f) => f.name))].join(', ');
    rationale.push({
      type: 'negative',
      text: `Additives flagged: ${names}`,
    });
  } else if ((components.additives?.score ?? 50) >= 75 && (merged.ingredientsText || '').length > 20) {
    rationale.push({
      type: 'positive',
      text: 'No concerning additives detected in the ingredient list',
    });
  }

  if (components.processing?.nova != null) {
    const novaLabels = {
      1: 'minimally processed',
      2: 'processed culinary ingredient',
      3: 'processed food',
      4: 'ultra-processed',
    };
    const label = novaLabels[components.processing.nova] || 'processed';
    rationale.push({
      type: components.processing.score < 55 ? 'negative' : 'neutral',
      text: `Processing: NOVA ${components.processing.nova} (${label})`,
    });
  } else if (components.processing?.novaGuess === 3) {
    rationale.push({
      type: 'neutral',
      text: 'Ingredient list suggests a processed food (added salt, sugar, fat or additives)',
    });
  } else if (components.processing?.novaGuess === 1) {
    rationale.push({
      type: 'positive',
      text: 'Ingredient list suggests a minimally processed food',
    });
  } else if ((components.processing?.score ?? 50) < 50) {
    rationale.push({
      type: 'negative',
      text: 'Ingredient list suggests a highly processed product',
    });
  }

  if (!rationale.some((r) => r.type !== 'neutral')) {
    rationale.push({
      type: 'neutral',
      text: 'Limited nutrition detail — score relies mainly on ingredients and processing signals',
    });
  }

  return rationale.slice(0, 5);
}

/**
 * One-line summary for variant comparison cards.
 * @param {{ rationale?: Array<{ text: string, type: string }>, grade?: string }} health
 */
export function buildVariantSummaryLine(health) {
  // The nutrient behind a flavour's grade says more on its card than the grade.
  const neg =
    health.rationale?.find((r) => r.type === 'negative' && !/^Nutri-Score /.test(r.text)) ||
    health.rationale?.find((r) => r.type === 'negative');
  if (neg) {
    return neg.text.replace(/ — main factor lowering the score$/i, '').slice(0, 120);
  }
  const pos = health.rationale?.find((r) => r.type === 'positive');
  if (pos) return pos.text.slice(0, 120);
  return health.grade ? `Grade ${health.grade}` : 'See breakdown for details';
}

/**
 * @param {object} merged
 * @param {{ score: number, flags: object[], ingredients: object[] }} additiveResult
 */
export function buildHealthScore(merged, additiveResult) {
  const beverage = isBeverageProduct(merged);
  const macros = scoreMacros(merged.nutrition, {
    beverage,
    kind: nutriScoreCategory(merged, { beverage }),
    sweeteners: hasNonNutritiveSweeteners(merged.ingredientsText),
    fruitVegLegumePercent: merged.isFreshProduce
      ? 100
      : estimateFruitVegLegumePercent(merged.ingredientsText),
    offGrade: merged.nutriscore_grade,
  });
  if (merged.nutritionInferred && macros.items?.length) {
    for (const item of macros.items) {
      item.name = `${item.name} (est.)`;
    }
  }
  const processing = scoreProcessing(merged);
  // The grade behind the nutrition part, for display: ours, or Open Food Facts'
  // when a value ours needs is missing. Not weighted on its own — that would
  // count the same nutrients twice.
  const ns = macros.nutriScore;
  const offNs = scoreNutriscore(merged.nutriscore_grade);
  const nutriscore = ns
    ? {
        grade: ns.grade.toUpperCase(),
        points: ns.points,
        table: ns.table,
        source: 'computed',
        ...(ns.partial ? { partial: ns.partial } : {}),
        present: true,
      }
    : macros.basis === 'open_food_facts' && offNs.present
      ? { grade: offNs.grade, source: 'open_food_facts', present: true }
      : { present: false };
  // Additives are only a real signal when we actually have an ingredient list to
  // evaluate; with no list, "no additives found" is absence of data, not a clean bill.
  const additivesPresent = !!(merged.ingredientsText && merged.ingredientsText.trim());
  const additives = {
    score: additiveResult.score,
    flags: additiveResult.flags,
    present: additivesPresent,
  };

  const components = { macros, processing, additives, nutriscore };

  // Blend only the components that have real underlying data, renormalizing the
  // weights over those present. A missing signal (e.g. no ingredient list) is
  // dropped instead of dragging the score toward a phantom 50.
  let weighted = 0;
  let weightSum = 0;
  for (const key of Object.keys(WEIGHTS)) {
    if (!components[key]?.present) continue;
    weighted += components[key].score * WEIGHTS[key];
    weightSum += WEIGHTS[key];
  }
  let total = weightSum > 0 ? Math.round(weighted / weightSum) : 50;

  // Fresh whole produce is minimally processed and additive-free, so its quality
  // is high regardless of natural sugar/fat. Guarantee at least a B and move
  // "how much to eat" into a separate portion note rather than the quality score.
  if (merged.isFreshProduce) total = Math.max(total, 72);

  // Sugary soft drinks: NOVA 4 + free sugar density should not land as a mid-C
  // just because fat/kcal look "good" per 100 ml.
  if (beverage && Number(merged.nutrition?.sugar_g) >= 8) {
    total = Math.min(total, 45);
  }

  const grade = gradeFromTotal(total);

  const rationale = buildHealthRationale(merged, additiveResult, components);

  if (beverage && Number(merged.nutrition?.sugar_g) >= 5) {
    const sugar = Number(merged.nutrition.sugar_g);
    const perServe = Math.round(sugar * 2.5 * 10) / 10; // ~250 ml serve
    rationale.unshift({
      type: 'negative',
      text: `Sugary drink — about ${sugar}g sugar per 100 ml (~${perServe}g in a 250 ml serving).`,
    });
  }

  /** @type {{ total: number, grade: string, rationale: object[], components: object, portionGuidance?: object, isFreshProduce?: boolean }} */
  const result = {
    total: Math.max(0, Math.min(100, total)),
    grade,
    rationale: rationale.slice(0, 6),
    components,
  };

  if (merged.isFreshProduce) {
    result.isFreshProduce = true;
    result.portionGuidance = buildPortionGuidance(
      merged.nutrition,
      merged.servingG,
      merged.produceName,
      merged.produceType
    );
    rationale.unshift({
      type: 'positive',
      text: 'Fresh whole produce — minimally processed, no additives.',
    });
    if (result.portionGuidance?.text) {
      rationale.push({ type: 'neutral', text: result.portionGuidance.text });
    }
    result.rationale = rationale.slice(0, 6);
  }

  return result;
}

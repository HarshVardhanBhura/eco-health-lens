import { isConfidentLabelNutrition, sanitizeNutritionPer100g } from './nutritionParse.js';
import { buildPortionGuidance } from './produce.js';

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

/**
 * @param {number} value
 * @param {number} ref
 * @param {'higher_better' | 'lower_better'} direction
 */
function refPercent(value, ref, direction) {
  if (value == null || ref <= 0) return 0;
  const pct = Math.round((value / ref) * 100);
  if (direction === 'higher_better') return pct;
  return pct;
}

/**
 * @param {number} pct
 * @param {'higher_better' | 'lower_better'} direction
 */
function macroStatus(pct, direction) {
  if (direction === 'higher_better') {
    if (!pct) return 'neutral';
    if (pct >= 15 && pct <= 40) return 'good';
    if (pct > 50) return 'warn';
    return 'neutral';
  }
  // Lower-is-better (energy, carbs, fat, sugar, salt): a near-zero amount is the
  // best case, so it must score 'good' — never short-circuit zero to 'neutral'.
  if (pct <= 10) return 'good';
  if (pct <= 25) return 'warn';
  return 'bad';
}

/**
 * @param {Record<string, number | string>} nutrition
 */
export function scoreMacros(nutrition) {
  const safe = sanitizeNutritionPer100g(nutrition);
  if (!safe || Object.keys(safe).length <= 1) {
    return { score: 50, items: [], present: false };
  }
  nutrition = safe;

  const defs = [
    { name: 'Energy', key: 'energy_kcal', ref: 2000, dir: 'lower_better', unit: 'kcal' },
    { name: 'Protein', key: 'protein_g', ref: DAILY_REF.protein_g, dir: 'higher_better', unit: 'g' },
    { name: 'Carbs', key: 'carbs_g', ref: DAILY_REF.carbs_g, dir: 'lower_better', unit: 'g' },
    { name: 'Fat', key: 'fat_g', ref: DAILY_REF.fat_g, dir: 'lower_better', unit: 'g' },
    { name: 'Saturated fat', key: 'saturated_fat_g', ref: DAILY_REF.saturated_fat_g, dir: 'lower_better', unit: 'g' },
    { name: 'Fiber', key: 'fiber_g', ref: DAILY_REF.fiber_g, dir: 'higher_better', unit: 'g' },
    { name: 'Sugar', key: 'sugar_g', ref: DAILY_REF.sugar_g, dir: 'lower_better', unit: 'g' },
    { name: 'Salt', key: 'salt_g', ref: DAILY_REF.salt_g, dir: 'lower_better', unit: 'g' },
  ];

  /** @type {Array<object>} */
  const items = [];
  let total = 0;
  let count = 0;

  for (const d of defs) {
    const value = nutrition[d.key];
    if (value == null) continue;
    const pct = refPercent(Number(value), d.ref, d.dir);
    const status = macroStatus(pct, d.dir);
    items.push({
      name: d.name,
      key: d.key,
      dir: d.dir,
      value: Number(value),
      unit: d.unit || 'g',
      value_g: d.unit === 'g' ? Number(value) : undefined,
      refPercent: pct,
      status,
    });

    let part = 50;
    if (d.dir === 'higher_better') {
      // Dense protein/fiber (status "warn" = high % of daily ref per 100g) is
      // desirable — never penalize it like sugar/salt.
      part = status === 'good' ? 100 : status === 'warn' ? 95 : 70;
    } else {
      part = status === 'good' ? 100 : status === 'warn' ? 55 : 30;
    }
    if (d.key === 'sugar_g' && value != null) {
      if (value >= 42) part = 25;
      else if (value >= 36) part = 40;
      else if (value < 28) part = Math.max(part, 70);
    }
    total += part;
    count++;
  }

  const score = count ? Math.round(total / count) : 50;
  return { score, items, present: count > 0 };
}

/**
 * NOVA's markers of an ultra-processed food (group 4), as Open Food Facts
 * applies them: additives that only change taste or texture, and industrial
 * ingredients. Not anticaking agents, acidity regulators or raising agents —
 * iodised salt and baking soda carry those too.
 */
const NOVA4_MARKERS =
  /\b(?:flavou?r enhancers?|flavou?rs?|flavou?ring|colou?rs?|emulsif(?:iers?|ying)|stabili[sz](?:ers?|ing)|thickeners?|gelling agents?|glazing agents?|foaming agents?|bulking agents?|sweeteners?|maltodextrin|dextrose|invert sugar|glucose syrup|liquid glucose|corn syrup|high fructose|hydroly[sz]ed|protein isolate|hydrogenated|interesterified|modified (?:\w+ )?starch)\b/;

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
  // processed just because its entry lacks one.
  if (NOVA4_MARKERS.test(text)) return { score: 25, nova: 4, present: true };
  let score = 70;
  if (/refined|hydrogenated|instant|artificial|emulsifier/.test(text)) score -= 25;
  if (/whole grain|whole wheat|wholegrain|wholemeal/.test(text)) score += 10;
  return { score: Math.max(20, Math.min(95, score)), present: true };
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

  if (merged.offEnriched) {
    if (merged.offNutritionSparse) {
      rationale.push({
        type: 'neutral',
        text: 'Open Food Facts matched this barcode, but the database record is incomplete — a comparable health rating needs a fuller nutrition table.',
      });
    } else {
      rationale.push({
        type: 'positive',
        text: 'Nutrition data from Open Food Facts (matched by product barcode).',
      });
    }
  } else if (merged.isWholeFoodReference) {
    rationale.push({
      type: 'neutral',
      text: `Nutrition is typical for ${merged.wholeFoodName || 'this whole food'} (reference values) — not from this pack’s nutrition label.`,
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
    const val =
      item.value != null ? ` (${item.value}${item.unit || 'g'} per 100g)` : '';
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

  const denseHigherBetter = macroItems
    .filter((i) => i.dir === 'higher_better' && i.status === 'warn')
    .sort((a, b) => (b.refPercent || 0) - (a.refPercent || 0));
  for (const item of denseHigherBetter.slice(0, 1)) {
    const val =
      item.value != null ? ` (${item.value}${item.unit || 'g'} per 100g)` : '';
    const label = item.name.replace(/\s*\(est\.\)/i, '').toLowerCase();
    rationale.push({
      type: 'positive',
      text: `High ${label}${val}`,
    });
  }

  const positives = macroItems.filter((i) => i.status === 'good').slice(0, 1);
  for (const item of positives) {
    const label = item.name.replace(/\s*\(est\.\)/i, '').toLowerCase();
    rationale.push({ type: 'positive', text: `Favourable ${label} level for a daily diet` });
  }

  const flags = components.additives?.flags || [];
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
  } else if ((components.processing?.score ?? 50) < 50) {
    rationale.push({
      type: 'negative',
      text: 'Ingredient list suggests a highly processed product',
    });
  }

  if (components.nutriscore?.grade) {
    rationale.push({
      type: (components.nutriscore.score ?? 50) >= 65 ? 'positive' : 'negative',
      text: `Nutri-Score ${components.nutriscore.grade} (reference grade when available)`,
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
  const neg = health.rationale?.find((r) => r.type === 'negative');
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
  const macros = scoreMacros(merged.nutrition);
  if (merged.nutritionInferred && macros.items?.length) {
    for (const item of macros.items) {
      item.name = `${item.name} (est.)`;
    }
  }
  const processing = scoreProcessing(merged);
  const nutriscore = scoreNutriscore(merged.nutriscore_grade);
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
  // weights over those present. A missing signal (e.g. no Nutri-Score on fresh
  // produce) is dropped instead of dragging the score toward a phantom 50.
  const WEIGHTS = { macros: 0.35, processing: 0.2, additives: 0.25, nutriscore: 0.2 };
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

  const grade = gradeFromTotal(total);

  const rationale = buildHealthRationale(merged, additiveResult, components);

  /** @type {{ total: number, grade: string, rationale: object[], components: object, portionGuidance?: object, isFreshProduce?: boolean }} */
  const result = {
    total: Math.max(0, Math.min(100, total)),
    grade,
    rationale,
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

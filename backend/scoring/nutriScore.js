import { sanitizeIngredientsText, splitIngredients } from './ingredients.js';

/**
 * Nutri-Score 2023, computed from a product's own per-100 g (or 100 ml) values,
 * whatever their source (pack label, Open Food Facts, reference table), so one
 * pack gets one grade. Thresholds are Santé publique France's 2023 update for
 * general foods; fats, oils, nuts and seeds; and beverages, as Open Food Facts
 * implements them (lib/ProductOpener/Nutriscore.pm). Fruit, vegetable and legume
 * content comes from percentages in the ingredient list.
 */

const ENERGY_KJ = [335, 670, 1005, 1340, 1675, 2010, 2345, 2680, 3015, 3350];
const ENERGY_KJ_BEVERAGES = [30, 90, 150, 210, 240, 270, 300, 330, 360, 390];
const ENERGY_FROM_SATURATES_KJ = [120, 240, 360, 480, 600, 720, 840, 960, 1080, 1200];
const SUGARS = [3.4, 6.8, 10, 14, 17, 20, 24, 27, 31, 34, 37, 41, 44, 48, 51];
const SUGARS_BEVERAGES = [0.5, 2, 3.5, 5, 6, 7, 8, 9, 10, 11];
const SATURATED_FAT = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const SATURATED_FAT_RATIO = [10, 16, 22, 28, 34, 40, 46, 52, 58, 64];
const SALT = [0.2, 0.4, 0.6, 0.8, 1, 1.2, 1.4, 1.6, 1.8, 2, 2.2, 2.4, 2.6, 2.8, 3, 3.2, 3.4, 3.6, 3.8, 4];
const PROTEINS = [2.4, 4.8, 7.2, 9.6, 12, 14, 17];
const PROTEINS_BEVERAGES = [1.2, 1.5, 1.8, 2.1, 2.4, 2.7, 3.0];
const FIBER = [3.0, 4.1, 5.2, 6.3, 7.4];
const FRUITS_VEGETABLES_LEGUMES = [40, 60, 80, 80, 80];
const FRUITS_VEGETABLES_LEGUMES_BEVERAGES = [40, 40, 60, 60, 80, 80];
/** Beverages lose 4 points for any non-nutritive sweetener. */
const SWEETENER_POINTS = 4;

/** @param {number} value @param {number[]} steps */
const pointsAbove = (value, steps) => steps.filter((step) => value > step).length;

/** Oils, fats, nuts and seeds — Nutri-Score grades these on their own table. */
const FATS_RE =
  /\b(?:ghee|oils?|butter|margarine|vanaspati|nuts?|almonds?|badam|cashews?|kaju|walnuts?|akhrot|pistachios?|pista|peanuts?|groundnuts?|hazelnuts?|macadamias?|pecans?|brazil nuts?|seeds?|flax(?:seeds?)?|chia|makhanas?|fox ?nuts?|trail mix)\b/;
/** Titles that mention a fat or nut but are some other food. */
const NOT_FATS_RE =
  /\b(?:biscuits?|cookies?|cakes?|chicken|paneer|buttermilk|chaas|milk|drinks?|juices?|shakes?|lassi|popcorn|bhujia|namkeen|chikki|bars?|chocolates?|cand(?:y|ies)|ladoos?|laddus?|barfi|halwa|cereals?|muesli|granola|masala|pickles?|achaar|achar|chips|crisps|wafers|noodles|pasta|sauces?|chutneys?|curry|soaps?|shampoos?|hair)\b/;
/** "No Palm Oil", "oil-free", "without added oil" say the product has none. */
const NEGATED_FAT_RE =
  /\b(?:no|without|zero|free\s+from|less)\s+(?:added\s+)?(?:palm\s+|refined\s+)?(?:oils?|butter|ghee)\b|\boil[- ]free\b/g;
const CHEESE_RE = /\b(?:cheese|paneer)\b/;
const NOT_CHEESE_RE =
  /\b(?:balls?|puffs?|crackers?|flavou?r(?:ed)?|nachos|popcorn|chips|biscuits?|pizza|burgers?|sandwich(?:es)?|pasta|macaroni|sauces?|dips?|corn|noodles)\b/;
const RED_MEAT_RE = /\b(?:mutton|lamb|beef|pork|goat|ham|salami|sausages?|bacon)\b/;
const WATER_RE = /\b(?:packaged\s+drinking|mineral|spring|natural\s+mineral)\s+water\b/;
/** Named sweeteners, their INS codes, and "Sweeteners (951, 950)" as Indian labels print it. */
const SWEETENER_RE =
  /\b(?:aspartame|acesulfame|sucralose|saccharin|cyclamate|neotame|advantame|steviol|stevia|artificial\s+sweeteners?|(?:ins|e)\s?9(?:50|51|52|54|55|60|61|62|69))\b|\bsweeteners?\s*[:(]?\s*(?:(?:ins|e)\s?)?9(?:50|51|52|54|55|60|61|62|69)\b/;

/**
 * Which Nutri-Score table a product is graded on, from its title (and whether
 * it is a drink). Cheese always counts its protein; red meat's protein is
 * capped; plain water is A.
 * @param {{ title?: string, ingredientsText?: string, nutrition?: object }} merged
 * @param {{ beverage?: boolean }} [opts]
 * @returns {{ table: 'general' | 'fats' | 'beverage', water: boolean, cheese: boolean, redMeat: boolean }}
 */
export function nutriScoreCategory(merged, { beverage = false } = {}) {
  const title = String(merged?.title || '').toLowerCase();
  const kind = { table: /** @type {'general' | 'fats' | 'beverage'} */ ('general'), water: false, cheese: false, redMeat: false };
  if (beverage) {
    kind.table = 'beverage';
    kind.water = WATER_RE.test(title) && Number(merged?.nutrition?.energy_kcal ?? 0) <= 1;
    return kind;
  }
  const withoutNegations = title.replace(NEGATED_FAT_RE, ' ');
  if (FATS_RE.test(withoutNegations) && !NOT_FATS_RE.test(withoutNegations)) kind.table = 'fats';
  kind.cheese = kind.table === 'general' && CHEESE_RE.test(title) && !NOT_CHEESE_RE.test(title);
  kind.redMeat = RED_MEAT_RE.test(title);
  return kind;
}

/** @param {string} ingredientsText */
export function hasNonNutritiveSweeteners(ingredientsText) {
  return SWEETENER_RE.test(String(ingredientsText || '').toLowerCase());
}

/** Fruits, vegetables and pulses as Nutri-Score counts them (not potatoes, cereals or nuts). */
const FRUIT_VEG_LEGUME_RE =
  /\b(?:fruits?|vegetables?|apples?|mangoe?s?|bananas?|oranges?|lemons?|limes?|pineapples?|guavas?|grapes?|pomegranates?|litchis?|lychees?|papayas?|strawberr(?:y|ies)|blueberr(?:y|ies)|cranberr(?:y|ies)|raspberr(?:y|ies)|berr(?:y|ies)|cherr(?:y|ies)|kiwis?|watermelons?|melons?|peach(?:es)?|pears?|plums?|apricots?|dates|figs?|raisins?|amla|jamun|tomato(?:es)?|onions?|garlic|ginger|carrots?|beetroots?|spinach|peas|beans?|lentils?|dal|dhal|chickpeas?|chana|rajma|moong|masoor|urad|toor|arhar|pumpkins?|cucumbers?|cabbages?|cauliflowers?|broccoli|capsicums?|okra|bhindi|brinjals?|eggplants?|mushrooms?|sweet ?corn|olives?)\b/;
/** Processed forms Nutri-Score does not count as fruit or vegetables. */
const NOT_FRUIT_VEG_RE = /\b(?:potato(?:es)?|cassava|tapioca|yam|flavou?r(?:ing)?s?|oils?|extracts?|starch|essence)\b/;

/**
 * Fruit, vegetable and pulse share of a product (%), from the percentages its
 * ingredient list prints ("Mango pulp (25%)"), or 100 for a single-ingredient
 * fruit, vegetable or pulse. Null when the list says nothing usable.
 * @param {string} ingredientsText
 */
export function estimateFruitVegLegumePercent(ingredientsText) {
  const parts = splitIngredients(sanitizeIngredientsText(ingredientsText || ''));
  if (!parts.length) return null;
  const counts = (part) => FRUIT_VEG_LEGUME_RE.test(part) && !NOT_FRUIT_VEG_RE.test(part);
  if (parts.length === 1 && !/\d\s*%/.test(parts[0])) return counts(parts[0].toLowerCase()) ? 100 : null;
  let total = 0;
  let found = false;
  for (const part of parts) {
    const lower = part.toLowerCase();
    const m = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(lower);
    if (!m) continue;
    // The percentage belongs to the part's own name, not a sub-ingredient.
    const name = lower.slice(0, m.index);
    if (!counts(name)) continue;
    total += Number(m[1]);
    found = true;
  }
  return found ? Math.min(100, total) : null;
}

/**
 * Nutri-Score points for each nutrient a product has values for — the negative
 * components (energy, sugars, saturated fat, salt, and drinks' sweeteners; for
 * fats, energy from saturates and the saturated share of fat) and the positive
 * ones (protein, fibre, fruit/vegetables/legumes).
 * @param {Record<string, number | string>} n per 100 g / 100 ml, with salt_g
 * @param {{ table?: 'general' | 'fats' | 'beverage', redMeat?: boolean, sweeteners?: boolean, fruitVegLegumePercent?: number | null }} [opts]
 * @returns {Record<string, { points: number, max: number, negative: boolean }>}
 */
export function nutriScoreComponents(n, opts = {}) {
  const table = opts.table || 'general';
  const value = (key) => {
    const v = n?.[key] == null || n[key] === '' ? null : Number(n[key]);
    return v != null && Number.isFinite(v) ? v : null;
  };
  const energyKcal = value('energy_kcal');
  const sugars = value('sugar_g');
  const saturatedFat = value('saturated_fat_g');
  const salt = value('salt_g');
  const fat = value('fat_g');
  const protein = value('protein_g');
  const fibre = value('fiber_g');
  /** @type {Record<string, { points: number, max: number, negative: boolean }>} */
  const c = {};
  const negative = (points, max) => ({ points, max, negative: true });
  const positive = (points, max) => ({ points, max, negative: false });

  if (table === 'fats') {
    if (saturatedFat != null) c.energyFromSaturates = negative(pointsAbove(saturatedFat * 37, ENERGY_FROM_SATURATES_KJ), 10);
    if (saturatedFat != null && fat != null) {
      c.saturatedFatRatio = negative(fat > 0 ? pointsAbove((100 * saturatedFat) / fat, SATURATED_FAT_RATIO) : 0, 10);
    }
  } else {
    const beverage = table === 'beverage';
    if (energyKcal != null) c.energy = negative(pointsAbove(energyKcal * 4.184, beverage ? ENERGY_KJ_BEVERAGES : ENERGY_KJ), 10);
    if (saturatedFat != null) c.saturatedFat = negative(pointsAbove(saturatedFat, SATURATED_FAT), 10);
  }
  if (sugars != null) {
    c.sugars = table === 'beverage' ? negative(pointsAbove(sugars, SUGARS_BEVERAGES), 10) : negative(pointsAbove(sugars, SUGARS), 15);
  }
  if (salt != null) c.salt = negative(pointsAbove(salt, SALT), 20);
  if (table === 'beverage') c.sweeteners = negative(opts.sweeteners ? SWEETENER_POINTS : 0, SWEETENER_POINTS);

  if (protein != null) {
    let points = pointsAbove(protein, table === 'beverage' ? PROTEINS_BEVERAGES : PROTEINS);
    if (opts.redMeat) points = Math.min(points, 2);
    c.protein = positive(points, 7);
  }
  if (fibre != null) c.fibre = positive(pointsAbove(fibre, FIBER), 5);
  // Repeated steps make the jumps: >40% → 1, >60% → 2, >80% → 5 (drinks 2/4/6).
  const fvl = opts.fruitVegLegumePercent ?? 0;
  c.fruitVegLegumes = table === 'beverage'
    ? positive(pointsAbove(fvl, FRUITS_VEGETABLES_LEGUMES_BEVERAGES), 6)
    : positive(pointsAbove(fvl, FRUITS_VEGETABLES_LEGUMES), 5);
  return c;
}

/**
 * Nutri-Score 2023 points and grade, or null when energy, sugars, saturated
 * fat or salt is missing (and, for fats, total fat). Missing fibre or protein
 * earns no points, as on a label that does not print them.
 * With `allowMissing`, a missing salt or saturated fat value counts as 0 points
 * and is listed in `partial`: the grade is then the best the product can have.
 * @param {Record<string, number | string>} n per 100 g / 100 ml, with salt_g
 * @param {{ table?: 'general' | 'fats' | 'beverage', water?: boolean, cheese?: boolean, redMeat?: boolean, sweeteners?: boolean, fruitVegLegumePercent?: number | null, allowMissing?: boolean }} [opts]
 */
export function computeNutriScore(n, opts = {}) {
  const table = opts.table || 'general';
  const required = ['energy_kcal', 'sugar_g', 'saturated_fat_g', 'salt_g', ...(table === 'fats' ? ['fat_g'] : [])];
  const missing = required.filter((key) => n?.[key] == null || n[key] === '' || !Number.isFinite(Number(n[key])));
  if (missing.length) {
    if (!opts.allowMissing) return null;
    // Without these there is no grade to speak of.
    const essential = table === 'fats' ? ['saturated_fat_g', 'fat_g', 'sugar_g'] : ['energy_kcal', 'sugar_g'];
    if (essential.some((key) => missing.includes(key))) return null;
  }
  if (table === 'beverage' && opts.water) {
    return { points: -10, grade: 'a', table, water: true, components: {}, proteinCounted: false };
  }

  const components = nutriScoreComponents(n, opts);
  const negative = Object.values(components)
    .filter((c) => c.negative)
    .reduce((sum, c) => sum + c.points, 0);
  const proteinCounted =
    table === 'beverage' || Boolean(opts.cheese) || negative < (table === 'fats' ? 7 : 11);
  const positive =
    (proteinCounted ? components.protein?.points ?? 0 : 0) +
    (components.fibre?.points ?? 0) +
    components.fruitVegLegumes.points;
  const points = negative - positive;

  let grade;
  if (table === 'beverage') grade = points <= 2 ? 'b' : points <= 6 ? 'c' : points <= 9 ? 'd' : 'e';
  else if (table === 'fats') grade = points <= -6 ? 'a' : points <= 2 ? 'b' : points <= 10 ? 'c' : points <= 18 ? 'd' : 'e';
  else grade = points <= 0 ? 'a' : points <= 2 ? 'b' : points <= 10 ? 'c' : points <= 18 ? 'd' : 'e';

  return {
    points,
    grade,
    table,
    water: false,
    components,
    proteinCounted,
    ...(missing.length ? { partial: missing } : {}),
  };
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
 * Nutri-Score points → 0–100, continuous, with each Nutri-Score grade landing
 * in the same letter band of our own scale (A ≥85, B ≥70, C ≥55, D ≥40).
 * E spreads from 40 down to a floor of 15, which typical chips and biscuits sit
 * well above, so the worst foods still stand apart from them.
 * Beverages other than water top out at B, as in Nutri-Score.
 */
const SCORE_ANCHORS = {
  general: [[-15, 100], [0.5, 85], [2.5, 70], [10.5, 55], [18.5, 40], [40, 15]],
  fats: [[-15, 100], [-5.5, 85], [2.5, 70], [10.5, 55], [18.5, 40], [40, 15]],
  beverage: [[-10, 84], [2.5, 70], [6.5, 55], [9.5, 40], [25, 15]],
};

/** @param {NonNullable<ReturnType<typeof computeNutriScore>>} ns */
export function nutritionScoreFromNutriScore(ns) {
  if (ns.water) return 100;
  return Math.round(interpolate(ns.points, SCORE_ANCHORS[ns.table] || SCORE_ANCHORS.general));
}

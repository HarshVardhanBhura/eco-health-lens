/**
 * Category / title-based health estimate when a food listing has no pack nutrition,
 * OFF macros, or rich ingredient list. Mirrors categoryEco for non-food: prefer
 * real label/OFF data; otherwise publish a clearly marked low-confidence estimate.
 */

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   nova_group: number,
 *   nutrition: Record<string, number>,
 *   reason: string,
 *   categoryMatchers: string[],
 *   titleMatchers: string[],
 * }} CategoryHealthRule
 */

/** Typical per-100g values for common ultra-processed grocery categories (India retail). */
/** @type {CategoryHealthRule[]} */
const CATEGORY_RULES = [
  {
    id: 'instant_noodles',
    name: 'instant noodles',
    nova_group: 4,
    reason:
      'Typical fried instant-noodle macros (high energy, sodium, refined carbs). Not this pack’s label',
    categoryMatchers: ['instant noodles', 'noodles', 'pasta & noodles', 'ramen'],
    titleMatchers: [
      'instant noodles',
      'cup noodles',
      'ramen',
      'maggi',
      'yippee',
      'korean noodles',
      'spicy noodles',
    ],
    nutrition: {
      energy_kcal: 450,
      protein_g: 9,
      carbs_g: 60,
      sugar_g: 2,
      fat_g: 17,
      saturated_fat_g: 8,
      fiber_g: 2.5,
      salt_g: 3.0,
      sodium_mg: 1200,
    },
  },
  {
    id: 'chips_namkeen',
    name: 'chips / namkeen',
    nova_group: 4,
    reason:
      'Typical fried snack macros (high fat and energy). Not this pack’s label',
    categoryMatchers: [
      'chips',
      'crisps',
      'namkeen',
      'snack foods',
      'snacks & sweets',
      'potato chips',
    ],
    titleMatchers: [
      'chips',
      'crisps',
      'namkeen',
      'wafers',
      'kurkure',
      'bhujia',
      'sev',
      'potato chips',
    ],
    nutrition: {
      energy_kcal: 530,
      protein_g: 6,
      carbs_g: 53,
      sugar_g: 1.5,
      fat_g: 33,
      saturated_fat_g: 14,
      fiber_g: 3,
      salt_g: 1.5,
      sodium_mg: 600,
    },
  },
  {
    id: 'biscuits_cookies',
    name: 'biscuits / cookies',
    nova_group: 4,
    reason: 'Typical sweet biscuit macros (refined carbs + fat). Not this pack’s label',
    categoryMatchers: ['biscuits', 'cookies', 'bakery', 'rusk'],
    titleMatchers: ['biscuit', 'cookies', 'cookie', 'rusk', 'digestive'],
    nutrition: {
      energy_kcal: 480,
      protein_g: 6,
      carbs_g: 68,
      sugar_g: 22,
      fat_g: 20,
      saturated_fat_g: 10,
      fiber_g: 2,
      salt_g: 0.8,
      sodium_mg: 320,
    },
  },
  {
    id: 'chocolate_confectionery',
    name: 'chocolate / confectionery',
    nova_group: 4,
    reason: 'Typical chocolate/confectionery macros (sugar + fat). Not this pack’s label',
    categoryMatchers: ['chocolate', 'candy', 'confectionery', 'sweets'],
    titleMatchers: ['chocolate', 'candy', 'toffee', 'fudge', 'praline'],
    nutrition: {
      energy_kcal: 530,
      protein_g: 6,
      carbs_g: 55,
      sugar_g: 48,
      fat_g: 32,
      saturated_fat_g: 18,
      fiber_g: 3,
      salt_g: 0.2,
      sodium_mg: 80,
    },
  },
  {
    id: 'soft_drinks',
    name: 'soft drinks',
    nova_group: 4,
    reason: 'Typical sugary soft-drink macros. Not this pack’s label',
    categoryMatchers: ['soft drinks', 'beverages', 'soda', 'cola', 'energy drinks'],
    titleMatchers: ['cola', 'soda', 'soft drink', 'energy drink', 'lemon drink'],
    nutrition: {
      energy_kcal: 42,
      protein_g: 0,
      carbs_g: 10.6,
      sugar_g: 10.6,
      fat_g: 0,
      saturated_fat_g: 0,
      fiber_g: 0,
      salt_g: 0.02,
      sodium_mg: 8,
    },
  },
  {
    id: 'breakfast_cereal',
    name: 'breakfast cereal',
    nova_group: 4,
    reason: 'Typical sweetened breakfast-cereal macros. Not this pack’s label',
    categoryMatchers: ['breakfast cereals', 'cereal', 'muesli', 'oats & porridge'],
    titleMatchers: ['corn flakes', 'breakfast cereal', 'muesli', 'chocos', 'granola'],
    nutrition: {
      energy_kcal: 380,
      protein_g: 7,
      carbs_g: 82,
      sugar_g: 28,
      fat_g: 2.5,
      saturated_fat_g: 0.8,
      fiber_g: 4,
      salt_g: 1.0,
      sodium_mg: 400,
    },
  },
  {
    id: 'ice_cream',
    name: 'ice cream',
    nova_group: 4,
    reason: 'Typical ice-cream macros (sugar + fat). Not this pack’s label',
    categoryMatchers: ['ice cream', 'frozen desserts', 'kulfi'],
    titleMatchers: ['ice cream', 'kulfi', 'gelato', 'frozen dessert'],
    nutrition: {
      energy_kcal: 210,
      protein_g: 3.5,
      carbs_g: 24,
      sugar_g: 21,
      fat_g: 11,
      saturated_fat_g: 7,
      fiber_g: 0.5,
      salt_g: 0.2,
      sodium_mg: 80,
    },
  },
];

/**
 * @param {string} text
 * @param {string} keyword
 */
function includesKeyword(text, keyword) {
  const k = keyword.toLowerCase().trim();
  if (!k) return false;
  if (k.includes(' ')) return text.includes(k);
  const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, 'i').test(text);
}

/**
 * Breadcrumb term as whole words, plurals allowed ("Chocolates"), so "cola"
 * does not hit Amazon's "Chocolates" crumb.
 * @param {string} category
 * @param {string} term
 */
export function categoryHasTerm(category, term) {
  const escaped = term.toLowerCase().trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:e?s)?(?:[^a-z0-9]|$)`, 'i').test(category);
}

/**
 * @param {{ title?: string, category?: string }} merged
 * @returns {CategoryHealthRule | null}
 */
export function detectCategoryHealth(merged) {
  const category = (merged.category || '').toLowerCase();
  const title = (merged.title || '').toLowerCase();
  if (!category.trim() && !title.trim()) return null;

  /** @type {CategoryHealthRule | null} */
  let best = null;
  let bestScore = 0;

  for (const rule of CATEGORY_RULES) {
    let hits = 0;
    for (const m of rule.categoryMatchers) {
      if (categoryHasTerm(category, m)) hits += 3;
    }
    for (const m of rule.titleMatchers) {
      if (includesKeyword(title, m)) hits += 2;
    }
    if (hits > bestScore) {
      bestScore = hits;
      best = rule;
    }
  }

  if (bestScore <= 0 || !best) return null;

  // Diet / zero / sugar-free drinks must not inherit the sugary soft-drink profile.
  if (
    best.id === 'soft_drinks' &&
    /\b(diet|zero|sugar[\s-]?free|no\s+sugar|unsweetened)\b/i.test(title)
  ) {
    return {
      ...best,
      id: 'soft_drinks_diet',
      name: 'diet / zero soft drinks',
      reason:
        'Typical near-zero-sugar soft-drink macros (diet/zero). Not this pack’s label',
      nutrition: {
        energy_kcal: 1,
        protein_g: 0,
        carbs_g: 0,
        sugar_g: 0,
        fat_g: 0,
        saturated_fat_g: 0,
        fiber_g: 0,
        salt_g: 0.02,
        sodium_mg: 8,
      },
    };
  }

  return best;
}

/**
 * Apply category-typical nutrition as a clearly labelled estimate.
 * @param {object} merged
 * @param {CategoryHealthRule} profile
 * @param {string[]} sources
 */
export function applyCategoryHealthNutrition(merged, profile, sources) {
  merged.nutrition = {
    per: profile.id.startsWith('soft_drinks') ? '100ml' : '100g',
    ...profile.nutrition,
  };
  merged.nova_group = profile.nova_group;
  merged.nutritionInferred = true;
  merged.categoryHealthEstimate = true;
  merged.categoryHealthId = profile.id;
  merged.categoryHealthName = profile.name;
  merged.categoryHealthReason = profile.reason;
  if (sources && !sources.includes('category_estimate')) sources.push('category_estimate');
}

const FOOD_CATEGORY_KEYWORDS = [
  'grocery',
  'gourmet foods',
  'gourmet food',
  'food',
  'snack',
  'snacks & sweets',
  'snack foods',
  'beverage',
  'drink',
  'breakfast',
  'cooking',
  'organic food',
  'health food',
  'pantry',
  'dairy',
  'bakery',
  'chips',
  'namkeen',
  'noodles',
  'spices',
  'masala',
];

/** Amazon breadcrumb paths that mean housewares / non-edible goods. */
const NON_FOOD_CATEGORY_KEYWORDS = [
  'home & kitchen',
  'home storage',
  'waste & recycling',
  'dustbin',
  'dustbins',
  'laundry',
  'furniture',
  'electronics',
  'computers',
  'clothing',
  'shoes',
  'bags',
  'watches',
  'beauty',
  'personal care',
  'toys',
  'baby products',
  'automotive',
  'industrial',
  'garden',
  'tools',
  'home improvement',
  'office products',
  'pet supplies',
  'sports',
  'outdoors',
];

const NON_FOOD_TITLE_KEYWORDS = [
  'hat',
  'cap',
  'shirt',
  't-shirt',
  'pant',
  'jeans',
  'dress',
  'shoe',
  'sandal',
  'bag',
  'wallet',
  'watch',
  'phone case',
  'cable',
  'charger',
  'toy',
  'book',
  'furniture',
  'pillow',
  'towel',
  'bucket hat',
  'dustbin',
  'dust bin',
  'pedal bin',
  'waste bin',
  'trash',
  'garbage',
  'laundry basket',
  'storage box',
];

const FOOD_TITLE_KEYWORDS = [
  'biscuit',
  'cookie',
  'snack',
  'cereal',
  'juice',
  'milk',
  'chocolate',
  'tea',
  'coffee',
  'rice',
  'dal',
  'atta',
  'flour',
  'oil',
  'ghee',
  'namkeen',
  'chips',
  'noodles',
  'sauce',
  'jam',
  'honey',
  'spice',
  'hing',
  'asafoetida',
  'masala',
  'pickle',
  'powder',
];

/**
 * Whole-word / phrase match so short tokens like "dal" don't hit "Pedal".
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
 * @param {string} category
 * @param {string[]} keywords
 */
function categoryMatches(category, keywords) {
  return keywords.some((k) => category.includes(k));
}

/**
 * Prefer Amazon breadcrumb / category path (e.g. "Grocery & Gourmet Foods >
 * Snacks…") over title heuristics — it's the store's own classification.
 * @param {object} payload
 * @returns {'food' | 'non_food' | 'ambiguous'}
 */
export function detectProductType(payload) {
  const category = (payload.category || '').toLowerCase();
  const title = (payload.title || '').toLowerCase();
  const hints = payload.rawHints || {};

  const categoryFood = categoryMatches(category, FOOD_CATEGORY_KEYWORDS);
  const categoryNonFood = categoryMatches(category, NON_FOOD_CATEGORY_KEYWORDS);
  const titleFood = FOOD_TITLE_KEYWORDS.some((k) => includesKeyword(title, k));
  const titleNonFood = NON_FOOD_TITLE_KEYWORDS.some((k) => includesKeyword(title, k));
  const hasNutrition = Boolean(hints.hasNutrition || payload.nutrition);
  const hasIngredients = Boolean(
    hints.hasIngredients || (payload.ingredientsText || '').length > 10
  );

  // 1) Breadcrumb wins when it clearly says food or non-food.
  //    Grocery path → food even if title is odd; Dustbins path → non_food
  //    even if a title token looks edible ("Pedal" ≠ "dal").
  if (categoryFood && !categoryNonFood) return 'food';
  if (categoryNonFood && !categoryFood) return 'non_food';

  // 2) Both or neither: title + listing content.
  if (titleNonFood && !hasNutrition && !hasIngredients && !categoryFood) return 'non_food';

  const foodSignals = [categoryFood, titleFood, hasNutrition, hasIngredients].filter(
    Boolean
  ).length;

  if (foodSignals >= 2) return 'food';
  if (foodSignals === 1) return 'ambiguous';
  return 'non_food';
}

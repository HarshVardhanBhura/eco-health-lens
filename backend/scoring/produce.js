import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * @typedef {{ key: string, name: string, type: 'fruit' | 'vegetable',
 *   serving_g: number, aliases: string[],
 *   nutrition: Record<string, number> }} ProduceItem
 */

/** @type {ProduceItem[]} */
let TABLE = [];
try {
  const raw = readFileSync(join(__dirname, '..', 'data', 'produce-nutrition.json'), 'utf8');
  TABLE = JSON.parse(raw).items || [];
} catch {
  TABLE = [];
}

/**
 * Flat (alias -> item) list, longest aliases first so multi-word names
 * ("custard apple", "sweet potato") win before short ones ("apple", "potato").
 * @type {Array<{ alias: string, item: ProduceItem }>}
 */
const ALIAS_INDEX = TABLE.flatMap((item) =>
  item.aliases.map((alias) => ({ alias: alias.toLowerCase(), item }))
).sort((a, b) => b.alias.length - a.alias.length);

/**
 * Produce names that are NOT in the nutrition table — detected so we can fetch
 * their nutrition from the live USDA fallback. Keep these reasonably specific.
 */
const EXTRA_PRODUCE_KEYWORDS = [
  'dragon fruit', 'lychee', 'litchi', 'rambutan', 'longan', 'persimmon', 'fig', 'anjeer',
  'mulberry', 'jackfruit', 'kathal', 'jamun', 'black plum', 'amla', 'gooseberry',
  'starfruit', 'star fruit', 'passion fruit', 'blackberry', 'raspberry', 'cranberry',
  'tangerine', 'clementine', 'nectarine', 'date palm', 'raisin', 'kishmish', 'currant',
  'kale', 'asparagus', 'celery', 'leek', 'artichoke', 'brussels sprout', 'kohlrabi',
  'yam', 'colocasia', 'arbi', 'taro', 'plantain', 'raw banana', 'snake gourd',
  'ridge gourd', 'turai', 'ash gourd', 'petha', 'tindora', 'tinda', 'cluster beans',
  'gavar', 'drumstick', 'moringa', 'sahjan', 'lotus stem', 'water chestnut', 'singhara',
  'spring onion', 'scallion', 'parsley', 'mint', 'pudina', 'curry leaves', 'basil',
  'turnip', 'shalgam', 'green onion', 'bok choy', 'celeriac', 'fennel', 'spinach beet',
  'amaranth', 'chaulai', 'bathua', 'ridge', 'parwal', 'pointed gourd',
];

/** Words that mean the listing is a PROCESSED product, not raw produce. */
const PROCESSED_EXCLUSIONS = [
  'juice', 'chip', 'chips', 'jam', 'ketchup', 'sauce', 'powder', 'dried', 'pickle',
  'achar', 'candy', 'puree', 'pure', 'syrup', 'drink', 'fried', 'flavour', 'flavor',
  'vinegar', 'concentrate', 'paste', 'crisp', 'wafer', 'namkeen', 'flakes', 'biscuit',
  'cookie', 'squash', 'jelly', 'marmalade', 'pulp', 'extract', ' oil', 'nectar',
  'smoothie', 'canned', 'preserve', 'masala', 'fryums', 'papad', 'roasted', 'salted',
  'popcorn', 'cake', 'pie', 'tart', 'shake', 'pudding', 'custard powder', 'frozen yogurt',
  'bar', 'spread', 'seeds', 'seed mix', 'dehydrated', 'freeze dried', 'leather', 'cereal',
];

/**
 * Whole words for prepared foods named after their produce ("Aloo Bhujia",
 * "Tomato Soup", "French Fries"). Matched as words: "sev" must not hit "seven".
 */
const PROCESSED_WORDS = [
  'bhujia', 'bhujiya', 'sev', 'mixture', 'fries', 'tikki', 'nuggets', 'noodles', 'soup',
  'snack', 'snacks', 'puffs', 'rings', 'smiles', 'wedges', 'bread', 'gravy',
  'chutney', 'murabba', 'halwa', 'kasuri', 'instant', 'ready to eat', 'ready to cook',
  'tea', 'coffee', 'coconut water', 'milk', 'lassi', 'chocolate', 'toffee', 'ice cream',
];

/**
 * Fresh produce lists nothing but itself; "potato, gram flour, oil, salt" is a
 * snack whatever its title says.
 * @param {string | undefined} ingredientsText
 */
function hasPreparedIngredients(ingredientsText) {
  const text = (ingredientsText || '').toLowerCase();
  if (!text.trim()) return false;
  const parts = text.split(/[,;]/).filter((part) => part.trim());
  return (
    parts.length >= 3 ||
    /\b(?:oil|salt|sugar|flour|spices?|masala|preservatives?|emulsifiers?|stabili[sz]ers?|flavou?rs?|acidity regulators?|starch)\b/.test(
      text
    )
  );
}

/** Breadcrumb/category text that strongly signals fresh produce. */
const PRODUCE_CATEGORY_HINTS = [
  'fruits & vegetables', 'fruits and vegetables', 'fresh fruits', 'fresh vegetables',
  'fresh produce', 'exotic fruits', 'exotic vegetables', 'fruits & veg', 'fresh fruit',
];

/**
 * Breadcrumb aisles of prepared food. A produce word in a title filed there
 * names a flavour or an ingredient ("Mad Angles Tomato Madness" under Snack
 * Foods › Chips), not the fruit or vegetable.
 */
const PROCESSED_CATEGORY_RE =
  /\b(?:snacks?|chips|crisps|namkeens?|biscuits?|cookies?|chocolates?|sweets|confectionery|cand(?:y|ies)|beverages?|drinks?|juices?|breakfast|cereals?|muesli|noodles?|pasta|sauces?|ketchup|spreads?|jams?|pickles?|spices?|masalas?|ready[- ]to[- ](?:eat|cook)|bakery|dairy|cooking|oils?|tea|coffee|baby food)\b/;

/**
 * @param {string} haystack
 * @param {string} needle
 */
function matchesWord(haystack, needle) {
  // Word-boundary match so "apple" does not match "pineapple".
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z])${escaped}([^a-z]|$)`, 'i').test(haystack);
}

/**
 * @param {string} title
 */
function looksProcessed(title) {
  const t = ` ${title} `;
  return (
    PROCESSED_EXCLUSIONS.some((w) => t.includes(w)) ||
    PROCESSED_WORDS.some((w) => matchesWord(title, w))
  );
}

/**
 * Strip quantity / marketing words to build a clean USDA search query.
 * @param {string} title
 */
function cleanQuery(title) {
  return title
    .toLowerCase()
    .replace(/\b\d+(\.\d+)?\s*(kg|g|gm|gms|gram|grams|ml|l|pcs|pc|piece|pieces|pack|packs|each|dozen|combo)\b/g, ' ')
    .replace(/\b(fresh|organic|natural|premium|farm|approx|approximately|value|economy|whole|raw|indian|imported|exotic|loose)\b/g, ' ')
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 3)
    .join(' ');
}

/**
 * Detect whether a listing is a fresh fruit/vegetable.
 * @param {{ title?: string, category?: string, ingredientsText?: string }} payload
 * @returns {{
 *   isProduce: boolean,
 *   key?: string,
 *   name?: string,
 *   type?: 'fruit' | 'vegetable' | 'produce',
 *   servingG?: number,
 *   nutrition?: Record<string, number> | null,
 *   query?: string,
 * }}
 */
export function detectProduce(payload) {
  const title = (payload.title || '').toLowerCase();
  const category = (payload.category || '').toLowerCase();
  if (!title && !category) return { isProduce: false };

  // Processed products (mango juice, banana chips, tomato ketchup) are never produce.
  if (looksProcessed(title) || hasPreparedIngredients(payload.ingredientsText)) {
    return { isProduce: false };
  }
  const categoryProduce = PRODUCE_CATEGORY_HINTS.some((h) => category.includes(h));
  if (!categoryProduce && PROCESSED_CATEGORY_RE.test(category)) return { isProduce: false };

  // 1) Exact table match -> we already have nutrition.
  for (const { alias, item } of ALIAS_INDEX) {
    if (matchesWord(title, alias)) {
      return {
        isProduce: true,
        key: item.key,
        name: item.name,
        type: item.type,
        servingG: item.serving_g,
        nutrition: { per: '100g', ...item.nutrition },
      };
    }
  }

  // 2) Known produce not in the table -> needs USDA lookup.
  for (const kw of EXTRA_PRODUCE_KEYWORDS) {
    if (matchesWord(title, kw)) {
      return {
        isProduce: true,
        name: kw,
        type: 'produce',
        servingG: 100,
        nutrition: null,
        query: kw,
      };
    }
  }

  // 3) Category breadcrumb says fresh produce -> trust it, look up by title.
  if (categoryProduce && title) {
    const query = cleanQuery(title);
    if (query.length >= 3) {
      return {
        isProduce: true,
        name: query,
        type: 'produce',
        servingG: 100,
        nutrition: null,
        query,
      };
    }
  }

  return { isProduce: false };
}

/**
 * Apply resolved produce nutrition onto the merged product object so it scores
 * as a whole food (NOVA 1, real macros, no additives, not an "estimate").
 * @param {object} merged
 * @param {Record<string, number>} nutrition per-100g
 * @param {{ name?: string, type?: string, servingG?: number }} produce
 * @param {'produce_db' | 'usda'} source
 * @param {string[]} sources
 */
export function applyProduceNutrition(merged, nutrition, produce, source, sources) {
  merged.nutrition = { per: '100g', ...nutrition };
  merged.nova_group = 1;
  merged.isFreshProduce = true;
  merged.produceName = produce.name;
  merged.produceType = produce.type;
  merged.servingG = produce.servingG;
  merged.nutritionInferred = false;
  merged.produceNutritionSource = source;
  if (sources && !sources.includes(source)) sources.push(source);
}

/**
 * Portion / daily-limit guidance based on natural sugar density (quantity advice,
 * kept separate from the quality score).
 * @param {Record<string, number> | null | undefined} nutrition per-100g
 * @param {number} [servingG]
 * @param {string} [name]
 * @param {string} [type]
 * @returns {{ tier: 'free' | 'moderate' | 'limit', servingG: number, sugarPerServingG: number | null, text: string }}
 */
export function buildPortionGuidance(nutrition, servingG, name, type) {
  const serving = servingG || (type === 'fruit' ? 150 : 100);
  const sugar = nutrition?.sugar_g != null ? Number(nutrition.sugar_g) : null;
  const label = name || (type === 'fruit' ? 'this fruit' : 'this vegetable');
  const sugarPerServingG =
    sugar != null ? Math.round((sugar / 100) * serving) : null;

  const dried = /date|raisin|kishmish|dried|currant|anjeer|fig/i.test(name || '');

  if (sugar == null) {
    return {
      tier: 'free',
      servingG: serving,
      sugarPerServingG: null,
      text: `Whole, unprocessed ${type === 'fruit' ? 'fruit' : 'vegetable'} — enjoy as part of a balanced diet.`,
    };
  }

  if (dried || sugar > 15) {
    return {
      tier: 'limit',
      servingG: serving,
      sugarPerServingG,
      text: `High in natural sugar — enjoy in moderation, about one serving (~${serving} g, ~${sugarPerServingG} g sugar) a day.`,
    };
  }

  if (sugar >= 8) {
    return {
      tier: 'moderate',
      servingG: serving,
      sugarPerServingG,
      text: `A serving or two a day (~${serving} g each, ~${sugarPerServingG} g natural sugar per serving) fits a balanced diet.`,
    };
  }

  return {
    tier: 'free',
    servingG: serving,
    sugarPerServingG,
    text: `Low in sugar — enjoy freely as part of a balanced diet.`,
  };
}

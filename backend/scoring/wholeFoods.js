import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * @typedef {{ key: string, name: string, type: string, serving_g: number,
 *   usda_query?: string, aliases: string[],
 *   nutrition: Record<string, number> }} WholeFoodItem
 */

/** @type {WholeFoodItem[]} */
let TABLE = [];
try {
  const raw = readFileSync(join(__dirname, '..', 'data', 'whole-foods-nutrition.json'), 'utf8');
  TABLE = JSON.parse(raw).items || [];
} catch {
  TABLE = [];
}

/** @type {Array<{ alias: string, item: WholeFoodItem }>} */
const ALIAS_INDEX = TABLE.flatMap((item) =>
  item.aliases.map((alias) => ({ alias: alias.toLowerCase(), item }))
).sort((a, b) => b.alias.length - a.alias.length);

/**
 * Strongly processed / multi-ingredient forms — do not use whole-food reference macros.
 * (Roasted/raw single nuts & seeds are still OK; flavoured mixes are not.)
 */
const PROCESSED_EXCLUSIONS = [
  'juice',
  'oil',
  'butter',
  'milk',
  'powder',
  'protein powder',
  'energy bar',
  'protein bar',
  'cookie',
  'biscuit',
  'chips',
  'chip',
  'spread',
  'paste',
  'flour',
  'trail mix',
  'granola',
  'cereal',
  'candy',
  'chocolate',
  'coated',
  'flavoured',
  'flavored',
  'masala',
  'namkeen',
  'sauce',
  'capsule',
  'supplement',
  'extract',
];

/**
 * @param {string} haystack
 * @param {string} needle
 */
function matchesWord(haystack, needle) {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z])${escaped}([^a-z]|$)`, 'i').test(haystack);
}

/**
 * @param {string} title
 */
function looksProcessed(title) {
  const t = title.toLowerCase();
  return PROCESSED_EXCLUSIONS.some((w) => matchesWord(t, w));
}

/**
 * Detect a single-ingredient whole food (seeds, nuts, dry grains/legumes)
 * that can use reference nutrition when the pack has no table.
 * @param {{ title?: string, category?: string, ingredientsText?: string }} payload
 * @returns {{
 *   isWholeFood: boolean,
 *   key?: string,
 *   name?: string,
 *   type?: string,
 *   servingG?: number,
 *   nutrition?: Record<string, number> | null,
 *   query?: string,
 * }}
 */
export function detectWholeFood(payload) {
  const title = (payload.title || '').toLowerCase();
  const ingredients = (payload.ingredientsText || '').toLowerCase().trim();
  if (!title) return { isWholeFood: false };

  if (looksProcessed(title)) return { isWholeFood: false };

  // Multi-ingredient lists are not "whole food reference" candidates.
  if (ingredients.length > 20 && /[,;]| and /.test(ingredients)) {
    return { isWholeFood: false };
  }

  for (const { alias, item } of ALIAS_INDEX) {
    if (matchesWord(title, alias) || (ingredients && matchesWord(ingredients, alias))) {
      return {
        isWholeFood: true,
        key: item.key,
        name: item.name,
        type: item.type,
        servingG: item.serving_g,
        nutrition: { per: '100g', ...item.nutrition },
        query: item.usda_query || item.name,
      };
    }
  }

  return { isWholeFood: false };
}

/**
 * Apply reference whole-food nutrition as a clearly labelled estimate.
 * @param {object} merged
 * @param {{ name?: string, type?: string, servingG?: number, key?: string }} whole
 * @param {Record<string, number>} nutrition
 * @param {'whole_food_db' | 'usda'} source
 * @param {string[]} sources
 */
export function applyWholeFoodNutrition(merged, whole, nutrition, source, sources) {
  merged.nutrition = { per: '100g', ...nutrition };
  merged.nova_group = 1;
  merged.isWholeFoodReference = true;
  merged.wholeFoodName = whole.name;
  merged.wholeFoodType = whole.type;
  merged.wholeFoodKey = whole.key;
  merged.servingG = whole.servingG;
  // Reuse the estimated path so UI / confidence treat this as non-label data.
  merged.nutritionInferred = true;
  merged.wholeFoodNutritionSource = source;
  if (!merged.ingredientsText || merged.ingredientsText.length < 3) {
    merged.ingredientsText = whole.name || '';
  }
  if (sources && !sources.includes(source)) sources.push(source);
}

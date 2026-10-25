/**
 * Local Open Food Facts index: Indian packaged foods with a completed nutrition
 * table (data/off-india.json.gz, built by scripts/build-off-india-index.mjs),
 * matched by barcode or by brand + product name. Listing pages almost never
 * show nutrition, and Open Food Facts' search API is too rate-limited to call
 * for every card, so matching runs locally.
 *
 * Data © Open Food Facts contributors, ODbL 1.0.
 */
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { gunzipSync } from 'zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_FILE = process.env.OFF_INDEX_FILE || join(__dirname, '..', 'data', 'off-india.json.gz');

/**
 * A name match must cover nearly all of the Open Food Facts name (weighted by
 * how distinctive each word is within the brand)…
 */
const MIN_NAME_COVERAGE = 0.8;
/**
 * …and explain most of the listing's product name — the title before its first
 * "|", "," or "(" (Amazon puts marketing after those) — so "Pintola Fruit & Nut
 * Muesli" never gets "Pintola High Protein Peanut Butter" from words in its tail.
 */
const MIN_TITLE_COVERAGE = 0.6;
/** Runner-up this close with different nutrition = ambiguous, no match. */
const AMBIGUITY_MARGIN = 0.1;
/**
 * Entries whose energy is this far off the median of products named with the
 * same category word ("chips") are usually per-serving numbers filed as per
 * 100 g (chips at 100 kcal).
 */
const MAX_ENERGY_DEVIATION = 0.5;
/** Category words need this many products before their median is trusted. */
const MIN_PRODUCTS_FOR_MEDIAN = 3;

/**
 * @typedef {{
 *   code: string, name: string, brands: string, quantity: string,
 *   nutrition: Record<string, number>, nutriscore: string | null, nova: number | null,
 *   ingredients: string | null, tokens: string[], brandKeys: string[], brandTokens: Set<string>,
 * }} OffEntry
 * @typedef {{ entry: OffEntry, matchedBy: 'barcode' | 'name', score: number }} OffMatch
 */

/** Words that never identify a product. */
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'the', 'of', 'with', 'for', 'in', 'on', 'by', 'from', 'to', 'pack', 'pouch',
  'box', 'jar', 'bottle', 'net', 'wt', 'weight', 'size', 'new', 'value', 'family', 'mega',
  'pc', 'piece', 'each', 'x', 'india', 'indian', 'product', 'brand', 'may', 'vary',
]);
/**
 * Category words: they say what kind of product it is, not which one. A name
 * made only of them ("Namkeen", "Chocolate") is too vague to match, and they
 * count little when comparing names.
 */
const GENERIC_WORDS = new Set([
  'namkeen', 'snack', 'chip', 'crisp', 'biscuit', 'cookie', 'chocolate', 'bar', 'noodle',
  'cereal', 'muesli', 'granola', 'drink', 'beverage', 'juice', 'mixture', 'sweet', 'candy', 'toffee', 'wafer',
  'pasta', 'sauce', 'ketchup', 'spread', 'powder', 'flavour', 'flavor', 'flavoured', 'flavored',
  'taste', 'food',
]);
const GENERIC_WEIGHT = 0.3;
/**
 * Variant words whose nutrition differs a lot. They can weigh little within a
 * brand ("milk" is in most Amul names), so they are checked outright: a "dark"
 * listing never takes a "milk" table, and sugar-free must agree both ways.
 */
const CHOCOLATE_TYPES = ['dark', 'milk', 'white'];
const SUGAR_FREE = /\b(?:sugar ?free|no (?:added )?sugar|0 (?:added )?sugar|zero (?:added )?sugar|unsweetened)\b/;
const QUANTITY_TOKEN = /^\d+(?:\.\d+)?(?:g|gm|gms|gram|grams|kg|kgs|ml|l|ltr|litre|liter|pc|pcs|x)?$/;
/** Spellings Indian listings vary between. */
const SPELLING = new Map([
  ['bhujiya', 'bhujia'],
  ['namkin', 'namkeen'],
  ['aaloo', 'aloo'],
  ['alu', 'aloo'],
  ['biskut', 'biscuit'],
  ['cookies', 'cookie'],
]);

/** @param {unknown} text */
export function normalizeText(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’`´]/g, '') // Haldiram's → haldirams, Lay's → lays
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** @param {string} token */
function canonicalToken(token) {
  const spelled = SPELLING.get(token) || token;
  // Plurals: "chips" ≈ "chip", "angles" ≈ "angle".
  return spelled.length > 4 && spelled.endsWith('s') && !spelled.endsWith('ss')
    ? spelled.slice(0, -1)
    : spelled;
}

/** @param {unknown} text */
export function productTokens(text) {
  return normalizeText(text)
    .split(' ')
    .filter((t) => t && !QUANTITY_TOKEN.test(t))
    .map(canonicalToken)
    .filter((t) => !STOP_WORDS.has(t));
}

/** @param {unknown} brand "Haldiram's" → "haldirams" */
export function brandKey(brand) {
  return normalizeText(brand).replace(/ /g, '');
}

/**
 * EAN-13 form of a barcode (UPC-A gets its leading zero), or null.
 * @param {unknown} code
 */
export function normalizeBarcode(code) {
  const digits = String(code ?? '').replace(/\D/g, '');
  if (digits.length === 12) return `0${digits}`;
  if (digits.length === 14 && digits.startsWith('0')) return digits.slice(1);
  return digits.length === 8 || digits.length === 13 ? digits : null;
}

/**
 * @typedef {{
 *   version: string | null,
 *   byCode: Map<string, OffEntry>,
 *   byBrand: Map<string, OffEntry[]>,
 *   typicalKcal: Map<string, number>,
 * }} OffIndex
 * typicalKcal: median energy of the products named with each category word.
 */

/** @type {OffIndex | null} */
let loaded = null;

/**
 * @param {{ fields: string[], products: unknown[][], version?: string }} data
 */
export function buildIndex(data) {
  const at = Object.fromEntries((data.fields || []).map((f, i) => [f, i]));
  /** @type {Map<string, OffEntry>} */
  const byCode = new Map();
  /** @type {Map<string, OffEntry[]>} */
  const byBrand = new Map();
  for (const row of data.products || []) {
    const value = (field) => row[at[field]] ?? null;
    /** @type {Record<string, number>} */
    const nutrition = { per: '100g' };
    for (const key of ['energy_kcal', 'protein_g', 'carbs_g', 'sugar_g', 'fat_g', 'saturated_fat_g', 'fiber_g', 'salt_g']) {
      if (value(key) != null) nutrition[key] = Number(value(key));
    }
    const brands = String(value('brands') || '');
    const brandKeys = [...new Set(brands.split(',').map(brandKey).filter((k) => k.length >= 2))];
    const brandTokens = new Set(brands.split(',').flatMap(productTokens));
    /** @type {OffEntry} */
    const entry = {
      code: String(value('code')),
      name: String(value('name') || ''),
      brands,
      quantity: String(value('quantity') || ''),
      nutrition,
      nutriscore: value('nutriscore_grade'),
      nova: value('nova_group'),
      ingredients: value('ingredients'),
      // The brand is matched separately; its words in the name prove nothing.
      tokens: [...new Set(productTokens(value('name')).filter((t) => !brandTokens.has(t)))],
      brandKeys,
      brandTokens,
    };
    const code = normalizeBarcode(entry.code);
    if (code) byCode.set(code, entry);
    for (const key of brandKeys) {
      if (!byBrand.has(key)) byBrand.set(key, []);
      byBrand.get(key).push(entry);
    }
  }
  /** @type {Map<string, number[]>} */
  const energies = new Map();
  for (const entry of byCode.values()) {
    if (entry.nutrition.energy_kcal == null) continue;
    for (const word of entry.tokens.filter((t) => GENERIC_WORDS.has(t))) {
      if (!energies.has(word)) energies.set(word, []);
      energies.get(word).push(entry.nutrition.energy_kcal);
    }
  }
  /** @type {Map<string, number>} */
  const typicalKcal = new Map();
  for (const [word, values] of energies) {
    if (values.length < MIN_PRODUCTS_FOR_MEDIAN) continue;
    values.sort((a, b) => a - b);
    typicalKcal.set(word, values[Math.floor(values.length / 2)]);
  }
  return { version: data.version || null, byCode, byBrand, typicalKcal };
}

function load() {
  if (loaded) return loaded;
  loaded = { version: null, byCode: new Map(), byBrand: new Map(), typicalKcal: new Map() };
  if (!existsSync(INDEX_FILE)) {
    console.warn('[EcoHealth] Open Food Facts index missing — run npm run build:off-index');
    return loaded;
  }
  try {
    loaded = buildIndex(JSON.parse(gunzipSync(readFileSync(INDEX_FILE)).toString('utf8')));
    console.info(`[EcoHealth] Open Food Facts index: ${loaded.byCode.size} products (${loaded.version})`);
  } catch (e) {
    console.warn('[EcoHealth] Open Food Facts index unreadable:', e.message);
  }
  return loaded;
}

/** Build date of the loaded index (part of result cache keys), or null. */
export function offIndexVersion() {
  return load().version;
}

/**
 * @param {unknown} code
 * @param {OffIndex} [index]
 * @returns {OffMatch | null}
 */
export function matchByBarcode(code, index = load()) {
  const key = normalizeBarcode(code);
  const entry = key ? index.byCode.get(key) : undefined;
  return entry ? { entry, matchedBy: 'barcode', score: 1 } : null;
}

/**
 * Brand keys a listing might be filed under: its brand line, and the title's
 * first one to three words run together ("Too Yumm" → "tooyumm").
 * @param {string} title
 * @param {string | undefined} brand
 */
function candidateBrandKeys(title, brand) {
  const keys = new Set();
  const add = (key) => {
    if (key.length < 2) return;
    keys.add(key);
    // "Haldirams" listing vs "Haldiram" brand on Open Food Facts.
    if (key.length > 4 && key.endsWith('s')) keys.add(key.slice(0, -1));
  };
  if (brand) add(brandKey(brand));
  const words = normalizeText(title).split(' ').filter(Boolean);
  for (let n = 1; n <= Math.min(3, words.length); n++) add(words.slice(0, n).join(''));
  return [...keys];
}

/**
 * @param {OffEntry} a
 * @param {OffEntry} b
 */
function sameNutrition(a, b) {
  const close = (key, tolerance) => {
    const x = a.nutrition[key];
    const y = b.nutrition[key];
    if (x == null || y == null) return true;
    return Math.abs(x - y) <= Math.max(tolerance * Math.max(x, y), 1);
  };
  return close('energy_kcal', 0.08) && close('fat_g', 0.15) && close('sugar_g', 0.25) && close('salt_g', 0.3);
}

/**
 * Open Food Facts product for a listing, by brand + name. Every word of the
 * Open Food Facts name (bar the brand) must be in the title, and the
 * listing's product name (the title before its first "|", "," or "(") must be
 * mostly explained by that name — so "Lay's Magic Masala" never gets the
 * "Lay's Classic Salted" table. Vague names, combos, implausible energy and
 * near-ties with different nutrition match nothing.
 * @param {{ title?: string, brand?: string }} listing
 * @param {OffIndex} [index]
 * @returns {OffMatch | null}
 */
export function matchByName({ title = '', brand }, index = load()) {
  if (!title || /\b(?:combo|assorted|variety|gift\s+(?:box|pack|hamper))\b/i.test(title)) return null;

  /** @type {Set<OffEntry>} */
  const candidates = new Set();
  for (const key of candidateBrandKeys(title, brand)) {
    for (const entry of index.byBrand.get(key) || []) candidates.add(entry);
  }
  if (!candidates.size) return null;

  // Words count by how distinctive they are within the brand's range; a word
  // the brand never uses (a flavour it has no entry for) counts fully.
  /** @type {Map<string, number>} */
  const df = new Map();
  for (const entry of candidates) {
    for (const t of entry.tokens) df.set(t, (df.get(t) || 0) + 1);
  }
  const weight = (t) =>
    GENERIC_WORDS.has(t) ? GENERIC_WEIGHT : Math.log(1 + candidates.size / (df.get(t) || 1));
  const titleTokens = new Set(productTokens(title));
  const listingBrandTokens = new Set(productTokens(brand));
  const head = String(title).split(/[|,([]/)[0];
  const headTokens = [...new Set(productTokens(head))].filter((t) => !listingBrandTokens.has(t));
  const headText = normalizeText(head);
  const chocolateTypes = (text) => CHOCOLATE_TYPES.filter((w) => new RegExp(`\\b${w}\\b`).test(text));
  const listingTypes = chocolateTypes(headText);
  const listingSugarFree = SUGAR_FREE.test(headText);

  /** @type {Array<{ entry: OffEntry, score: number }>} */
  const scored = [];
  for (const entry of candidates) {
    if (!entry.tokens.some((t) => !GENERIC_WORDS.has(t))) continue;
    const entryText = normalizeText(entry.name);
    const entryTypes = chocolateTypes(entryText);
    if (listingTypes.length && entryTypes.length && !entryTypes.some((t) => listingTypes.includes(t))) continue;
    if (SUGAR_FREE.test(entryText) !== listingSugarFree) continue;
    const kcal = entry.nutrition.energy_kcal;
    const typical = entry.tokens.map((t) => index.typicalKcal.get(t)).filter((v) => v != null);
    if (kcal != null && typical.some((v) => Math.abs(kcal - v) > MAX_ENERGY_DEVIATION * v)) continue;
    const total = entry.tokens.reduce((s, t) => s + weight(t), 0);
    const found = entry.tokens.filter((t) => titleTokens.has(t)).reduce((s, t) => s + weight(t), 0);
    const nameCoverage = found / total;
    const head = headTokens.filter((t) => !entry.brandTokens.has(t));
    const headWeight = head.reduce((s, t) => s + weight(t), 0);
    const explained = head.filter((t) => entry.tokens.includes(t)).reduce((s, t) => s + weight(t), 0);
    const titleCoverage = headWeight ? explained / headWeight : 1;
    if (nameCoverage >= MIN_NAME_COVERAGE && titleCoverage >= MIN_TITLE_COVERAGE) {
      scored.push({ entry, score: (nameCoverage + titleCoverage) / 2 });
    }
  }
  if (!scored.length) return null;
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Object.keys(b.entry.nutrition).length - Object.keys(a.entry.nutrition).length
  );
  const [best, runnerUp] = scored;
  if (runnerUp && best.score - runnerUp.score < AMBIGUITY_MARGIN && !sameNutrition(best.entry, runnerUp.entry)) {
    return null;
  }
  return { entry: best.entry, matchedBy: 'name', score: Math.round(best.score * 100) / 100 };
}

/**
 * Open Food Facts product object (the shape mergeProductData reads).
 * @param {OffEntry} entry
 */
export function offProductFromEntry(entry) {
  const n = entry.nutrition;
  return {
    code: entry.code,
    product_name: entry.name,
    brands: entry.brands,
    nutriscore_grade: entry.nutriscore || undefined,
    nova_group: entry.nova ?? undefined,
    ingredients_text: entry.ingredients || undefined,
    nutriments: {
      'energy-kcal_100g': n.energy_kcal,
      proteins_100g: n.protein_g,
      carbohydrates_100g: n.carbs_g,
      sugars_100g: n.sugar_g,
      fat_100g: n.fat_g,
      'saturated-fat_100g': n.saturated_fat_g,
      fiber_100g: n.fiber_g,
      salt_100g: n.salt_g,
    },
  };
}

import { isValidEan13 } from '../scoring/nutritionParse.js';
import { matchByBarcode, offProductFromEntry } from './offIndex.js';

const OFF_BASE = 'https://world.openfoodfacts.org/api/v2/product';

/**
 * @param {string} barcode
 * @returns {Promise<object | null>}
 */
/**
 * Try barcodes in order (EAN-13 first) until OFF returns a product.
 * @param {string[]} barcodes
 */
export async function fetchFirstByBarcodes(barcodes) {
  const input = (barcodes || []).filter((b) => /^\d{8,14}$/.test(b));
  const order = new Map(input.map((b, i) => [b, i]));
  const unique = [...new Set(input)].sort((a, b) => {
    const aValid = a.length === 13 && isValidEan13(a);
    const bValid = b.length === 13 && isValidEan13(b);
    if (aValid && !bValid) return -1;
    if (bValid && !aValid) return 1;
    if (a.startsWith('890') && !b.startsWith('890')) return -1;
    if (b.startsWith('890') && !a.startsWith('890')) return 1;
    if (a.length === 13 && b.length !== 13) return -1;
    if (b.length === 13 && a.length !== 13) return 1;
    // Preserve caller order (pack EANs are prepended before page text).
    return (order.get(a) ?? 0) - (order.get(b) ?? 0);
  });
  for (const barcode of unique) {
    // The local index (Indian products with a full nutrition table) answers
    // without a network call; the live API covers everything else.
    const local = matchByBarcode(barcode);
    if (local) return { product: offProductFromEntry(local.entry), barcode, matchedBy: 'barcode' };
    const product = await fetchByBarcode(barcode);
    if (product) return { product, barcode, matchedBy: 'barcode' };
  }
  return null;
}

/** Only the fields the scorer reads — full OFF records run to hundreds of KB. */
const OFF_FIELDS = [
  'product_name',
  'nutriments',
  'nutriscore_grade',
  'nutrition_grades',
  'ecoscore_grade',
  'nova_group',
  'ingredients_text',
  'ingredients_text_en',
].join(',');

/**
 * Barcode lookups are memoized — OFF data is the same for every user, so it is
 * safe to share: a product for 12 h, "not in OFF" for 1 h. Network failures are
 * not remembered. Concurrent lookups of one barcode share a single request.
 */
const HIT_TTL_MS = 12 * 60 * 60 * 1000;
const MISS_TTL_MS = 60 * 60 * 1000;
const MAX_MEMO_ENTRIES = 5000;
/** @type {Map<string, { product: object | null, at: number }>} */
const memo = new Map();
/** @type {Map<string, Promise<{ product: object | null, definitive: boolean }>>} */
const inFlight = new Map();

export async function fetchByBarcode(barcode) {
  if (!barcode || !/^\d{8,14}$/.test(barcode)) return null;

  const known = memo.get(barcode);
  if (known && Date.now() - known.at < (known.product ? HIT_TTL_MS : MISS_TTL_MS)) {
    return known.product;
  }
  let pending = inFlight.get(barcode);
  if (!pending) {
    pending = requestProduct(barcode).finally(() => inFlight.delete(barcode));
    inFlight.set(barcode, pending);
  }
  const { product, definitive } = await pending;
  if (definitive) {
    memo.delete(barcode);
    memo.set(barcode, { product, at: Date.now() });
    if (memo.size > MAX_MEMO_ENTRIES) memo.delete(memo.keys().next().value);
  }
  return product;
}

/**
 * @param {string} barcode
 * @returns {Promise<{ product: object | null, definitive: boolean }>}
 */
async function requestProduct(barcode) {
  const url = `${OFF_BASE}/${barcode}.json?fields=${OFF_FIELDS}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'EcoHealthLens/1.0 (educational MVP)' },
    });
    if (res.status === 404) return { product: null, definitive: true };
    if (!res.ok) return { product: null, definitive: false };
    const data = await res.json();
    if (data.status !== 1 || !data.product) return { product: null, definitive: true };
    return { product: data.product, definitive: true };
  } catch {
    return { product: null, definitive: false };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * @param {object} product OFF product object
 */
export function mapOffToEnrichment(product) {
  const n = product.nutriments || {};
  return {
    nutriscore_grade: product.nutriscore_grade || product.nutrition_grades,
    ecoscore_grade: product.ecoscore_grade,
    nova_group: product.nova_group,
    ingredientsText: product.ingredients_text || product.ingredients_text_en,
    nutrition: {
      per: '100g',
      protein_g: n.proteins_100g ?? n.proteins,
      carbs_g: n.carbohydrates_100g ?? n.carbohydrates,
      fat_g: n.fat_100g ?? n.fat,
      saturated_fat_g: n['saturated-fat_100g'] ?? n['saturated-fat'],
      fiber_g: n.fiber_100g ?? n.fiber,
      sugar_g: n.sugars_100g ?? n.sugars,
      salt_g: n.salt_100g ?? n.salt,
      energy_kcal: n['energy-kcal_100g'] ?? n['energy-kcal'],
    },
    offProductName: product.product_name,
  };
}

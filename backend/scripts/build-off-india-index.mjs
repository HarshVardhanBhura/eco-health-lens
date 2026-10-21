/**
 * Builds data/off-india.json.gz — Open Food Facts products sold in India with
 * nutrition values — so listing pages can be matched to real label values by
 * barcode or by brand + name, with no network call at request time.
 *
 * Sources (first argument):
 *  - export (default): streams Open Food Facts' full data export (~1.5 GB
 *    gzip, refreshed daily) once and keeps products sold in India or carrying
 *    an Indian (890) barcode. Complete and unthrottled; nothing is written to
 *    disk but the index.
 *  - api: the main API, ~11k products with a completed nutrition table, but
 *    limited to 10 searches a minute and often answering 503 under load, so a
 *    crawl can take hours. Pages are kept in the OS temp folder: a rerun resumes
 *    and only retries the pages that failed. Merged with `search`.
 *  - search: search.openfoodfacts.org alone, ~2 minutes, but its index carries
 *    nutrition for only ~3.5k Indian products, without ingredient lists.
 * A failed or partial download never replaces the current index.
 *
 * Data © Open Food Facts contributors, Open Database License (ODbL 1.0):
 * https://world.openfoodfacts.org/terms-of-use
 *
 * Usage: node scripts/build-off-india-index.mjs [export | api | search]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createGunzip, gzipSync } from 'node:zlib';
import { assessNutritionCoherence } from '../scoring/nutritionParse.js';

const OUT_FILE =
  process.env.OFF_INDEX_FILE || join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'off-india.json.gz');
const PAGE_DIR = join(tmpdir(), 'ecohealth-off-india-pages');
const SOURCE = process.argv[2] || 'export';
const EXPORT_URL =
  process.env.OFF_EXPORT_URL || 'https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz';
/** Abort the export download when no data has arrived for this long. */
const EXPORT_STALL_MS = 2 * 60_000;
const PAGE_SIZE = 100;
const MAX_ATTEMPTS = 6;
const FIELDS = [
  'code',
  'product_name',
  'product_name_en',
  'brands',
  'quantity',
  'nutriments',
  'nutriscore_grade',
  'nova_group',
  'ingredients_text',
  'ingredients_text_en',
].join(',');
const headers = { 'User-Agent': 'EcoHealthLens/1.0 (nutrition index build)' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SOURCES = {
  search: {
    spacingMs: 1500,
    url: (page) =>
      `https://search.openfoodfacts.org/search?q=${encodeURIComponent(
        'countries_tags:"en:india" AND nutriments.energy-kcal_100g:*'
      )}&fields=${FIELDS}&page_size=${PAGE_SIZE}&page=${page}`,
    products: (data) => data.hits,
    pages: (data) => data.page_count,
  },
  api: {
    // 10 searches a minute.
    spacingMs: 6500,
    url: (page) =>
      'https://world.openfoodfacts.org/api/v2/search?countries_tags=en:india' +
      // Creation date keeps page boundaries stable during a long crawl (the
      // default, popularity, shifts as products get scanned).
      '&states_tags=en:nutrition-facts-completed&sort_by=created_t' +
      `&fields=${FIELDS}&page_size=${PAGE_SIZE}&page=${page}`,
    products: (data) => data.products,
    pages: (data) => Math.ceil(data.count / PAGE_SIZE),
  },
};

/**
 * One page from a source, from the page cache when already downloaded.
 * @param {keyof SOURCES} name
 * @param {number} page
 * @returns {Promise<any | null>} null after repeated failures
 */
async function fetchPage(name, page) {
  const source = SOURCES[name];
  const file = join(PAGE_DIR, name === 'api' ? `page-${page}.json` : `${name}-page-${page}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await sleep(attempt === 1 ? source.spacingMs : 15_000 * attempt);
    try {
      const res = await fetch(source.url(page), { headers, signal: AbortSignal.timeout(60_000) });
      if (res.ok) {
        const data = await res.json();
        writeFileSync(file, JSON.stringify(data));
        return data;
      }
      console.warn(`${name} page ${page}: HTTP ${res.status} (attempt ${attempt})`);
    } catch (e) {
      console.warn(`${name} page ${page}: ${e.message} (attempt ${attempt})`);
    }
  }
  return null;
}

/**
 * Every product a source offers; pages that kept failing are reported.
 * @param {keyof SOURCES} name
 */
async function crawl(name) {
  const first = await fetchPage(name, 1);
  if (!first) return { products: [], missing: ['all'] };
  const pages = SOURCES[name].pages(first);
  const products = [...(SOURCES[name].products(first) || [])];
  const missing = [];
  for (let page = 2; page <= pages; page++) {
    const data = await fetchPage(name, page);
    if (data) products.push(...(SOURCES[name].products(data) || []));
    else missing.push(page);
    if (page % 10 === 0) console.log(`${name}: page ${page}/${pages}`);
  }
  return { products, missing };
}

/** @param {unknown} v */
function num(v) {
  const n = Number(v);
  return v == null || v === '' || !Number.isFinite(n) ? null : Math.round(n * 100) / 100;
}

/** Export columns read into a product (the export has 200+). */
const EXPORT_FIELDS = ['code', 'product_name', 'brands', 'quantity', 'nutriscore_grade', 'nova_group', 'ingredients_text'];
const EXPORT_NUTRIMENTS = [
  'energy-kcal_100g',
  'energy-kj_100g',
  'energy_100g',
  'proteins_100g',
  'carbohydrates_100g',
  'sugars_100g',
  'fat_100g',
  'saturated-fat_100g',
  'fiber_100g',
  'salt_100g',
  'sodium_100g',
];

/**
 * Stream the full export once (tab-separated, one product per line) and hand
 * each product sold in India, or with an Indian (890) barcode, to `keep`.
 * Throws if the download fails, stalls or ends early.
 * @param {(product: object) => void} keep
 */
async function streamExport(keep) {
  const controller = new AbortController();
  const res = await fetch(EXPORT_URL, { headers, signal: controller.signal });
  if (!res.ok || !res.body) throw new Error(`export: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const modified = res.headers.get('last-modified');

  let received = 0;
  let lastData = Date.now();
  let nextReport = 0.1;
  const download = Readable.fromWeb(res.body);
  download.on('data', (chunk) => {
    received += chunk.length;
    lastData = Date.now();
    if (total && received / total >= nextReport) {
      console.log(`export: ${Math.round((received / total) * 100)}% of ${(total / 1e9).toFixed(2)} GB`);
      nextReport += 0.1;
    }
  });
  const watchdog = setInterval(() => {
    if (Date.now() - lastData > EXPORT_STALL_MS) controller.abort(new Error('export download stalled'));
  }, 10_000);
  const text = createGunzip();
  download.on('error', (e) => text.destroy(e));
  download.pipe(text);
  text.setEncoding('utf8');

  /** @type {Record<string, number>} */
  let at = {};
  let columns = 0;
  let indian = 0;
  let malformed = 0;
  const handle = (line) => {
    if (!columns) {
      const header = line.split('\t');
      columns = header.length;
      at = Object.fromEntries(header.map((name, i) => [name, i]));
      return;
    }
    // Cheap test before splitting ~4M lines: an Indian barcode or India listed.
    if (!line.startsWith('890') && !line.includes('en:india')) return;
    const cells = line.split('\t');
    if (cells.length !== columns) {
      malformed++;
      return;
    }
    if (!cells[at.code].startsWith('890') && !(cells[at.countries_tags] || '').split(',').includes('en:india')) return;
    indian++;
    const get = (name) => cells[at[name]] ?? '';
    keep({
      ...Object.fromEntries(EXPORT_FIELDS.map((name) => [name, get(name)])),
      nutriments: Object.fromEntries(EXPORT_NUTRIMENTS.map((name) => [name, get(name)])),
    });
  };

  let rest = '';
  try {
    for await (const chunk of text) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) handle(line.endsWith('\r') ? line.slice(0, -1) : line);
    }
    if (rest) handle(rest);
  } finally {
    clearInterval(watchdog);
  }
  if (total && received < total) throw new Error(`export ended early (${received} of ${total} bytes)`);
  return { indian, malformed, version: modified ? new Date(modified).toISOString().slice(0, 10) : null };
}

/**
 * One compact row per product; null when the nutrition table isn't usable.
 * Rows without a brand or name still serve barcode lookups.
 * @param {any} p Open Food Facts product
 */
function toRow(p) {
  const code = String(p.code || '').replace(/\D/g, '');
  const name = String(p.product_name_en || p.product_name || '').replace(/\s+/g, ' ').trim();
  // The search service returns brands as a list of tags.
  const brands = (Array.isArray(p.brands) ? p.brands.join(', ') : String(p.brands || '')).replace(/\s+/g, ' ').trim();
  if (code.length < 8) return null;

  const n = p.nutriments || {};
  const kcal =
    num(n['energy-kcal_100g']) ??
    (num(n['energy-kj_100g']) != null ? num(n['energy-kj_100g'] / 4.184) : null) ??
    (num(n.energy_100g) != null ? num(n.energy_100g / 4.184) : null);
  const nutrition = {
    energy_kcal: kcal,
    protein_g: num(n.proteins_100g),
    carbs_g: num(n.carbohydrates_100g),
    sugar_g: num(n.sugars_100g),
    fat_g: num(n.fat_100g),
    saturated_fat_g: num(n['saturated-fat_100g']),
    fiber_g: num(n.fiber_100g),
    salt_g: num(n.salt_100g) ?? (num(n.sodium_100g) != null ? num(n.sodium_100g * 2.5) : null),
  };
  const core =
    nutrition.energy_kcal != null &&
    nutrition.fat_g != null &&
    nutrition.protein_g != null &&
    (nutrition.carbs_g != null || nutrition.sugar_g != null);
  if (!core || !assessNutritionCoherence(nutrition).valid) return null;

  const ingredients = String(p.ingredients_text_en || p.ingredients_text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
  return [
    code,
    name.slice(0, 160),
    brands.slice(0, 120),
    String(p.quantity || '').slice(0, 40),
    nutrition.energy_kcal,
    nutrition.protein_g,
    nutrition.carbs_g,
    nutrition.sugar_g,
    nutrition.fat_g,
    nutrition.saturated_fat_g,
    nutrition.fiber_g,
    nutrition.salt_g,
    /^[a-e]$/i.test(p.nutriscore_grade || '') ? p.nutriscore_grade.toLowerCase() : null,
    Number(p.nova_group) >= 1 && Number(p.nova_group) <= 4 ? Number(p.nova_group) : null,
    ingredients || null,
  ];
}

/** @type {Map<string, unknown[]>} */
const rows = new Map();
const report = [];
let version = new Date().toISOString().slice(0, 10);
/** @param {object} product */
const keep = (product) => {
  const row = toRow(product);
  if (row) rows.set(/** @type {string} */ (row[0]), row);
  return Boolean(row);
};

if (SOURCE === 'export') {
  try {
    const result = await streamExport(keep);
    version = result.version || version;
    report.push(`export: ${rows.size} usable of ${result.indian} Indian products (${result.malformed} malformed lines skipped)`);
  } catch (e) {
    console.error(`export failed: ${e.message} — index left unchanged`);
    process.exit(1);
  }
} else if (SOURCE === 'api' || SOURCE === 'search') {
  mkdirSync(PAGE_DIR, { recursive: true });
  // The main API runs last: its rows (with display brand names) win on overlap.
  for (const name of SOURCE === 'search' ? ['search'] : ['search', 'api']) {
    const { products, missing } = await crawl(/** @type {keyof SOURCES} */ (name));
    const usable = products.filter(keep).length;
    report.push(`${name}: ${usable} usable of ${products.length}${missing.length ? `, pages missing: ${missing.join(' ')}` : ''}`);
  }
} else {
  console.error(`Unknown source "${SOURCE}" — use export, api or search.`);
  process.exit(1);
}

const index = {
  version,
  source: 'Open Food Facts (https://world.openfoodfacts.org), products sold in India',
  license: 'ODbL 1.0 — © Open Food Facts contributors',
  fields: [
    'code', 'name', 'brands', 'quantity', 'energy_kcal', 'protein_g', 'carbs_g', 'sugar_g',
    'fat_g', 'saturated_fat_g', 'fiber_g', 'salt_g', 'nutriscore_grade', 'nova_group', 'ingredients',
  ],
  products: [...rows.values()],
};
writeFileSync(OUT_FILE, gzipSync(JSON.stringify(index), { level: 9 }));
console.log(report.join('\n'));
console.log(`wrote ${rows.size} products to ${OUT_FILE}`);
if (report.some((line) => line.includes('missing'))) {
  console.log('Some pages failed (Open Food Facts was busy) — run again later to fill them in.');
}

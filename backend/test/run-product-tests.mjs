/**
 * Product regression suite.
 *
 * Every fixture in test/fixtures/*.json describes one real product with:
 *  - ocrSamples:  stored OCR text + expected parsed nutrition (offline, fast)
 *  - liveImages:  real Amazon gallery URLs for barcode + nutrition slides
 *  - liveExpected: barcode / OFF-match / nutrition assertions for the live tier
 *
 * Usage:
 *   npm test                  offline tier only (runs in <2s, no network)
 *   npm run test:live         also downloads images and runs zxing + OCR
 */
import './setup-env.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assessNutritionCoherence,
  isConfidentLabelNutrition,
  normalizeOcrText,
  parseBestNutritionBlock,
  parseNutritionTable,
} from '../scoring/nutritionParse.js';
import {
  computeNutriScore,
  estimateFruitVegLegumePercent,
  hasNonNutritiveSweeteners,
  nutriScoreCategory,
  nutritionScoreFromNutriScore,
} from '../scoring/nutriScore.js';
import { scoreAdditives, splitIngredients } from '../scoring/ingredients.js';
import { buildMultiVariantAnalysis } from '../scoring/variants.js';
import {
  OcrTimeoutError,
  recognizeRaced,
  scoreLabelOcrText,
  selectBestLabelCandidate,
} from '../services/labelOcr.js';
import { createMemoizedOcrWorker, createOcrMemo } from '../services/ocrMemo.js';
import { mergeProductData } from '../services/merge.js';
import { extractFromBrowserReads, isAllowedImageUrl, pickResultBarcode } from '../services/imageOcr.js';
import { BROWSER_OCR_ENGINE, parseBrowserLabelReads } from '../services/browserLabelReads.js';
import { cacheKey, setCached } from '../services/cache.js';
import { createOcrLimiter } from '../services/ocrLimiter.js';
import { cgroupCpuShare, cgroupMemoryLimit } from '../services/ocrTiming.js';
import { linesFromBoxes, paddleOcrWanted, recognizeWithPaddle } from '../services/paddleOcr.js';
import { detectProduce } from '../scoring/produce.js';
import { matchByBarcode, matchByName, normalizeBarcode } from '../services/offIndex.js';
import { readGalleryLabel, sharedLabelKey, galleryImageIds } from '../services/sharedLabels.js';
import { analyzeBatch, analyzeProduct, getAnalysisJob, submitAnalysisJob } from '../routes/analyze.js';
import { corsHeaders, isAllowedOrigin } from '../httpPolicy.js';
import { buildEcoScore } from '../scoring/eco.js';
import { scoreMaterials } from '../scoring/materials.js';
import {
  detectCategoryHealth,
  applyCategoryHealthNutrition,
} from '../scoring/categoryHealth.js';
import { buildHealthScore, isBeverageProduct } from '../scoring/health.js';
import { hasCoreNutritionForScore } from '../scoring/nutritionParse.js';
import { inferNutritionFromIngredients } from '../scoring/ingredientInference.js';
import { scoreProcessing } from '../scoring/health.js';

const LIVE = process.argv.includes('--live');
const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

let passed = 0;
let failed = 0;
/** @type {string[]} */
const failures = [];

/**
 * @param {string} context
 * @param {string} field
 * @param {number | null | undefined} actual
 * @param {[number, number] | { min?: number, max?: number }} expected
 */
function check(context, field, actual, expected) {
  let ok;
  let want;
  if (Array.isArray(expected)) {
    const [value, tolerance] = expected;
    want = `${value} ±${tolerance}`;
    ok = actual != null && Math.abs(actual - value) <= tolerance;
  } else {
    const parts = [];
    if (expected.min != null) parts.push(`>= ${expected.min}`);
    if (expected.max != null) parts.push(`<= ${expected.max}`);
    want = parts.join(' and ');
    ok =
      actual != null &&
      (expected.min == null || actual >= expected.min) &&
      (expected.max == null || actual <= expected.max);
  }
  if (ok) {
    passed++;
  } else {
    failed++;
    failures.push(`${context} — ${field}: got ${actual}, expected ${want}`);
  }
}

/**
 * Eco assertions for one listing: composition first, category estimate as fallback.
 * @param {string} context
 * @param {object} product
 */
function checkEcoExpectation(context, product) {
  const exp = product.expectedEco;
  const eco = buildEcoScore({
    title: product.title || product.name,
    category: product.category || '',
    materialsText: product.materialsText || '',
    ingredientsText: product.ingredientsText || '',
  });
  if (Boolean(eco.estimated) === Boolean(exp.estimated)) passed++;
  else {
    failed++;
    failures.push(
      `${context} / eco — estimated got ${eco.estimated}, expected ${exp.estimated}`
    );
  }
  if (Boolean(eco.insufficientData) === Boolean(exp.insufficientData)) passed++;
  else {
    failed++;
    failures.push(
      `${context} / eco — insufficientData got ${eco.insufficientData}, expected ${exp.insufficientData}`
    );
  }
  if (exp.categoryId) {
    if (eco.categoryId === exp.categoryId) passed++;
    else {
      failed++;
      failures.push(
        `${context} / eco — categoryId got ${eco.categoryId}, expected ${exp.categoryId}`
      );
    }
  }
  if (exp.total) {
    check(`${context} / eco`, 'total', eco.total, exp.total);
  }
}

/**
 * Health assertions for a food listing with no readable label: the category
 * estimate has to fill in macros so the score is publishable, not "no data".
 * @param {string} context
 * @param {object} product
 */
function checkHealthCategoryExpectation(context, product) {
  const exp = product.expectedHealthCategory;
  const merged = {
    title: product.title || product.name,
    category: product.category || '',
    ingredientsText: product.ingredientsText || '',
    nutrition: null,
    nutritionInferred: false,
  };
  const profile = detectCategoryHealth(merged);
  if (profile?.id === exp.id) passed++;
  else {
    failed++;
    failures.push(
      `${context} / health-category — id got ${profile?.id}, expected ${exp.id}`
    );
  }
  if (profile) applyCategoryHealthNutrition(merged, profile, []);
  const health = buildHealthScore(merged, scoreAdditives(merged.ingredientsText || ''));
  const hasCore = hasCoreNutritionForScore(merged.nutrition);
  // Mirror analyze.js: inferred category macros clear insufficientData.
  const insufficient = !hasCore && !merged.nutritionInferred;
  if (Boolean(merged.nutritionInferred) === Boolean(exp.estimated)) passed++;
  else {
    failed++;
    failures.push(
      `${context} / health-category — estimated got ${merged.nutritionInferred}, expected ${exp.estimated}`
    );
  }
  if (insufficient === Boolean(exp.insufficientData)) passed++;
  else {
    failed++;
    failures.push(
      `${context} / health-category — insufficientData got ${insufficient}, expected ${exp.insufficientData}`
    );
  }
  if (exp.total) {
    check(`${context} / health-category`, 'total', health.total, exp.total);
  }
}

/**
 * Fixtures with a `products` array cover one listing per product class instead
 * of one label per file — breadth across categories rather than OCR depth.
 * @param {object} fixture
 */
function runCategoryMatrix(fixture) {
  for (const product of fixture.products) {
    const before = failed;
    if (product.expectedEco) checkEcoExpectation(product.name, product);
    if (product.expectedHealthCategory) checkHealthCategoryExpectation(product.name, product);
    const status = failed === before ? 'ok  ' : 'FAIL';
    console.log(`      [${status}] ${product.name}`);
  }
}

const SAMPLE_PARSERS = {
  table: ['parseNutritionTable', parseNutritionTable],
  best: ['parseBestNutritionBlock', parseBestNutritionBlock],
};

/** @param {object} fixture */
async function runOcrSamples(fixture) {
  for (const sample of fixture.ocrSamples || []) {
    const context = `${fixture.name} / ${sample.label}`;
    for (const key of sample.parsers || ['table']) {
      const [parserName, parse] = SAMPLE_PARSERS[key];
      const where = sample.parsers ? `${context} [${key}]` : context;
      const parsed = parse(sample.text);
      const expected = Object.entries(sample.expected || {});
      if (!parsed && expected.length) {
        failed++;
        failures.push(`${where} — ${parserName} returned null`);
        continue;
      }
      for (const [field, want] of expected) {
        check(where, field, parsed[field], want);
      }
      // Rows the label OCR did not read must not get invented values.
      for (const field of sample.absent || []) {
        if (parsed?.[field] == null) passed++;
        else {
          failed++;
          failures.push(`${where} — ${field}: got ${parsed[field]}, expected no value`);
        }
      }
    }
    if (sample.labelAccepted === false) {
      const { merged } = await mergeProductData({ retailer: 'test', title: fixture.name }, null, {
        text: sample.text,
        sources: ['product_image_ocr'],
        ocrImageCount: 1,
      });
      if (!merged.nutrition?._fromImage) passed++;
      else {
        failed++;
        failures.push(
          `${context} — unverifiable read used as pack nutrition: ${JSON.stringify(merged.nutrition)}`
        );
      }
    }
  }

  if (fixture.ingredientsText && fixture.expectedAdditiveFlags) {
    const flags = scoreAdditives(fixture.ingredientsText).flags.map((f) => f.name);
    for (const expected of fixture.expectedAdditiveFlags) {
      if (flags.includes(expected)) passed++;
      else {
        failed++;
        failures.push(
          `${fixture.name} / ingredients — missing additive flag: ${expected}`
        );
      }
    }
  }

  if (fixture.expectedVariantCount != null && fixture.ocrSamples?.length) {
    const combined = fixture.ocrSamples.map((s) => s.text).join('\n');
    const multi = buildMultiVariantAnalysis(
      {
        title: fixture.name,
        ingredientsText: fixture.ingredientsText || '',
        nutrition: parseNutritionTable(fixture.ocrSamples[0].text),
      },
      combined,
      fixture.name
    );
    const count = multi?.variants?.length || 0;
    if (count === fixture.expectedVariantCount) passed++;
    else {
      failed++;
      failures.push(
        `${fixture.name} / variants — got ${count}, expected ${fixture.expectedVariantCount}`
      );
    }
  }

  if (fixture.expectedEco) checkEcoExpectation(fixture.name, fixture);

  if (fixture.expectedHealthCategory) checkHealthCategoryExpectation(fixture.name, fixture);
}

function runGenericOcrQualityTests() {
  const supported = {
    energy_kcal: 510,
    protein_g: 8,
    carbs_g: 54,
    fat_g: 29,
  };
  const unsupported = {
    energy_kcal: 360,
    protein_g: 8,
    carbs_g: 61,
    fat_g: 9,
  };
  const candidates = [
    {
      text: 'single plausible read',
      nutrition: unsupported,
      score: 300,
      fields: 4,
      rowEvidence: 4,
      hasEnergy: true,
      passKey: 'raw|6',
    },
    {
      text: 'repeated read one',
      nutrition: supported,
      score: 150,
      fields: 4,
      rowEvidence: 4,
      hasEnergy: true,
      passKey: 'soft|4',
    },
    {
      text: 'repeated read two',
      nutrition: { ...supported, energy_kcal: 514, carbs_g: 53.5 },
      score: 145,
      fields: 4,
      rowEvidence: 4,
      hasEnergy: true,
      passKey: 'contrast|6',
    },
  ];
  const winner = selectBestLabelCandidate(candidates);
  check('generic OCR consensus', 'energy_kcal', winner?.nutrition?.energy_kcal, [510, 10]);

  const structured = scoreLabelOcrText(
    'NUTRITION INFORMATION Per 100g\nEnergy 510 kcal\nProtein 8 g\nCarbohydrate 54 g\nTotal Fat 29 g'
  );
  const floating = scoreLabelOcrText(
    'NUTRITION INFORMATION Per 100g\nEnergy\nProtein\nCarbohydrate\nTotal Fat\n510 8 54 29'
  );
  if (structured.score > floating.score && structured.rowEvidence >= 4) passed++;
  else {
    failed++;
    failures.push(
      `generic OCR row evidence — structured=${structured.score}/${structured.rowEvidence}, floating=${floating.score}/${floating.rowEvidence}`
    );
  }

  const impossible = assessNutritionCoherence({
    energy_kcal: 420,
    protein_g: 12,
    carbs_g: 45,
    fat_g: 18,
    sugar_g: 52,
    saturated_fat_g: 22,
  });
  if (!impossible.valid && impossible.reasons.length >= 2) passed++;
  else {
    failed++;
    failures.push('generic nutrition coherence — impossible subset relationships accepted');
  }
}

/** Server-side image fetches must stay on Amazon's CDN (client sends the URLs). */
function runImageHostAllowlistTests() {
  const allowed = [
    'https://m.media-amazon.com/images/I/71FNW0GeB0L._UX1500_.jpg',
    'https://images-eu.ssl-images-amazon.com/images/I/41abcdEFgh.jpg',
  ];
  const blocked = [
    'http://m.media-amazon.com/images/I/71FNW0GeB0L._UX1500_.jpg',
    'http://169.254.169.254/latest/meta-data/',
    'https://127.0.0.1/images/I/71FNW0GeB0L._UX1500_.jpg',
    'https://m.media-amazon.com.evil.example/images/I/x.jpg',
    'https://m.media-amazon.com@evil.example/images/I/x.jpg',
    'https://m.media-amazon.com:8443/images/I/x.jpg',
    'https://evil.example/?next=https://m.media-amazon.com/',
    'file:///etc/passwd',
    'not a url',
  ];
  for (const url of allowed) {
    if (isAllowedImageUrl(url)) passed++;
    else {
      failed++;
      failures.push(`image host allowlist — rejected Amazon CDN URL ${url}`);
    }
  }
  for (const url of blocked) {
    if (!isAllowedImageUrl(url)) passed++;
    else {
      failed++;
      failures.push(`image host allowlist — allowed ${url}`);
    }
  }
}

/** OCR result barcode: label text first, else the one barcode the flavour blocks share. */
function runResultBarcodeTests() {
  const cases = [
    ['label-text barcode wins', pickResultBarcode(new Set(['8901725121211']), [{ barcode: '8901725121228' }]), '8901725121211'],
    ['single block barcode when the text has none', pickResultBarcode(new Set(), [{ barcode: '8901725121211' }, { barcode: null }]), '8901725121211'],
    ['conflicting block barcodes give none', pickResultBarcode(new Set(), [{ barcode: '8901725121211' }, { barcode: '8901725121228' }]), null],
  ];
  for (const [label, actual, expected] of cases) {
    if (actual === expected) passed++;
    else {
      failed++;
      failures.push(`result barcode — ${label}: got ${actual}, expected ${expected}`);
    }
  }
}

/** One client's page data must never be served from cache to another client. */
function runCacheKeyTests() {
  const base = {
    retailer: 'amazon_in',
    asin: 'B000000001',
    url: 'https://www.amazon.in/dp/B000000001?ref=a',
    title: 'Classic Salted Namkeen 200g',
    ingredientsText: 'Gram flour, salt',
    productImageBuffers: [{ base64: 'AAAA', imageRole: 'nutrition_table' }],
  };
  const sameKey = [
    ['URL query', { ...base, url: 'https://www.amazon.in/dp/B000000001?ref=b' }],
    ['forceRefresh flag', { ...base, forceRefresh: true }],
    ['field order', Object.fromEntries(Object.entries(base).reverse())],
  ];
  const newKey = [
    ['ingredients', { ...base, ingredientsText: 'Organic sprouted moong' }],
    ['nutrition text', { ...base, nutritionPageText: 'Energy 90 kcal' }],
    ['image bytes', { ...base, productImageBuffers: [{ base64: 'AAAB', imageRole: 'nutrition_table' }] }],
  ];
  const key = cacheKey(base);
  for (const [label, payload] of sameKey) {
    if (cacheKey(payload) === key) passed++;
    else {
      failed++;
      failures.push(`cache key — changing ${label} should keep the key`);
    }
  }
  for (const [label, payload] of newKey) {
    if (cacheKey(payload) !== key) passed++;
    else {
      failed++;
      failures.push(`cache key — changing ${label} must change the key`);
    }
  }
}

/** Only extension origins get CORS access; web pages never do. */
function runCorsPolicyTests() {
  const extId = 'a'.repeat(32);
  const ext = `chrome-extension://${extId}`;
  const cases = [
    ['any extension when none pinned', isAllowedOrigin(ext, []), true],
    ['pinned extension', isAllowedOrigin(ext, [extId]), true],
    ['unpinned extension', isAllowedOrigin(`chrome-extension://${'b'.repeat(32)}`, [extId]), false],
    ['web page', isAllowedOrigin('https://evil.example', []), false],
    ['opaque origin', isAllowedOrigin('null', []), false],
    ['missing origin', isAllowedOrigin(undefined, []), false],
    ['malformed extension id', isAllowedOrigin('chrome-extension://short', []), false],
    ['no allow header for web page', 'Access-Control-Allow-Origin' in corsHeaders('https://evil.example'), false],
  ];
  for (const [label, actual, expected] of cases) {
    if (actual === expected) passed++;
    else {
      failed++;
      failures.push(`CORS policy — ${label}: got ${actual}, expected ${expected}`);
    }
  }
}

async function runOcrLimiterTests() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`OCR limiter — ${label}`);
    }
  };

  // One slot, one queue place: the second job waits for the first, a third is refused.
  const limiter = createOcrLimiter({ concurrency: 1, maxQueue: 1, maxWaitMs: 1000 });
  let running = 0;
  let maxRunning = 0;
  const job = (ms) => async (waitedMs) => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await sleep(ms);
    running--;
    return waitedMs;
  };
  const first = limiter.run(job(60));
  const second = limiter.run(job(10));
  const third = limiter.run(job(10)).catch((e) => e);
  expect('full queue refuses with OCR_BUSY', (await third)?.code === 'OCR_BUSY');
  await first;
  expect('queued job is told how long it waited', (await second) >= 40);
  expect('never more than one job at once', maxRunning === 1);
  expect('slot and queue empty afterwards', limiter.stats().active === 0 && limiter.stats().waiting === 0);

  // A waiter gives up after maxWaitMs and leaves the queue.
  const short = createOcrLimiter({ concurrency: 1, maxQueue: 5, maxWaitMs: 20 });
  const holder = short.run(() => sleep(80));
  const timedOut = await short.run(async () => 'ran').catch((e) => e);
  expect('wait past maxWaitMs refuses with OCR_BUSY', timedOut?.code === 'OCR_BUSY' && short.stats().waiting === 0);
  await holder;
  expect('usable again after a timeout', (await short.run(async () => 'ran')) === 'ran');

  // A job that throws still frees its slot.
  const failing = createOcrLimiter({ concurrency: 1, maxQueue: 0 });
  await failing
    .run(async () => {
      throw new Error('boom');
    })
    .catch(() => {});
  expect('failed job frees its slot', (await failing.run(async () => 'ok')) === 'ok');
}

/**
 * Local Open Food Facts index (test/data/off-index-sample.json): a listing is
 * only matched to the same product line and flavour, never to a vague,
 * implausible or ambiguous entry.
 */
async function runOffIndexTests() {
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`Open Food Facts index — ${label}`);
    }
  };
  const listing = (asin, extra) => ({
    retailer: 'amazon_in',
    asin,
    url: `https://www.amazon.in/dp/${asin}`,
    category: 'Grocery & Gourmet Foods > Snack Foods > Chips',
    ...extra,
  });
  const [byName, byBarcode] = await analyzeBatch([
    listing('B0OFFNAME1', { title: "Lay's Potato Chips - India's Magic Masala, 52g" }),
    listing('B0OFFCODE1', { title: 'Bhujia 200g', barcode: '8904004400762' }),
  ]);
  expect(
    'a listing matched by name scores from Open Food Facts',
    byName.result?.enrichment?.nutritionSource === 'open_food_facts' && byName.result.enrichment.offMatchedBy === 'name'
  );
  expect('a name match is never high confidence', byName.result?.confidence === 'medium');
  expect(
    'a page barcode resolves from the local index',
    byBarcode.result?.enrichment?.offMatchedBy === 'barcode' && byBarcode.result.enrichment.offProductName === 'Aloo Bhujia'
  );
  // Search cards before their product page loads: title (and brand line) only.
  const card = (asin, title, brand) => ({ retailer: 'amazon_in', asin, url: `https://www.amazon.in/dp/${asin}`, title, brand });
  const [cardHit, cardByBrand, cardMiss] = await analyzeBatch(
    [
      card('B0OFFCARD1', "Lay's Potato Chips - Classic Salted, 80gm/82gm (Weight May Vary)"),
      card('B0OFFCARD2', 'Nagpur Aloo Bhujia 1kg', "Haldiram's"),
      card('B0OFFCARD3', 'Bikaji Aloo Bhujia 400g'),
    ],
    { matchOnly: true }
  );
  expect(
    'a card matched by its title scores at once',
    cardHit.result?.enrichment?.offMatchedBy === 'name' && cardHit.result.enrichment.offProductName === 'Classic Salted Potato Chips'
  );
  expect('a card matched by its brand line', cardByBrand.result?.enrichment?.offProductName === 'Aloo Bhujia');
  expect('an unmatched card is left for its product page', cardMiss.unmatched === true && !cardMiss.result);
  const name = (listing) => matchByName(listing)?.entry.name ?? null;

  expect('EAN-13 barcode', matchByBarcode('8904004400762')?.entry.name === 'Aloo Bhujia');
  expect('UPC-A barcode gets its leading zero', matchByBarcode('012345678905')?.entry.name === 'Original Wafers');
  expect('GTIN-14 normalises to EAN-13', normalizeBarcode('08904004400762') === '8904004400762');
  expect('unknown barcode', matchByBarcode('8900000000000') === null);
  expect('a row with no brand or name still serves its barcode', matchByBarcode('8902080000016') !== null);

  expect(
    'flavour in the product name',
    name({ title: "Lay's Potato Chips - India's Magic Masala, 52g" }) === "India's Magic Masala Potato Chips"
  );
  expect(
    'the other flavour',
    name({ title: "Lay's Potato Chips - Classic Salted, 80gm/82gm (Weight May Vary)" }) === 'Classic Salted Potato Chips'
  );
  expect('a flavour the index lacks matches nothing', name({ title: "Lay's Sizzlin' Hot Potato Chips 52g" }) === null);
  expect(
    'per-serving energy filed as per 100 g is rejected',
    name({ title: "Lay's American Style Cream & Onion Potato Chips, 52g" }) === null
  );
  expect('spelling variants', name({ title: "Haldiram's Namkeen - Aloo Bhujiya, 400g" }) === 'Aloo Bhujia');
  expect('a vague entry ("Namkeen") never matches', name({ title: "Haldiram's Namkeen - Khatta Meetha, 200g" }) === null);
  expect('brand from the byline', name({ title: 'Nagpur Aloo Bhujia 1kg', brand: "Haldiram's" }) === 'Aloo Bhujia');
  expect(
    'words in the marketing tail cannot pick another product line',
    name({ title: 'Pintola High Protein Fruit & Nut Muesli 400g | with Peanut Butter, Organic Jaggery' }) === null
  );
  expect('combos match nothing', name({ title: "Haldiram's Combo Pack - Aloo Bhujia + Navrattan" }) === null);
  expect('near-tie with different nutrition is ambiguous', name({ title: 'Crax Corn Rings Masala 100g' }) === null);
  expect('another brand never matches', name({ title: 'Bikaji Aloo Bhujia 400g' }) === null);
  expect(
    'a dark chocolate never takes a milk chocolate table',
    name({ title: 'Amul India Twilight Tryst Dark Chocolate, 125gm' }) === null
  );
  expect(
    'sugar-free listing gets the sugar-free table',
    name({ title: 'Nutrico Sugar Free Digestive Biscuits 100g' }) === 'Sugar Free Digestive Biscuits'
  );
  expect(
    'regular listing never gets the sugar-free table',
    name({ title: 'Nutrico Digestive Biscuits 250g | High Fibre' }) === 'Digestive Biscuits'
  );
}

/**
 * Shared label reads come only from images the server fetched itself, keyed by
 * the gallery's image IDs.
 */
async function runSharedLabelTests() {
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`shared labels — ${label}`);
    }
  };
  const ids = ['71FNW0GeB0L', '81Zt3VP1lYL', '71vr11S1v5L'];
  expect('gallery IDs are validated', galleryImageIds({ galleryImageIds: [...ids, '../etc', 'a b', 42] }).length === 3);
  expect('one image is too little to identify a product', sharedLabelKey(['71FNW0GeB0L']) === null);
  expect('order is part of the key', sharedLabelKey(ids) !== sharedLabelKey([...ids].reverse()));

  const fetched = [];
  const fetchImage = async (url) => {
    fetched.push(url);
    return { buffer: Buffer.from(url), contentType: 'image/jpeg' };
  };
  const viaBarcode = await readGalleryLabel(ids, {
    fetchImage,
    decodeBarcodes: async (buffer) => (buffer.toString().includes(ids[1]) ? ['8904004400762'] : []),
    lookupBarcode: async ([code]) => ({
      barcode: code,
      product: { nutriments: { 'energy-kcal_100g': 584, proteins_100g: 11.6, sugars_100g: 2.6 } },
    }),
    readLabel: async () => {
      throw new Error('OCR should not run when the barcode is known');
    },
    // A Tesseract host: the record is enough.
    labelOutranksOff: false,
  });
  expect(
    'a pack barcode Open Food Facts knows',
    viaBarcode.source === 'open_food_facts' && viaBarcode.offCode === '8904004400762' && viaBarcode.imageId === ids[1]
  );
  // A PaddleOCR host reads the label too: its read outranks the record.
  const knownBarcode = {
    fetchImage: async (url) => ({ buffer: Buffer.from(url), contentType: 'image/jpeg' }),
    decodeBarcodes: async (buffer) => (buffer.toString().includes(ids[1]) ? ['8904004400762'] : []),
    lookupBarcode: async ([code]) => ({
      barcode: code,
      product: { nutriments: { 'energy-kcal_100g': 584, proteins_100g: 11.6, sugars_100g: 2.6 } },
    }),
    labelOutranksOff: true,
  };
  const labelAndBarcode = await readGalleryLabel(ids, {
    ...knownBarcode,
    readLabel: async () => ({
      nutrition: { energy_kcal: 546, protein_g: 6.9, carbs_g: 54.9, sugar_g: 1.1, fat_g: 33.2, saturated_fat_g: 14.9 },
      nutritionConfident: true,
      nutritionEngine: 'paddle',
    }),
  });
  expect(
    'PaddleOCR host: the label is read, and the barcode is kept to fill gaps',
    labelAndBarcode.source === 'label_ocr' &&
      labelAndBarcode.engine === 'paddle' &&
      labelAndBarcode.offCode === '8904004400762'
  );
  const barcodeOnly = await readGalleryLabel(ids, {
    ...knownBarcode,
    readLabel: async () => ({ nutrition: { energy_kcal: 546 }, nutritionConfident: false }),
  });
  expect(
    'PaddleOCR host: an unsure read falls back to the barcode record',
    barcodeOnly.source === 'open_food_facts' && barcodeOnly.offCode === '8904004400762'
  );
  expect(
    'images come from Amazon by ID only',
    fetched.length === 3 && fetched.every((u) => /^https:\/\/m\.media-amazon\.com\/images\/I\/[A-Za-z0-9]+\._UX1500_\.jpg$/.test(u))
  );

  let ocrInput = null;
  const viaOcr = await readGalleryLabel(ids, {
    fetchImage,
    decodeBarcodes: async () => [],
    lookupBarcode: async () => null,
    readLabel: async (_images, options) => {
      ocrInput = options.imageBuffers;
      return {
        nutrition: { energy_kcal: 480, protein_g: 9, carbs_g: 62, sugar_g: 21, fat_g: 21, saturated_fat_g: 10 },
        nutritionConfident: true,
        ingredientsText: 'Wheat flour, sugar, palm oil',
        bestNutritionImageId: ids[2],
        ocrImageCount: 3,
      };
    },
  });
  expect('a confident table read', viaOcr.source === 'label_ocr' && viaOcr.nutrition?.energy_kcal === 480);
  expect('OCR reads the fetched images', ocrInput?.length === 3 && ocrInput.every((b) => b.url.startsWith('https://m.media-amazon.com/')));
  const unsure = await readGalleryLabel(ids, {
    fetchImage,
    decodeBarcodes: async () => [],
    lookupBarcode: async () => null,
    readLabel: async () => ({ nutrition: { energy_kcal: 480 }, nutritionConfident: false }),
  });
  expect('an unsure read is not shared', unsure.source === 'none');

  // A stored read serves every listing of that exact gallery, and only it.
  const listing = (gallery) => ({
    retailer: 'amazon_in',
    asin: 'B0SHARED01',
    url: 'https://www.amazon.in/dp/B0SHARED01',
    title: 'Brandless Cream Biscuits 150g',
    category: 'Grocery & Gourmet Foods > Biscuits & Cookies',
    galleryImageIds: gallery,
  });
  setCached(sharedLabelKey(ids), { ...viaOcr, readAt: Date.now() });
  const [same, other] = await analyzeBatch([listing(ids), { ...listing([...ids.slice(0, 2), '61otherIMG1L']), asin: 'B0SHARED02' }]);
  expect(
    'listing scores use the shared read',
    same.result?.enrichment?.sharedLabel === true && same.result.enrichment.nutritionSource === 'label_ocr'
  );
  expect('a different gallery does not', other.result?.enrichment?.sharedLabel === false);
  const refreshed = await analyzeProduct({ ...listing(ids), skipImageOcr: true, forceRefresh: true });
  expect('a manual refresh reads the pack again instead', refreshed.enrichment?.sharedLabel === false);
}

/** Page-text-only estimates (listing pages) must stay physically plausible and comparable. */
function runEstimateSanityTests() {
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`estimates — ${label}`);
    }
  };
  const chocolateCrumb = 'Grocery & Gourmet Foods > Chocolates';
  expect('"Chocolates" crumb is not a drink', !isBeverageProduct({ category: chocolateCrumb, title: 'Dark Chocolate 55%' }));
  expect('soft-drink crumb is a drink', isBeverageProduct({ category: 'Grocery & Gourmet Foods > Beverages > Soft Drinks', title: 'Thums Up 750ml' }));
  expect('cola title is a drink', isBeverageProduct({ category: '', title: 'Coca-Cola Original Taste 750ml' }));
  expect(
    '"Chocolates" crumb picks the chocolate profile',
    detectCategoryHealth({ category: chocolateCrumb, title: 'Brand Bar 40g' })?.id === 'chocolate_confectionery'
  );

  const trailMix = inferNutritionFromIngredients(
    'Almonds (30%), cashews (25%), raisins (20%), sugar (10%), salt, edible vegetable oil',
    200
  );
  expect('inferred carbs include sugars', trailMix && trailMix.carbs_g >= trailMix.sugar_g);
  expect(
    'no inference from one headline percentage',
    inferNutritionFromIngredients(
      'Sugar, milk solids (23.5%), cocoa butter, cocoa solids, emulsifiers (442, 476), artificial flavouring substances',
      50
    ) === null
  );
  expect(
    'no inference when the quantified part is unknown to the model',
    inferNutritionFromIngredients('Corn grits (89%), sugar, malt extract, iodised salt, vitamins, minerals', 875) === null
  );

  const flagged = scoreAdditives(
    'Potato (55%), palmolein oil, seasoning (sugar, salt, flavour enhancer (621), colour (150d)), antioxidant (319)'
  ).flags.map((f) => f.name);
  expect('bare INS 621 after "flavour enhancer" is MSG', flagged.includes('Monosodium Glutamate'));
  expect('second additive in one token is flagged too', flagged.includes('Ammonia Caramel'));
  expect('bare INS 319 after "antioxidant" is TBHQ', flagged.includes('Tbhq'));
  expect(
    'bare numbers without an additive class are ignored',
    scoreAdditives('Wheat flour (atta) 621 g, water, salt').flags.length === 0
  );

  const laysSeasoning =
    'Potato (83%), Edible Vegetable Oil, *Seasoning (Spices and condiments, Maltodextrin, Iodised Salt, Sugar, Flavour (Natural and Nature Identical Flavouring Substances), Edible Vegetable Oil (Sunflower Oil, Palm Oil), Flavour Enhancers (627, 631)).';
  expect(
    'an additive inside a long compound ingredient is flagged',
    scoreAdditives(laysSeasoning).flags.some((f) => f.name === 'Palm Oil')
  );
  expect(
    'HTML pasted into an ingredient list is ignored',
    splitIngredients('<p>Potato, salt</p> <p>*as flavouring agent</p>').every((p) => !p.includes('<'))
  );
  expect('NOVA 4 from the ingredient list when Open Food Facts gives none', scoreProcessing({ ingredientsText: laysSeasoning }).nova === 4);
  expect('staples are not ultra-processed', scoreProcessing({ ingredientsText: 'Iodised salt, anticaking agent (INS 551)' }).nova == null);
}

/**
 * The nutrition part is our own Nutri-Score, read from whatever source has the
 * values: real values outside snack ranges survive, labels' sodium counts as
 * salt, and one pack gets one score from its label or from Open Food Facts.
 */
function runNutritionScoreTests() {
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`nutrition score — ${label}`);
    }
  };
  const score = (merged) => buildHealthScore(merged, scoreAdditives(merged.ingredientsText || ''));
  const item = (health, key) => health.components.macros.items.find((i) => i.key === key);

  // Open Food Facts values are real even outside OCR's usual snack ranges.
  const ghee = score({
    title: 'Pure Cow Ghee 1L',
    ingredientsText: 'Milk fat',
    nutrition: { per: '100g', energy_kcal: 899, protein_g: 0, carbs_g: 0, sugar_g: 0, fat_g: 99.9, saturated_fat_g: 63.6, salt_g: 0 },
  });
  expect('ghee keeps its 99.9 g fat', item(ghee, 'fat_g')?.value === 99.9);
  expect('ghee keeps its 63.6 g saturated fat (bad)', item(ghee, 'saturated_fat_g')?.status === 'bad');
  expect('ghee is graded on the fats table, E', ghee.components.nutriscore.table === 'fats' && ghee.components.nutriscore.grade === 'E');
  const sugar = score({
    title: 'Organic Jaggery Powder',
    ingredientsText: 'Jaggery',
    nutrition: { per: '100g', energy_kcal: 368, protein_g: 0.7, carbs_g: 91.3, sugar_g: 90.3, fat_g: 0, saturated_fat_g: 0, salt_g: 0 },
  });
  expect('jaggery keeps its 90.3 g sugar', item(sugar, 'sugar_g')?.value === 90.3 && item(sugar, 'sugar_g').status === 'bad');
  expect('jaggery is Nutri-Score E', sugar.components.nutriscore.grade === 'E');

  // Clean label columns are read as printed, not squeezed into snack ranges.
  const gheeLabel =
    'Nutrition Information\nNutrient Per 100g\nEnergy (kcal) 899\nProtein (g) 0.0\nCarbohydrate (g) 0.0\nTotal Sugars (g) 0.0\nAdded Sugars (g) 0.0\nTotal Fat (g) 99.9\nSaturated Fat (g) 62.5\nTrans Fat (g) 1.0\nCholesterol (mg) 250\nSodium (mg) 0';
  const gheeRead = parseBestNutritionBlock(gheeLabel);
  expect('ghee label: fat 99.9 g as printed', gheeRead?.fat_g === 99.9 && gheeRead.saturated_fat_g === 62.5 && gheeRead.energy_kcal === 899);
  expect('ghee label is a confident read', isConfidentLabelNutrition(gheeRead, gheeLabel));
  const sugarLabel =
    'Nutrition Information\nNutrient Per 100g\nEnergy (kcal) 398\nProtein (g) 0.0\nCarbohydrate (g) 99.5\nTotal Sugars (g) 99.5\nTotal Fat (g) 0.0\nSaturated Fat (g) 0.0\nSodium (mg) 1';
  expect('sugar label: 99.5 g sugar, not 0', parseBestNutritionBlock(sugarLabel)?.sugar_g === 99.5);
  const honeyLabel =
    'Nutrition Information\nNutrient Per 100g\nEnergy (kcal) 320\nProtein (g) 0.3\nCarbohydrate (g) 80.0\nTotal Sugars (g) 78.0\nTotal Fat (g) 0.0\nSaturated Fat (g) 0.0\nSodium (mg) 8';
  expect('honey label: 78 g sugar, not 7.8', parseBestNutritionBlock(honeyLabel)?.sugar_g === 78);
  const serveFirst =
    'Nutrition Facts\nTypical values Per serve (30g) Per 100g\nEnergy (kcal) 150 500\nProtein (g) 3.0 10.0\nCarbohydrate (g) 18.0 60.0\nTotal Sugars (g) 6.0 20.0\nTotal Fat (g) 7.5 25.0\nSaturated Fat (g) 3.0 10.0\nSodium (mg) 150 500';
  expect('a serve-first table reads its per-100 g column', parseBestNutritionBlock(serveFirst)?.energy_kcal === 500);
  const droppedDecimal =
    'NUTRITION INFORMATION per 100g\nEnergy (kcal) 526\nProtein (g) 5.6\nCarbohydrate (g) 61.2\nTotal Sugars (g) 60\nTotal Fat (g) 29.5\nSaturated fat (g) 13.8\nSodium (mg) 758.8';
  expect('a whole-number sugar among decimals still gets repaired', parseBestNutritionBlock(droppedDecimal)?.sugar_g !== 60);

  // Labels print sodium; the score counts it as salt and shows it as printed.
  const chips = {
    title: 'Masala Potato Chips 52g',
    ingredientsText: 'Potato, edible vegetable oil (palmolein), seasoning (salt, spices)',
    nutrition: { per: '100g', energy_kcal: 546, protein_g: 6.9, carbs_g: 54.9, sugar_g: 1.1, fat_g: 33.2, saturated_fat_g: 14.9, sodium_mg: 676 },
  };
  const fromLabel = score(chips);
  const sodium = item(fromLabel, 'sodium_mg');
  expect('sodium shows as printed (676 mg)', sodium?.value === 676 && sodium.unit === 'mg');
  expect('676 mg sodium is 1.69 g salt: bad', sodium?.status === 'bad');
  const fromOff = score({ ...chips, nutrition: { ...chips.nutrition, sodium_mg: undefined, salt_g: 1.69 } });
  expect('same pack, same score from its label (sodium) or Open Food Facts (salt)', fromLabel.total === fromOff.total);
  expect('chips are Nutri-Score E', fromLabel.components.nutriscore.grade === 'E');
  const noSalt = score({ ...chips, nutrition: { ...chips.nutrition, sodium_mg: undefined } });
  expect(
    'no salt value: the best grade it can have, said so',
    noSalt.components.nutriscore.partial?.includes('salt_g') && noSalt.rationale.some((r) => /at best/.test(r.text))
  );

  // The total blends nutrition 60%, processing 25%, additives 15%.
  const parts = fromLabel.components;
  expect(
    'total is 60/25/15 of nutrition, processing, additives',
    fromLabel.total === Math.round(parts.macros.score * 0.6 + parts.processing.score * 0.25 + parts.additives.score * 0.15)
  );
  expect('Nutri-Score is shown, not weighted twice', parts.nutriscore.score == null && parts.nutriscore.grade === 'E');

  // Nutri-Score 2023 tables (Open Food Facts' implementation).
  const ns = (title, n, opts = {}) => computeNutriScore(n, { ...nutriScoreCategory({ title, nutrition: n }, opts), ...opts });
  const peanutButter = ns('Crunchy Unsweetened Peanut Butter', { energy_kcal: 609, protein_g: 25, sugar_g: 3.1, fat_g: 50, saturated_fat_g: 7.8, fiber_g: 9.4, salt_g: 0.1 });
  expect('peanut butter: fats table, A', peanutButter?.table === 'fats' && peanutButter.grade === 'a' && peanutButter.points === -9);
  expect('"No Palm Oil" chips are not graded as an oil', nutriScoreCategory({ title: 'Ragi Chips | No Maida, No Palm Oil' }).table === 'general');
  const paneer = ns('Amul Fresh Paneer 200g', { energy_kcal: 288, protein_g: 18.9, sugar_g: 2.4, fat_g: 22.8, saturated_fat_g: 14, salt_g: 0.1 });
  expect('paneer counts its protein like cheese', paneer?.proteinCounted === true && paneer.grade === 'c');
  const cola = { energy_kcal: 42, protein_g: 0, sugar_g: 10.6, fat_g: 0, saturated_fat_g: 0, salt_g: 0.02 };
  expect('cola: beverage table, E', ns('Cola 750ml', cola, { beverage: true })?.grade === 'e');
  expect('"Sweeteners (951, 950)" are sweeteners', hasNonNutritiveSweeteners('Carbonated water, sweeteners (951, 950)'));
  const diet = ns('Diet Cola', { ...cola, energy_kcal: 0.4, sugar_g: 0 }, { beverage: true, sweeteners: true });
  expect('a sweetened diet drink loses 4 points', diet?.points === 4 && diet.grade === 'c');
  expect('packaged drinking water is A', ns('Packaged Drinking Water 1L', { energy_kcal: 0, sugar_g: 0, saturated_fat_g: 0, salt_g: 0 }, { beverage: true })?.grade === 'a');
  const bands = [[0, 'A'], [1, 'B'], [3, 'C'], [11, 'D'], [19, 'E']];
  expect(
    'each Nutri-Score grade lands in the same letter of our scale',
    bands.every(([points, letter]) => gradeOf(nutritionScoreFromNutriScore({ points, table: 'general' })) === letter) &&
      gradeOf(nutritionScoreFromNutriScore({ points: -6, table: 'fats' })) === 'A' &&
      gradeOf(nutritionScoreFromNutriScore({ points: -5, table: 'fats' })) === 'B'
  );
  const nutrition = (points, table = 'general') => nutritionScoreFromNutriScore({ points, table });
  expect('E spreads from 40 down: chips at 24 points score 34', nutrition(19) === 39 && nutrition(24) === 34);
  expect('E bottoms out at 15', nutrition(40) === 15 && nutrition(55) === 15 && nutrition(30, 'beverage') === 15);
  expect('fruit share from ingredient percentages', estimateFruitVegLegumePercent('Water, Mango Pulp (25%), Sugar') === 25);
  expect('a single-fruit product is 100% fruit', estimateFruitVegLegumePercent('Dates') === 100);
  expect('potato is not a vegetable for Nutri-Score', estimateFruitVegLegumePercent('Potato (83%), Edible Vegetable Oil') == null);

  // Processing from the ingredient list, NOVA-style.
  expect('one ingredient: minimally processed', scoreProcessing({ ingredientsText: 'Rolled oats' }).novaGuess === 1);
  expect('added salt: processed', scoreProcessing({ ingredientsText: 'Peanuts, salt' }).score === 55);

  // One family, one treatment.
  const flags = (text) => scoreAdditives(text).flags.map((f) => f.name);
  expect('carmoisine flagged like the other azo colours', flags('Sugar, colour (122)').includes('Ins 122'));
  expect('brilliant blue flagged', flags('Sugar, colour (INS 133)').includes('Ins 133'));
  expect('sucralose flagged like aspartame', flags('Water, sweetener (sucralose)').includes('Sucralose'));
  expect('flavour enhancers 627/631 flagged like MSG', flags(laysSeasoningForFlags).includes('Disodium Guanylate'));
  const palm = scoreAdditives('Wheat flour, palm oil, salt');
  expect('palm oil is shown but costs no additive points', palm.flags.some((f) => f.name === 'Palm Oil') && palm.score === 100);
}

const laysSeasoningForFlags =
  'Potato (83%), Edible Vegetable Oil, *Seasoning (Spices and condiments, Maltodextrin, Iodised Salt, Sugar, Flavour Enhancers (627, 631)).';

/** @param {number} total */
function gradeOf(total) {
  return total >= 85 ? 'A' : total >= 70 ? 'B' : total >= 55 ? 'C' : total >= 40 ? 'D' : 'E';
}

/** Snacks named after their produce ("Aloo Bhujia") must not score as fresh vegetables. */
function runProduceDetectionTests() {
  const snackIngredients = 'Potato, gram flour, edible vegetable oil, moth bean flour, salt, spices';
  const cases = [
    ['fresh onion', { title: 'Fresh Onion, 1kg', category: 'Fresh Vegetables' }, true],
    ['fresh potato', { title: 'Fresh Potato (Aloo), 1 kg' }, true],
    ['single-item ingredient list', { title: 'Fresh Tomato - Hybrid, 500 g', ingredientsText: 'Tomato' }, true],
    ['fresh curry leaves', { title: 'Fresh Curry Leaves, 100 g' }, true],
    ['water chestnut', { title: 'Fresh Water Chestnut (Singhara), 500 g' }, true],
    ['aloo bhujia by title', { title: "Haldiram's Nagpur Aloo Bhujia, 1kg" }, false],
    ['potato snack by ingredients', { title: 'Haldiram Aloo Lachha 400g', ingredientsText: snackIngredients }, false],
    ['french fries', { title: 'McCain French Fries, 750g' }, false],
    ['tomato soup', { title: 'Knorr Classic Thick Tomato Soup, 53 g' }, false],
    ['coconut water', { title: 'Paper Boat Coconut Water, 200 ml' }, false],
    [
      'flavour named after produce, in a snack aisle',
      { title: 'Bingo Mad Angles Tomato Madness, 40 g', category: 'Grocery & Gourmet Foods > Snacks & Sweets > Snack Foods > Chips > Potato' },
      false,
    ],
    ['tomato in a vegetables aisle', { title: 'Fresh Tomato - Hybrid, 500 g', category: 'Grocery & Gourmet Foods > Fruits & Vegetables > Fresh Vegetables' }, true],
    ['herbs in a produce aisle', { title: 'Fresh Coriander Leaves, 100 g', category: 'Fruits & Vegetables > Herbs & Seasonings' }, true],
  ];
  for (const [label, payload, expected] of cases) {
    const actual = detectProduce(payload).isProduce;
    if (actual === expected) passed++;
    else {
      failed++;
      failures.push(`produce detection — ${label}: got ${actual}, expected ${expected}`);
    }
  }
}

/** OCR windows stretch by the container's CPU quota (Render free tier: 0.1 CPU). */
function runCpuShareTests() {
  const reader = (files) => (path) => {
    if (path in files) return files[path];
    throw new Error(`ENOENT: ${path}`);
  };
  const v1 = (quota) => ({
    '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': quota,
    '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000\n',
  });
  const cases = [
    ['cgroup v2 quota', reader({ '/sys/fs/cgroup/cpu.max': '10000 100000\n' }), 0.1],
    ['cgroup v2 unlimited', reader({ '/sys/fs/cgroup/cpu.max': 'max 100000\n' }), null],
    ['cgroup v1 quota', reader(v1('50000\n')), 0.5],
    ['cgroup v1 unlimited', reader(v1('-1\n')), null],
    ['no cgroup files', reader({}), null],
  ];
  for (const [label, read, expected] of cases) {
    const actual = cgroupCpuShare(read);
    if (actual === expected) passed++;
    else {
      failed++;
      failures.push(`CPU share — ${label}: got ${actual}, expected ${expected}`);
    }
  }
  const memoryCases = [
    ['cgroup v2 limit', reader({ '/sys/fs/cgroup/memory.max': '536870912\n' }), 536870912],
    ['cgroup v2 unlimited', reader({ '/sys/fs/cgroup/memory.max': 'max\n' }), null],
    ['cgroup v1 limit', reader({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': '2147483648\n' }), 2147483648],
    ['cgroup v1 unlimited', reader({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712\n' }), null],
    ['no cgroup files', reader({}), null],
  ];
  for (const [label, read, expected] of memoryCases) {
    const actual = cgroupMemoryLimit(read);
    if (actual === expected) passed++;
    else {
      failed++;
      failures.push(`memory limit — ${label}: got ${actual}, expected ${expected}`);
    }
  }
}

/** PaddleOCR's text boxes become the reading-order rows the label parsers read. */
function runPaddleOcrTests() {
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`PaddleOCR — ${label}`);
    }
  };
  const box = (text, x, y, w = 60, h = 20) => ({ text, box: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]] });
  const text = linesFromBoxes([
    box('495.1', 300, 102),
    box('Energy (kcal)', 20, 100, 150),
    box('9%', 420, 101),
    box('Protein (g)', 20, 130, 150),
    box('12.0', 300, 131),
  ]);
  expect('boxes on one row read left to right, rows top to bottom', text === 'Energy (kcal) 495.1 9%\nProtein (g) 12.0');
  expect('a printed table read from boxes parses as printed', parseBestNutritionBlock(
    linesFromBoxes([
      box('Nutrition Information Per 100g', 20, 40, 300),
      box('Energy (kcal)', 20, 70, 150), box('899', 300, 71),
      box('Protein (g)', 20, 100, 150), box('0.0', 300, 101),
      box('Carbohydrate (g)', 20, 130, 150), box('0.0', 300, 131),
      box('Total Fat (g)', 20, 160, 150), box('99.9', 300, 161),
      box('Saturated Fat (g)', 20, 190, 150), box('62.5', 300, 191),
    ])
  )?.fat_g === 99.9);
  // PaddleOCR reads a glued "g" as 9 on every row: "6.9g" → "6.99".
  const glued = parseBestNutritionBlock(
    normalizeOcrText(
      'NUTRITIONAL INFORMATION Per 100g\nEnergy 546kca 5%\nProtein 6.99\nCarbohydate 54.99\nTotal Sugars 1.19\nAdded Sugars 0.79 0.3%\nTotalFat 33.29 10%\nSodum 663mg 7%'
    )
  );
  expect('a table whose gram rows all end in 9 drops the 9', glued?.protein_g === 6.9 && glued?.carbs_g === 54.9 && glued?.fat_g === 33.2);
  expect('"Sodum" is the sodium row', glued?.sodium_mg === 663);
  expect(
    'one value ending in 9 is left alone',
    /Protein \(g\) 12\.39/.test(
      normalizeOcrText('Nutrition Information Per 100g\nEnergy (kcal) 408\nProtein (g) 12.39\nCarbohydrate (g) 66.2\nTotal Fat (g) 10.0\nSaturated Fat (g) 1.0')
    )
  );
  expect('OCR_ENGINE=tesseract keeps Tesseract', paddleOcrWanted('tesseract', 64 * 1024 ** 3) === false);
  expect('OCR_ENGINE=paddle forces PaddleOCR', paddleOcrWanted('paddle', 256 * 1024 ** 2) === true);
  expect('auto: Render free tier (512 MB) stays on Tesseract', paddleOcrWanted('auto', 512 * 1024 ** 2) === false);
  expect('auto: a laptop or a 16 GB host uses PaddleOCR', paddleOcrWanted('auto', 16 * 1024 ** 3) === true);
}

/** Listing batches score page data only; deep-analysis jobs are shared and reused. */
async function runBatchAndJobTests() {
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`batch/jobs — ${label}`);
    }
  };
  const product = (asin, extra = {}) => ({
    retailer: 'amazon_in',
    asin,
    url: `https://www.amazon.in/dp/${asin}`,
    title: 'Classic Salted Bhujia Namkeen 200g',
    ingredientsText: 'Gram flour (besan), edible vegetable oil (palmolein), moth bean flour, salt, spices',
    ...extra,
  });

  const results = await analyzeBatch([
    product('B0TESTBAT1'),
    { retailer: 'amazon_in', asin: 'B0TESTBAT2' },
    product('B0TESTBAT3', { productImageBuffers: [{ base64: 'AAAA', imageRole: 'nutrition_table' }] }),
  ]);
  expect(
    'one result per item, in input order',
    results.map((r) => r.asin).join() === 'B0TESTBAT1,B0TESTBAT2,B0TESTBAT3'
  );
  expect('a valid item is scored', results[0].result?.health?.total != null);
  expect('an invalid item gets its own error', results[1].error === 'title or url is required');
  expect('pack images are not OCR’d in a batch', results[2].result?.enrichment?.ocrRan === false);

  const payload = product('B0TESTJOB1');
  const job = submitAnalysisJob(payload);
  expect(
    'identical payloads share one job',
    submitAnalysisJob({ ...payload, url: `${payload.url}?ref=listing` }).jobId === job.jobId
  );
  let view = getAnalysisJob(job.jobId);
  for (let i = 0; i < 250 && (view.status === 'queued' || view.status === 'running'); i++) {
    await new Promise((r) => setTimeout(r, 20));
    view = getAnalysisJob(job.jobId);
  }
  expect('a job finishes with its result', view.status === 'done' && view.result?.asin === 'B0TESTJOB1');
  expect('a finished job is reused', submitAnalysisJob(payload).jobId === job.jobId);
  expect('forceRefresh starts a new job', submitAnalysisJob({ ...payload, forceRefresh: true }).jobId !== job.jobId);
  expect('unknown job id', getAnalysisJob('00000000-0000-0000-0000-000000000000') === null);
}

/**
 * Pack labels read on the user's device by the extension: checked, parsed as
 * the server parses its own PaddleOCR reads, and used for that request only.
 */
async function runBrowserLabelReadTests() {
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`browser label reads — ${label}`);
    }
  };
  // Real reads by the extension's engine (scripts/ocr/engine.js) of 10 label photos.
  const data = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'data', 'browser-label-reads.json'), 'utf8'));
  const reads = (photos) => ({ engine: data.engine, photos });

  const box = [[0, 0], [100, 0], [100, 20], [0, 20]];
  expect('another engine’s reads are ignored', parseBrowserLabelReads({ engine: { name: 'tesseract' }, photos: data.photos }) === null);
  expect('no photos, no reads', parseBrowserLabelReads(reads([])) === null);
  const checked = parseBrowserLabelReads(
    reads([
      { imageId: 'not an id!', lines: [{ text: 'x', box }] },
      {
        imageId: '71lzv7YikvL',
        imageRole: 'admin',
        lines: [
          { text: 'Energy 100 kcal', box },
          { text: 'impossible box', box: [[0, 0], [1e9, 0], [1, 1], [0, 1]] },
          { text: 'y'.repeat(1000), box },
        ],
      },
      { imageId: '71lzv7YikvL', lines: [{ text: 'the same photo again', box }] },
    ])
  );
  expect('a photo needs one Amazon image id', checked.photos.length === 1 && checked.photos[0].imageId === '71lzv7YikvL');
  expect('an unknown image role is dropped', checked.photos[0].imageRole === null);
  expect('a line with an impossible box is dropped', !checked.photos[0].lines.some((l) => l.text === 'impossible box'));
  expect('a long line is cut to 300 characters', checked.photos[0].lines.at(-1).text.length === 300);
  const many = Array.from({ length: 12 }, (_, i) => ({ imageId: `71lzv7Yik${String(i).padStart(2, '0')}`, lines: [] }));
  expect('at most 8 photos', parseBrowserLabelReads(reads(many)).photos.length === 8);

  // Two values these reads miss: Mad Angles' sugar and Paper Boat's energy.
  const KNOWN_MISSES = new Set(['71lzv7YikvL sugar_g', '713X15ae97L energy_kcal']);
  for (const photo of data.photos) {
    const result = extractFromBrowserReads(parseBrowserLabelReads(reads([{ ...photo, imageRole: 'nutrition_table' }])));
    expect(`${photo.name}: recorded as read on the device`, result?.nutritionEngine === BROWSER_OCR_ENGINE);
    for (const [field, want] of Object.entries(photo.expected)) {
      if (!KNOWN_MISSES.has(`${photo.imageId} ${field}`)) check(`${photo.name} (read on the device)`, field, result?.nutrition?.[field], want);
    }
  }

  const lays = data.photos.find((p) => p.imageId === '713sNNZYajL');
  const payload = {
    retailer: 'amazon_in',
    asin: 'B0TESTDEV1',
    url: 'https://www.amazon.in/dp/B0TESTDEV1',
    title: "Lay's Potato Chips - India's Magic Masala 58g",
    autoNutritionOcr: true,
    browserLabelReads: reads([{ ...lays, imageRole: 'nutrition_table' }]),
  };
  const result = await analyzeProduct(payload);
  expect('the analyze route parses the device’s read', result.enrichment?.ocrOnDevice === true && result.enrichment?.nutritionSource === 'label_ocr');
  check("Lay's read on the device, through the analyze route", 'energy_kcal', result.enrichment?.parsedNutrition?.energy_kcal, lays.expected.energy_kcal);
  expect('the engine and GPU are recorded', result.enrichment?.ocrDeviceEngine?.name === BROWSER_OCR_ENGINE && Boolean(result.enrichment.ocrDeviceEngine.gpu?.vendor));
  const { browserLabelReads, ...withoutReads } = payload;
  expect('a request with a device read is cached apart from one without', cacheKey(payload) !== cacheKey(withoutReads));
  const [listed] = await analyzeBatch([payload]);
  expect('listing scores ignore device reads', listed.result?.enrichment?.ocrOnDevice === false);
  const foreign = await analyzeProduct({
    ...withoutReads,
    asin: 'B0TESTDEV2',
    url: 'https://www.amazon.in/dp/B0TESTDEV2',
    browserLabelReads: { ...browserLabelReads, engine: { name: 'tesseract' } },
  });
  expect('reads from another engine are not used', foreign.enrichment?.ocrOnDevice === false);
}

/** OCR passes are reused by image pixels + settings only, and never stale or mismatched. */
async function runOcrMemoTests() {
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`OCR memo — ${label}`);
    }
  };
  // Fake engine: echoes the image bytes and the page-seg mode it ran with.
  let started = 0;
  let passes = 0;
  const engine = async () => {
    started++;
    let params = {};
    return {
      async setParameters(p) {
        params = { ...params, ...p };
      },
      async recognize(buffer) {
        passes++;
        return { data: { text: `${buffer}|psm${params.tessedit_pageseg_mode}`, lines: [] } };
      },
      async terminate() {},
    };
  };
  const memo = createOcrMemo();
  const image = Buffer.from('image-A');

  const first = createMemoizedOcrWorker(engine, memo);
  await first.setParameters({ tessedit_pageseg_mode: '6' });
  const psm6 = await first.recognize(image);
  await first.setParameters({ tessedit_pageseg_mode: '4' });
  const psm4 = await first.recognize(image);
  await first.terminate();
  expect(
    'each pass runs with the settings current when requested',
    psm6.data.text === 'image-A|psm6' && psm4.data.text === 'image-A|psm4'
  );

  // A later request with the same image is answered without starting the engine.
  const second = createMemoizedOcrWorker(engine, memo);
  await second.setParameters({ tessedit_pageseg_mode: '6' });
  const again = await second.recognize(image);
  expect('repeat image served from memo', again.data.text === 'image-A|psm6' && passes === 2);
  expect('engine not started when every pass is memoized', started === 1);
  expect('different pixels are a miss', second.lookup(Buffer.from('image-B')) === undefined);
  const late = await recognizeRaced(second, image, Date.now() - 1).catch((e) => e);
  expect('memoized pass returns even past the deadline', late?.data?.text === 'image-A|psm6');
  const lateMiss = await recognizeRaced(second, Buffer.from('image-C'), Date.now() - 1).catch((e) => e);
  expect(
    'miss past the deadline times out without starting the engine',
    lateMiss instanceof OcrTimeoutError && started === 1
  );
  await second.terminate();

  // A pass that times out keeps running; it must be stored under the settings
  // it ran with, even though the caller has moved on to other settings.
  const slowEngine = async () => {
    let params = {};
    return {
      async setParameters(p) {
        params = { ...params, ...p };
      },
      async recognize(buffer) {
        const psm = params.tessedit_pageseg_mode;
        await new Promise((r) => setTimeout(r, 30));
        return { data: { text: `${buffer}|psm${psm}`, lines: [] } };
      },
      async terminate() {},
    };
  };
  const slow = createMemoizedOcrWorker(slowEngine, createOcrMemo());
  const label = Buffer.from('image-D');
  await slow.setParameters({ tessedit_pageseg_mode: '6' });
  const abandoned = await recognizeRaced(slow, label, Date.now() + 5).catch((e) => e);
  await slow.setParameters({ tessedit_pageseg_mode: '4' });
  const next = await slow.recognize(label);
  await slow.setParameters({ tessedit_pageseg_mode: '6' });
  const stored = slow.lookup(label);
  expect(
    'timed-out pass is stored under the settings it ran with',
    abandoned instanceof OcrTimeoutError &&
      next.data.text === 'image-D|psm4' &&
      stored?.data?.text === 'image-D|psm6'
  );
  await slow.terminate();

  // Size budget evicts least-recently-used entries.
  const small = createOcrMemo({ budgetChars: 400 });
  for (let i = 0; i < 20; i++) small.set(`k${i}`, { data: { text: 'x'.repeat(40) } });
  expect(
    'LRU stays within its budget',
    small.stats().weight <= 400 && small.get('k19') !== undefined && small.get('k0') === undefined
  );
}

async function runCompositionMergeTest() {
  const { merged } = await mergeProductData(
    {
      retailer: 'test',
      title: 'Generic packaged food',
      ingredientsText: 'Potato',
    },
    null,
    {
      text: 'NUTRITION INFORMATION\nPer 100g\nEnergy 510 kcal\nProtein 8g\nCarbohydrate 54g\nTotal Fat 29g',
      compositionText:
        'INGREDIENTS: Potato, edible vegetable oil. To know the specific type of oil used, match the batch symbol; one symbol denotes Palmolein and another denotes rice bran oil.',
      ingredientsText: 'Potato, edible vegetable oil',
      nutrition: { energy_kcal: 510, protein_g: 8, carbs_g: 54, fat_g: 29 },
      nutritionConfident: true,
      sources: ['product_image_ocr'],
      ocrImageCount: 1,
    }
  );
  if (merged.palmOilBatchDependent && /palmolein/i.test(merged.ingredientsText || '')) passed++;
  else {
    failed++;
    failures.push('composition OCR merge — batch-dependent palmolein disclosure was lost');
  }

  // A confident PaddleOCR label read outranks the barcode's record; the record
  // fills only what the label doesn't print.
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`label vs Open Food Facts — ${label}`);
    }
  };
  const record = {
    product_name: "Lay's India's Magic Masala",
    nutriments: {
      'energy-kcal_100g': 538.98,
      proteins_100g: 6.9,
      carbohydrates_100g: 53.4,
      sugars_100g: 2.5,
      fat_100g: 33.1,
      'saturated-fat_100g': 14.5,
      fiber_100g: 3.9,
      salt_100g: 2.07,
    },
  };
  const labelRead = (nutritionEngine) => ({
    text: 'NUTRITIONAL INFORMATION Per 100g\nEnergy 546 kcal\nProtein 6.9g\nCarbohydrate 54.9g\nTotal Sugars 1.1g\nTotal Fat 33.2g\nSaturated Fat 14.9g\nSodium 663mg',
    nutrition: { per: '100g', energy_kcal: 546, protein_g: 6.9, carbs_g: 54.9, sugar_g: 1.1, fat_g: 33.2, saturated_fat_g: 14.9, sodium_mg: 663 },
    nutritionConfident: true,
    nutritionEngine,
    sources: ['product_image_ocr'],
    ocrImageCount: 1,
  });
  const page = { retailer: 'test', title: "Lay's Potato Chips - India's Magic Masala" };
  const paddle = (await mergeProductData(page, record, labelRead('paddle'))).merged;
  expect('a PaddleOCR read keeps its own values', paddle.nutrition.energy_kcal === 546 && paddle.nutrition.sugar_g === 1.1);
  expect('the record fills what the label lacks (fibre)', paddle.nutrition.fiber_g === 3.9);
  expect("the label's sodium stands over the record's salt", paddle.nutrition.sodium_mg === 663 && paddle.nutrition.salt_g == null);
  expect('the result says the label won', paddle.labelOverOff === true);
  expect(
    'its rationale credits the label',
    buildHealthScore(paddle, scoreAdditives('')).rationale.some((r) => /read from this pack’s label/.test(r.text))
  );
  const tesseract = (await mergeProductData(page, record, labelRead('tesseract'))).merged;
  expect('a Tesseract read still defers to the record', tesseract.nutrition.energy_kcal === 538.98 && !tesseract.labelOverOff);
  const unsure = (await mergeProductData(page, record, { ...labelRead('paddle'), nutritionConfident: false, text: 'Energy 546' })).merged;
  expect('an unsure PaddleOCR read defers too', unsure.nutrition.energy_kcal === 538.98 && !unsure.labelOverOff);
}

/** Each percentage belongs to the material it is printed next to. */
function runMaterialCompositionTests() {
  const expect = (label, ok) => {
    if (ok) passed++;
    else {
      failed++;
      failures.push(`materials — ${label}`);
    }
  };
  const read = (materialsText) => {
    const r = scoreMaterials({ materialsText });
    return {
      score: r ? Math.round(50 + r.scoreDelta) : null,
      pct: Object.fromEntries((r?.detected || []).map((d) => [d.id, d.percent ?? null])),
    };
  };
  const lining = read('95% polyester and cotton lining');
  expect('"95% polyester and cotton lining": the 95% is polyester', lining.pct.polyester === 95 && lining.pct.cotton === null);
  expect('…so it scores like polyester, not cotton', lining.score === 25);
  expect('"5% spandex and organic cotton": the 5% is spandex', read('5% spandex and organic cotton blend').pct.spandex === 5);
  const after = read('Cotton 95%, Elastane 5%');
  expect('material-first lists pair too ("Cotton 95%")', after.pct.cotton === 95 && after.pct.spandex === 5);
  expect('an unlisted material takes what is left (60% cotton → 40% polyester)', read('60% cotton, polyester').score === 56);
  expect('beside a full 100%, an unlisted material is a minor part', read('Shell: 100% nylon. Lining: polyester').score === 22);
  expect('"plastic-free" is not plastic', !('plastic' in read('Plastic-free packaging, 100% bamboo toothbrush').pct));
  expect('"silky" is not silk', read('Silky smooth satin finish').score === null);
  expect('"100% Cotton" keeps its 100%', read('Fabric type: 100% Cotton').pct.cotton === 100);

  const byName = buildHealthScore(
    {
      title: 'Potato Chips',
      offEnriched: true,
      offMatchedBy: 'name',
      nutrition: { per: '100g', energy_kcal: 531, protein_g: 6.6, carbs_g: 51.9, sugar_g: 1.6, fat_g: 33, saturated_fat_g: 14.9, salt_g: 1.69 },
    },
    scoreAdditives('')
  );
  expect('a name match is not called a barcode match', byName.rationale.some((r) => /matched by brand and product name/.test(r.text)));
}

function runEcoFallbackTests() {
  const powerBank = buildEcoScore({
    title: 'Ambrane 50000mAh Powerbank Stylo Max',
    category: 'Electronics > Power Banks',
    materialsText: '',
  });
  if (
    powerBank.total != null &&
    powerBank.estimated === true &&
    !powerBank.insufficientData &&
    powerBank.total < 50 &&
    powerBank.total >= 35
  ) {
    passed++;
  } else {
    failed++;
    failures.push(
      `eco fallback power bank — got total=${powerBank.total} estimated=${powerBank.estimated}`
    );
  }

  const powerStation = buildEcoScore({
    title: 'EF ECOFLOW Portable Power Station',
    category: 'Electronics > Portable Power Stations',
    materialsText: '',
  });
  if (
    powerStation.total != null &&
    powerStation.estimated === true &&
    !powerStation.insufficientData &&
    powerStation.total < 50 &&
    powerStation.total >= 35
  ) {
    passed++;
  } else {
    failed++;
    failures.push(
      `eco fallback power station — got total=${powerStation.total} estimated=${powerStation.estimated}`
    );
  }

  const book = buildEcoScore({
    title: 'Atomic Habits Paperback',
    category: 'Books > Self-Help',
    materialsText: '',
  });
  if (
    book.total != null &&
    book.estimated === true &&
    !book.insufficientData &&
    book.total >= 50
  ) {
    passed++;
  } else {
    failed++;
    failures.push(`eco fallback book — got total=${book.total} estimated=${book.estimated}`);
  }

  const scissors = buildEcoScore({
    title: 'ESPERO Multi Purpose Kitchen Scissors',
    category: 'Home & Kitchen > Kitchen Tools',
    materialsText: 'Material: Stainless Steel',
  });
  const scissorsMaterials = scoreMaterials({
    title: 'ESPERO Multi Purpose Kitchen Scissors',
    materialsText: 'Material: Stainless Steel',
  });
  if (
    scissors.total != null &&
    scissors.estimated !== true &&
    !scissors.insufficientData &&
    scissorsMaterials &&
    scissors.total >= 65
  ) {
    passed++;
  } else {
    failed++;
    failures.push(
      `eco material scissors — got total=${scissors.total} estimated=${scissors.estimated}`
    );
  }

  // Catch-all: ANY titled listing without materials must still score (never N/A).
  const randoms = [
    { title: 'Yoga Mat Non Slip', category: 'Sports & Outdoors' },
    { title: 'Something Weird Widget XYZ', category: '' },
    { title: 'Car Phone Mount', category: 'Car & Motorbike > Accessories' },
    { title: 'Moisturizer Cream 50ml', category: 'Beauty > Skin Care' },
  ];
  for (const r of randoms) {
    const eco = buildEcoScore({ ...r, materialsText: '' });
    if (eco.total != null && eco.estimated === true && !eco.insufficientData) passed++;
    else {
      failed++;
      failures.push(
        `eco catch-all ${r.title} — got total=${eco.total} estimated=${eco.estimated} insufficient=${eco.insufficientData}`
      );
    }
  }
}

function runHealthCategoryFallbackTests() {
  const noodles = detectCategoryHealth({
    title: 'WickedGud Korean Instant Noodles | Fiery 2X Spicy',
    category: 'Grocery & Gourmet Foods > Pasta & Noodles > Instant Noodles',
  });
  if (noodles?.id === 'instant_noodles') passed++;
  else {
    failed++;
    failures.push(`health category noodles — got ${noodles?.id}`);
  }

  const chips = detectCategoryHealth({
    title: "Lay's Classic Salted Potato Chips",
    category: 'Grocery & Gourmet Foods > Snacks & Sweets > Chips',
  });
  if (chips?.id === 'chips_namkeen') passed++;
  else {
    failed++;
    failures.push(`health category chips — got ${chips?.id}`);
  }

  // No match for non-packaged / unknown foods — leave insufficient rather than inventing.
  const unknown = detectCategoryHealth({
    title: 'Specialty Single-Estate Olive Oil 500ml',
    category: 'Grocery & Gourmet Foods > Oils',
  });
  if (!unknown) passed++;
  else {
    failed++;
    failures.push(`health category olive oil — unexpected match ${unknown.id}`);
  }

  // End-to-end: applying category macros should produce a scorable health total.
  const merged = {
    title: 'Yippee Magic Masala Instant Noodles',
    category: 'Instant Noodles',
    ingredientsText: '',
  };
  const profile = detectCategoryHealth(merged);
  applyCategoryHealthNutrition(merged, profile, []);
  const health = buildHealthScore(merged, scoreAdditives(''));
  if (
    merged.nutritionInferred &&
    hasCoreNutritionForScore(merged.nutrition) &&
    health.total != null &&
    health.total >= 15 &&
    health.total <= 75
  ) {
    passed++;
  } else {
    failed++;
    failures.push(
      `health category apply — total=${health.total} inferred=${merged.nutritionInferred}`
    );
  }
}

/**
 * @param {string} url
 * @returns {Promise<Buffer>}
 */
async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/** @param {object} fixture */
async function runLive(fixture) {
  const { liveImages, liveExpected } = fixture;
  if (!liveImages || !liveExpected) return;
  const context = `${fixture.name} / live`;

  if (liveImages.barcode && liveExpected.barcode) {
    try {
      const { extractBarcodesFromBuffers } = await import('../services/barcodeScan.js');
      const buf = await download(liveImages.barcode);
      const scan = await extractBarcodesFromBuffers([
        {
          base64: buf.toString('base64'),
          url: liveImages.barcode,
          barcodeImage: true,
          imageRole: 'barcode',
        },
      ]);
      if (scan.barcode === liveExpected.barcode) {
        passed++;
      } else {
        failed++;
        failures.push(
          `${context} — barcode: got ${scan.barcode}, expected ${liveExpected.barcode}`
        );
      }
    } catch (e) {
      failed++;
      failures.push(`${context} — barcode scan threw: ${e.message}`);
    }
  }

  if (liveExpected.offMatch && liveExpected.barcode) {
    try {
      const { fetchByBarcode } = await import('../services/openFoodFacts.js');
      const off = await fetchByBarcode(liveExpected.barcode);
      if (off) {
        passed++;
      } else {
        failed++;
        failures.push(`${context} — OFF: no match for ${liveExpected.barcode}`);
      }
    } catch (e) {
      failed++;
      failures.push(`${context} — OFF lookup threw: ${e.message}`);
    }
  }

  if (liveImages.nutrition && liveExpected.nutrition) {
    // Call the label OCR pipeline directly with a generous deadline — the
    // production wrapper's 10s-per-image budget makes results timing-dependent,
    // which is exactly what a regression test must not be.
    try {
      const { createWorker } = await import('tesseract.js');
      const { recognizeLabelImage } = await import('../services/labelOcr.js');
      const buf = await download(liveImages.nutrition);
      const worker = await createWorker('eng');
      let text;
      let consensusNutrition = null;
      try {
        await worker.setParameters({ tessedit_pageseg_mode: '6' });
        const detail = await recognizeLabelImage(
          worker,
          buf,
          liveImages.nutrition,
          Date.now() + 60_000,
          { returnDetails: true }
        );
        text = detail?.text || detail || '';
        consensusNutrition = detail?.consensusNutrition || null;
      } finally {
        await worker.terminate();
      }
      // Mirror production: consensus fills fields the winning text still misses
      // (e.g. Mad Angles sugar recovered on a soft/invert pass).
      let parsed = parseNutritionTable(typeof text === 'string' ? text : '');
      if (parsed && consensusNutrition) {
        const primaryEnergy = Number(parsed.energy_kcal);
        const consensusEnergy = Number(consensusNutrition.energy_kcal);
        const energyOk =
          !Number.isFinite(consensusEnergy) ||
          !Number.isFinite(primaryEnergy) ||
          Math.abs(primaryEnergy - consensusEnergy) <= Math.max(15, primaryEnergy * 0.04);
        if (energyOk) {
          parsed = { ...consensusNutrition, ...parsed };
          if (parsed.sugar_g == null && consensusNutrition.sugar_g != null) {
            parsed.sugar_g = consensusNutrition.sugar_g;
          }
          if (parsed.carbs_g == null && consensusNutrition.carbs_g != null) {
            const c = Number(consensusNutrition.carbs_g);
            if (c >= 5) parsed.carbs_g = consensusNutrition.carbs_g;
          }
          if (parsed.fat_g == null && consensusNutrition.fat_g != null) {
            const f = Number(consensusNutrition.fat_g);
            if (f >= 5) parsed.fat_g = consensusNutrition.fat_g;
          }
          if (parsed.protein_g == null && consensusNutrition.protein_g != null) {
            parsed.protein_g = consensusNutrition.protein_g;
          }
        }
      }
      for (const [field, expected] of Object.entries(liveExpected.nutrition)) {
        check(`${context} OCR`, field, parsed?.[field], expected);
      }
    } catch (e) {
      failed++;
      failures.push(`${context} — nutrition OCR threw: ${e.message}`);
    }

    // PaddleOCR reads the same photo in one pass (where it is installed).
    try {
      const text = await recognizeWithPaddle(await download(liveImages.nutrition));
      if (text != null) {
        // As the pipeline does (applyOcrText), normalize before parsing.
        const parsed = parseBestNutritionBlock(normalizeOcrText(text));
        for (const [field, expected] of Object.entries(liveExpected.nutrition)) {
          check(`${context} PaddleOCR`, field, parsed?.[field], expected);
        }
      }
    } catch (e) {
      failed++;
      failures.push(`${context} — PaddleOCR threw: ${e.message}`);
    }
  }
}

const files = readdirSync(FIXTURES_DIR).filter((f) => f.endsWith('.json'));
if (!files.length) {
  console.error('No fixtures found in', FIXTURES_DIR);
  process.exit(1);
}

console.log(`Running ${files.length} product fixture(s)${LIVE ? ' + live tier' : ''}\n`);
runGenericOcrQualityTests();
runImageHostAllowlistTests();
runResultBarcodeTests();
runCacheKeyTests();
runCorsPolicyTests();
runProduceDetectionTests();
runEstimateSanityTests();
runNutritionScoreTests();
await runOffIndexTests();
await runSharedLabelTests();
runCpuShareTests();
runPaddleOcrTests();
await runOcrLimiterTests();
await runBatchAndJobTests();
await runBrowserLabelReadTests();
await runOcrMemoTests();
await runCompositionMergeTest();
runMaterialCompositionTests();
runEcoFallbackTests();
runHealthCategoryFallbackTests();

for (const file of files) {
  const fixture = JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8'));
  const before = failed;
  if (Array.isArray(fixture.products)) {
    console.log(`  ${fixture.name} — ${fixture.products.length} products`);
    runCategoryMatrix(fixture);
    continue;
  }
  await runOcrSamples(fixture);
  if (LIVE) await runLive(fixture);
  const status = failed === before ? 'ok  ' : 'FAIL';
  console.log(`  [${status}] ${fixture.name}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('\nFailures:');
  for (const f of failures) console.log('  -', f);
  process.exit(1);
}

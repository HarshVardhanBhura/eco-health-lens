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
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assessNutritionCoherence,
  parseNutritionTable,
} from '../scoring/nutritionParse.js';
import { scoreAdditives } from '../scoring/ingredients.js';
import { buildMultiVariantAnalysis } from '../scoring/variants.js';
import {
  scoreLabelOcrText,
  selectBestLabelCandidate,
} from '../services/labelOcr.js';
import { mergeProductData } from '../services/merge.js';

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

/** @param {object} fixture */
function runOcrSamples(fixture) {
  for (const sample of fixture.ocrSamples || []) {
    const context = `${fixture.name} / ${sample.label}`;
    const parsed = parseNutritionTable(sample.text);
    if (!parsed) {
      failed++;
      failures.push(`${context} — parseNutritionTable returned null`);
      continue;
    }
    for (const [field, expected] of Object.entries(sample.expected)) {
      check(context, field, parsed[field], expected);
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
      try {
        await worker.setParameters({ tessedit_pageseg_mode: '6' });
        text = await recognizeLabelImage(
          worker,
          buf,
          liveImages.nutrition,
          Date.now() + 60_000
        );
      } finally {
        await worker.terminate();
      }
      const parsed = parseNutritionTable(text || '');
      for (const [field, expected] of Object.entries(liveExpected.nutrition)) {
        check(`${context} OCR`, field, parsed?.[field], expected);
      }
    } catch (e) {
      failed++;
      failures.push(`${context} — nutrition OCR threw: ${e.message}`);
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
await runCompositionMergeTest();

for (const file of files) {
  const fixture = JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8'));
  const before = failed;
  runOcrSamples(fixture);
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

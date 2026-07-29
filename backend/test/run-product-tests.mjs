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
import { parseNutritionTable } from '../scoring/nutritionParse.js';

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

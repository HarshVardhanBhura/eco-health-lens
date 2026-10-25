import { extractBarcodeFromText, isValidEan13 } from '../scoring/nutritionParse.js';
import { createMemoizedOcrWorker, memoKey, ocrMemo } from './ocrMemo.js';

const ZXING_OPTIONS = {
  tryHarder: true,
  formats: ['EAN-13', 'EAN-8', 'UPC-A', 'UPC-E'],
  maxNumberOfSymbols: 2,
};

/**
 * Decode barcodes from an image buffer using zxing-wasm (real 1D decoder,
 * ~200 ms per image — far more reliable than digit OCR on bar patterns).
 * Decodes are memoized by image bytes (see ocrMemo.js).
 * @param {Buffer} buffer
 * @returns {Promise<string[]>}
 */
async function decodeBarcodesWithZxing(buffer) {
  const key = memoKey('zxing', buffer, ZXING_OPTIONS);
  const memoized = ocrMemo.get(key);
  if (memoized) return [...memoized];
  let readBarcodes;
  try {
    ({ readBarcodes } = await import('zxing-wasm/reader'));
  } catch {
    return [];
  }
  try {
    const results = await readBarcodes(new Blob([buffer]), ZXING_OPTIONS);
    const codes = (results || [])
      .filter((r) => r?.isValid && /^\d{8,13}$/.test(r.text || ''))
      .map((r) => r.text);
    ocrMemo.set(key, codes);
    return codes;
  } catch {
    return [];
  }
}

/**
 * @param {string} digits
 */
function isTrustedBarcode(digits) {
  if (!/^\d{8,13}$/.test(digits)) return false;
  // Always require a valid EAN-13 checksum for 13-digit codes.
  if (digits.length === 13) return isValidEan13(digits);
  // 12-digit UPC-A / specialty pack codes (e.g. Urban Platter 7010…): prefer
  // checksum-valid UPC, but still accept decoder hits — house barcodes often
  // fail retail checksum yet match OFF / pack print exactly.
  if (digits.length === 12) {
    // Require a valid UPC-A checksum. Accepting any 12-digit zxing hit lets
    // pack-photo noise (lot numbers, FSSAI fragments) override Amazon's UPC.
    return isValidEan13(`0${digits}`);
  }
  // 8-digit OCR hits are usually FSSAI/licence noise on pack photos — never
  // use them for OFF lookup (real India retail EANs are 13-digit 890…).
  if (digits.length === 8) return false;
  return false;
}

/**
 * Retail barcodes zxing finds in one image — the decoder only, without the
 * digit-OCR fallback (too slow and noisy for background gallery scans). On a
 * whole back-of-pack photo the barcode is often too small to decode, so the
 * bottom of the pack, where it usually sits, is also tried enlarged.
 * @param {Buffer} buffer
 */
export async function decodeTrustedBarcodes(buffer) {
  const whole = (await decodeBarcodesWithZxing(buffer)).filter(isTrustedBarcode);
  if (whole.length) return whole;
  for (const region of await bottomRegions(buffer)) {
    const codes = (await decodeBarcodesWithZxing(region)).filter(isTrustedBarcode);
    if (codes.length) return codes;
  }
  return [];
}

/**
 * Bottom half, then its right and left quarters at twice the size.
 * @param {Buffer} buffer
 * @returns {Promise<Buffer[]>}
 */
async function bottomRegions(buffer) {
  try {
    const sharp = (await import('sharp')).default;
    const { width, height } = await sharp(buffer).metadata();
    if (!width || !height || width < 200 || height < 200) return [];
    const half = Math.floor(height / 2);
    const crop = (left, w, scale) =>
      sharp(buffer)
        .extract({ left, top: half, width: w, height: height - half })
        .resize({ width: Math.round(w * scale) })
        .jpeg({ quality: 92 })
        .toBuffer();
    const quarter = Math.floor(width / 2);
    return await Promise.all([crop(0, width, 1), crop(quarter, width - quarter, 2), crop(0, quarter, 2)]);
  } catch {
    return [];
  }
}

/**
 * Prefer India FMCG EANs (890…) and longer checksum-valid codes.
 * @param {string[]} barcodes
 * @param {{ fromBarcodeRole?: Set<string> }} [opts]
 */
function pickPreferredBarcode(barcodes, opts = {}) {
  const list = [...new Set(barcodes.filter(Boolean))];
  if (!list.length) return null;
  const fromRole = opts.fromBarcodeRole || new Set();
  const rank = (b) =>
    (fromRole.has(b) ? 100 : 0) +
    (b.length === 13 && b.startsWith('890') ? 50 : 0) +
    (b.length === 13 && isValidEan13(b) ? 20 : 0) +
    b.length;
  return list.sort((a, b) => rank(b) - rank(a))[0] || null;
}

/**
 * Barcode extraction from pack photos: zxing-wasm decode first (cheap and
 * accurate), then a digit-only Tesseract pass for the printed digits under
 * the bars. Run before OFF lookup.
 * @param {Array<{ base64: string, mimeType?: string, url?: string, barcodeImage?: boolean }>} imageBuffers
 * @param {{ maxImages?: number }} [options]
 */
export async function extractBarcodesFromBuffers(imageBuffers, options = {}) {
  const maxImages = options.maxImages ?? 8;
  const buffers = [...(imageBuffers || [])]
    .sort(
      (a, b) =>
        (b.barcodeImage ? 2 : 0) +
        (b.nutritionImage ? 1 : 0) -
        ((a.barcodeImage ? 2 : 0) + (a.nutritionImage ? 1 : 0))
    )
    .slice(0, maxImages);

  if (!buffers.length) return { barcode: null, barcodes: [], sources: [] };

  /** @type {Set<string>} */
  const barcodesFound = new Set();
  /** @type {Set<string>} */
  const fromBarcodeRole = new Set();

  const decoded = [];
  for (const bufImg of buffers) {
    if (!bufImg?.base64) continue;
    let buffer;
    try {
      buffer = Buffer.from(bufImg.base64, 'base64');
    } catch {
      continue;
    }
    decoded.push({ bufImg, buffer });
    const codes = await decodeBarcodesWithZxing(buffer);
    for (const code of codes) {
      if (!isTrustedBarcode(code)) continue;
      barcodesFound.add(code);
      // Only dedicated barcode-role slides get priority — barcodeImage is also
      // set on back-of-pack buffers which may carry a related-SKU EAN.
      if (bufImg.imageRole === 'barcode') {
        fromBarcodeRole.add(code);
      }
    }
  }

  // Only fall back to digit OCR when the real decoder found nothing — OCR of
  // bar patterns misreads licence numbers and stray digits as barcodes.
  if (!barcodesFound.size && decoded.length) {
    let createWorker;
    try {
      ({ createWorker } = await import('tesseract.js'));
    } catch {
      createWorker = null;
    }
    if (createWorker) {
      let worker;
      try {
        worker = createMemoizedOcrWorker(() => createWorker('eng'));
        await worker.setParameters({
          tessedit_pageseg_mode: '6',
          tessedit_char_whitelist: '0123456789',
        });
        for (const { buffer, bufImg } of decoded) {
          const result = await worker.recognize(buffer);
          const text = result?.data?.text || '';
          const b = extractBarcodeFromText(text);
          if (b && isTrustedBarcode(b)) {
            barcodesFound.add(b);
            if (bufImg.imageRole === 'barcode') fromBarcodeRole.add(b);
          }
          const compact = text.replace(/\D/g, '');
          for (const m of compact.match(/890\d{10}/g) || []) {
            if (isValidEan13(m)) {
              barcodesFound.add(m);
              if (bufImg.imageRole === 'barcode') fromBarcodeRole.add(m);
            }
          }
          // Standalone 12-digit UPC tokens only (not every compact substring).
          for (const m of text.match(/\b\d{12}\b/g) || []) {
            if (isTrustedBarcode(m)) {
              barcodesFound.add(m);
              if (bufImg.imageRole === 'barcode') fromBarcodeRole.add(m);
            }
          }
          if (barcodesFound.size) break;
        }
      } finally {
        if (worker) {
          try {
            await worker.terminate();
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  const barcodes = [...barcodesFound];
  const barcode = pickPreferredBarcode(barcodes, { fromBarcodeRole });


  if (barcode) {
    console.info('[EcoHealth] barcode scan found:', barcode);
  }

  return {
    barcode,
    barcodes,
    sources: barcodes.length ? ['barcode_scan'] : [],
  };
}

/**
 * @param {object | null | undefined} product Open Food Facts product
 */
export function offHasUsableNutrition(product) {
  if (!product) return false;
  const n = product.nutriments || {};
  // "unknown"/"not-applicable" grades are OFF placeholders, not data.
  const realGrade = /^[a-e]$/i.test(product.nutriscore_grade || '');
  // Energy alone (or energy+fat) is a stub — without carbs/protein/sugar the
  // health score is skewed, so keep OCR running to fill the gaps.
  const hasCoreMacros =
    n['energy-kcal_100g'] != null &&
    (n.proteins_100g != null || n.carbohydrates_100g != null) &&
    n.sugars_100g != null;
  return realGrade || hasCoreMacros;
}

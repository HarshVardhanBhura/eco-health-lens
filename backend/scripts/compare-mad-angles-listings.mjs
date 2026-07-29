/**
 * Compare two Mad Angles listings: gallery OCR + barcode + OFF.
 */
import { createWorker } from 'tesseract.js';
import { recognizeLabelImage, scoreLabelOcrText } from '../services/labelOcr.js';
import {
  parseBestNutritionBlock,
  nutritionFieldCount,
  extractIngredientsFromOcr,
  extractBarcodeFromText,
} from '../scoring/nutritionParse.js';
import { extractBarcodesFromBuffers } from '../services/barcodeScan.js';
import { fetchFirstByBarcodes, mapOffToEnrichment } from '../services/openFoodFacts.js';
import { offHasUsableNutrition } from '../services/barcodeScan.js';
import { sanitizeIngredientsText, scoreAdditives } from '../scoring/ingredients.js';
import sharp from 'sharp';

const listings = [
  {
    label: 'listing-1 (04GoG9dB)',
    asin: 'B07RQKHTCK',
    urls: [
      'https://m.media-amazon.com/images/I/41cbvDFoqYL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51OMUn8mlUL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51EGB01sLGL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51WzQBaWF2L._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51nZo5RKqdL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/41ZPkDgL0NL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51hDeTtlRNL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/31hkRYDVzNL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51PRIJsbX5L._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51f3hu7vTrL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/61VT+XovRAL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51LgmruRh0L._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51g+1pgCpJL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/61n5VlRB+BL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/313TopjrPaL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/71eRrksWNgL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/71lzv7YikvL._UX1500_.jpg',
    ],
  },
  {
    label: 'listing-2 (0b9QhYK1)',
    asin: 'B00UN7YEUM',
    urls: [
      // 64g listing — common gallery IDs from Amazon IN (to be validated live)
      'https://m.media-amazon.com/images/I/41cbvDFoqYL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51OMUn8mlUL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51EGB01sLGL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51WzQBaWF2L._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51nZo5RKqdL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/41ZPkDgL0NL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51hDeTtlRNL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/31hkRYDVzNL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51PRIJsbX5L._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51f3hu7vTrL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/61VT+XovRAL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51LgmruRh0L._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51g+1pgCpJL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/61n5VlRB+BL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/313TopjrPaL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/71eRrksWNgL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/71lzv7YikvL._UX1500_.jpg',
      // 64g-specific candidates (discovered via product search)
      'https://m.media-amazon.com/images/I/51x0YqJqZBL._UX1500_.jpg',
      'https://m.media-amazon.com/images/I/51x0YqJqZBL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51x0YqJqZBL._AC_SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51x0YqJqZBL.jpg',
      'https://m.media-amazon.com/images/I/51x0YqJqZBL._SX679_SY679_CR,0,0,679,679_.jpg',
    ],
  },
];

const worker = await createWorker('eng');
await worker.setParameters({ tessedit_pageseg_mode: '6' });

for (const listing of listings) {
  console.log(`\n========== ${listing.label} ASIN ${listing.asin} ==========`);
  const seen = new Set();
  let bestNut = { fields: 0, id: '', parsed: null };
  let bestBc = { barcode: null, id: '' };
  const barcodesFound = new Set();

  for (const url of listing.urls) {
    const id = url.match(/\/I\/([^._]+)/)?.[1] || '?';
    if (seen.has(id)) continue;
    seen.add(id);

    const res = await fetch(url);
    if (!res.ok) {
      console.log(`  ${id}: HTTP ${res.status}`);
      continue;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const meta = await sharp(buf).metadata();
    const bc = await extractBarcodesFromBuffers([
      { base64: buf.toString('base64'), url, barcodeImage: true, imageRole: 'barcode' },
    ]);
    if (bc.barcode) {
      barcodesFound.add(bc.barcode);
      if (!bestBc.barcode) bestBc = { barcode: bc.barcode, id };
    }

    const text = await recognizeLabelImage(worker, buf, url, Date.now() + 25_000);
    const sc = scoreLabelOcrText(text);
    const parsed = parseBestNutritionBlock(text);
    const fields = nutritionFieldCount(parsed);
    const textBc = extractBarcodeFromText(text);
    if (textBc) barcodesFound.add(textBc);
    const ing = sanitizeIngredientsText(extractIngredientsFromOcr(text));
    const palm = scoreAdditives(ing).flags.some((f) => /palm/i.test(f.name));

    console.log(
      `  ${id} ${meta.width}x${meta.height} score=${sc.score} fields=${fields}` +
        (bc.barcode ? ` zxing=${bc.barcode}` : '') +
        (textBc ? ` ocrEan=${textBc}` : '') +
        (palm ? ' palm=yes' : '')
    );
    if (fields > bestNut.fields || (fields === bestNut.fields && sc.score > (bestNut.score || 0))) {
      bestNut = { fields, id, parsed, score: sc.score };
    }
  }

  console.log('  BEST nutrition:', bestNut.id, bestNut.fields, JSON.stringify(bestNut.parsed));
  console.log('  BEST zxing barcode:', bestBc.id, bestBc.barcode);
  console.log('  All barcodes:', [...barcodesFound]);

  for (const bc of [...barcodesFound]) {
    const off = await fetchFirstByBarcodes([bc]);
    if (!off) {
      console.log(`  OFF ${bc}: NO MATCH`);
      continue;
    }
    const usable = offHasUsableNutrition(off.product);
    const mapped = mapOffToEnrichment(off.product);
    console.log(
      `  OFF ${bc}: grade=${mapped.nutriscore_grade} nova=${mapped.nova_group} usable=${usable} energy=${mapped.nutrition?.energy_kcal}`
    );
  }
}

await worker.terminate();

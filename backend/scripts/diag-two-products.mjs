/** Diagnose both reported products: gallery OCR + barcode. */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createWorker } from 'tesseract.js';
import { recognizeLabelImage } from '../services/labelOcr.js';
import { parseBestNutritionBlock, nutritionFieldCount } from '../scoring/nutritionParse.js';
import { extractBarcodesFromBuffers } from '../services/barcodeScan.js';
import { scoreLabelOcrText } from '../services/labelOcr.js';

const products = [
  {
    asin: 'B07VGMYM15',
    name: 'Bingo Chilli Sprinkled',
    urls: [
      'https://m.media-amazon.com/images/I/51J5yUMLdgL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51ezu7YzowL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/41Inh2DwznL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/5142IltlTUL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51hJtTyOppL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51Huf+0emZL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/31d7ehhjNRL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51vm3I4SyJL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51K4yOB31PL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/41D9j-8lQSL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51HJ3728w-L._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/41AXt6ckyvL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/417Ip0IVFIL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/41+Lz4EmTpL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/416Kwc8-UXL._SL1500_.jpg',
    ],
  },
  {
    asin: 'B07RQKHTCK',
    name: 'Bingo Mad Angles Achaari Masti',
    urls: [
      'https://m.media-amazon.com/images/I/41cbvDFoqYL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51OMUn8mlUL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51EGB01sLGL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51WzQBaWF2L._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51nZo5RKqdL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/41ZPkDgL0NL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51hDeTtlRNL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/31hkRYDVzNL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51PRIJsbX5L._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51f3hu7vTrL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/61VT+XovRAL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51LgmruRh0L._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/51g+1pgCpJL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/61n5VlRB+BL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/313TopjrPaL._SL1500_.jpg',
      'https://m.media-amazon.com/images/I/71eRrksWNgL._SL1500_.jpg',
    ],
  },
];

const outDir = join(process.env.TEMP || '/tmp', 'eco-diag');
mkdirSync(outDir, { recursive: true });

const worker = await createWorker('eng');
await worker.setParameters({ tessedit_pageseg_mode: '6' });

for (const prod of products) {
  console.log(`\n========== ${prod.name} (${prod.asin}) ==========`);
  let best = { fields: 0, score: 0, id: '', parsed: null };
  for (const url of prod.urls) {
    const id = url.match(/\/I\/([^._]+)/)?.[1] || '?';
    try {
      const res = await fetch(url);
      if (!res.ok) {
        console.log(`  ${id}: HTTP ${res.status}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const bc = await extractBarcodesFromBuffers([
        { base64: buf.toString('base64'), url, barcodeImage: true, imageRole: 'barcode' },
      ]);
      const text = await recognizeLabelImage(worker, buf, url, Date.now() + 45_000);
      const sc = scoreLabelOcrText(text);
      const parsed = parseBestNutritionBlock(text);
      const fields = nutritionFieldCount(parsed);
      const bcStr = bc.barcode ? ` EAN=${bc.barcode}` : '';
      console.log(
        `  ${id}: score=${sc.score} fields=${fields} conf=${sc.confident}${bcStr}`,
        fields >= 3 ? JSON.stringify(parsed) : ''
      );
      if (fields > best.fields || (fields === best.fields && sc.score > best.score)) {
        best = { fields, score: sc.score, id, parsed, bc: bc.barcode };
      }
    } catch (e) {
      console.log(`  ${id}: ERR ${e.message}`);
    }
  }
  console.log('  BEST:', best.id, JSON.stringify(best.parsed), best.bc || '');
}

await worker.terminate();

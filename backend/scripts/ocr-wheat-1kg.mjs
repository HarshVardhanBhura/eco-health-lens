import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createWorker } from 'tesseract.js';
import { extractLabelRegionBuffers } from '../services/labelPreprocess.js';
import {
  parseBestNutritionBlock,
  isConfidentLabelNutrition,
  nutritionFieldCount,
  extractBarcodeFromText,
  hasPackLabelSection,
} from '../scoring/nutritionParse.js';
import { extractBarcodesFromBuffers } from '../services/barcodeScan.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(__dirname, '../data/tmp-wheat-1kg');

const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg'));
const worker = await createWorker('eng');
await worker.setParameters({ tessedit_pageseg_mode: '6' });

for (const file of files) {
  const buf = fs.readFileSync(path.join(dir, file));
  console.log('\n====', file, 'size', buf.length, '====');

  // Full-frame flat OCR
  const flat = (await worker.recognize(buf)).data.text || '';
  const flatParsed = parseBestNutritionBlock(flat);
  console.log(
    'flat:',
    'hint?',
    hasPackLabelSection(flat),
    'fields',
    nutritionFieldCount(flatParsed),
    'conf',
    isConfidentLabelNutrition(flatParsed, flat),
    'parsed',
    flatParsed
  );
  console.log('flat preview:', flat.replace(/\s+/g, ' ').slice(0, 180));
  console.log('flat barcode text:', extractBarcodeFromText(flat));

  // Region OCR (server path)
  const regions = await extractLabelRegionBuffers(buf, { url: file });
  let best = { fields: 0, parsed: null, preview: '', idx: -1 };
  for (let i = 0; i < regions.length; i++) {
    const text = (await worker.recognize(regions[i])).data.text || '';
    const parsed = parseBestNutritionBlock(text);
    const fields = nutritionFieldCount(parsed);
    if (fields > best.fields) {
      best = {
        fields,
        parsed,
        preview: text.replace(/\s+/g, ' ').slice(0, 160),
        idx: i,
        conf: isConfidentLabelNutrition(parsed, text),
        barcode: extractBarcodeFromText(text),
      };
    }
  }
  console.log('best region', best.idx, '/', regions.length, best);

  // zxing on full
  const b64 = buf.toString('base64');
  const scan = await extractBarcodesFromBuffers([
    { base64: b64, mimeType: 'image/jpeg', barcodeImage: true, imageRole: 'barcode' },
  ]);
  console.log('zxing:', scan);
}

await worker.terminate();

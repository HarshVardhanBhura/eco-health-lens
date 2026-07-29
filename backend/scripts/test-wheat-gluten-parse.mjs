import {
  normalizeOcrText,
  parseBestNutritionBlock,
  isConfidentLabelNutrition,
  nutritionFieldCount,
  sanitizeNutritionPer100g,
} from '../scoring/nutritionParse.js';
import { scoreLabelOcrText } from '../services/labelOcr.js';
import { createWorker } from 'tesseract.js';
import fs from 'fs';
import { extractLabelRegionBuffers } from '../services/labelPreprocess.js';

const ocr = `Nutrition Facts
Serving size (10g) (Per 100g)
100 servings per pack
Energy (kcal) 370
Total Fat 29 1%
Saturated Fat 0.39 1%
Trans Fat 0g
Cholesterol Omg 0%
Sodium 30mg 1%
Total Carbohydrate 14g
Dietary Fiber < 1g
Total Sugars 0g
Added Sugars 0g 0%
Protein 759
`;
const norm = normalizeOcrText(ocr);
console.log('NORM:\n', norm);
const parsed = parseBestNutritionBlock(norm);
console.log('parsed', parsed);
console.log('sanitized', sanitizeNutritionPer100g(parsed));
console.log('fields', nutritionFieldCount(parsed), 'conf', isConfidentLabelNutrition(parsed, norm));
console.log('score', scoreLabelOcrText(norm));

const buf = fs.readFileSync(new URL('../data/tmp-wheat-1kg/71dDdI6gIwL.jpg', import.meta.url));
const worker = await createWorker('eng');
const regions = await extractLabelRegionBuffers(buf, { url: '71dDdI6gIwL.jpg' });
let best = { score: -1 };
for (let i = 0; i < regions.length; i++) {
  for (const psm of ['6', '4']) {
    await worker.setParameters({ tessedit_pageseg_mode: psm });
    const text = (await worker.recognize(regions[i])).data.text || '';
    const sc = scoreLabelOcrText(text);
    if (sc.score > best.score) best = { ...sc, idx: i, psm };
  }
}
console.log('\nBEST LIVE OCR region', best.idx, 'psm', best.psm, 'score', best.score);
console.log('nutrition', best.nutrition);
console.log('confident', best.confident);
await worker.terminate();

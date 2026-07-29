import fs from 'fs';
import { createWorker } from 'tesseract.js';
import { recognizeLabelImage, scoreLabelOcrText } from '../services/labelOcr.js';
import {
  nutritionFieldCount,
  extractIngredientsFromOcr,
  refineEnergyFromLabel,
} from '../scoring/nutritionParse.js';
import { sanitizeIngredientsText, scoreAdditives } from '../scoring/ingredients.js';
import { readBarcodes } from 'zxing-wasm/reader';

const shot =
  'C:/Users/Harsh/.cursor/projects/d-Karsar-Chrome-Extension-Eco-Friendly/assets/c__Users_Harsh_AppData_Roaming_Cursor_User_workspaceStorage_956126d0c7f755218625fccdd7d07d42_images_image-7674d266-0d25-43b6-994b-2d526ce370f2.png';

const buf = fs.readFileSync(shot);
console.log('screenshot bytes', buf.length);

const w = await createWorker('eng');
await w.setParameters({ tessedit_pageseg_mode: '6' });

const text = await recognizeLabelImage(w, buf, 'chilli-bop-screenshot.png', Date.now() + 35000);
const scored = scoreLabelOcrText(text);
let n = scored.nutrition;
if (n) n = refineEnergyFromLabel(text, n);
const fields = nutritionFieldCount(n);
const ing = sanitizeIngredientsText(extractIngredientsFromOcr(text));
const add = scoreAdditives(ing);
const bc = await readBarcodes(new Blob([buf]), {
  tryHarder: true,
  formats: ['EAN-13'],
  maxNumberOfSymbols: 2,
});

console.log('=== OCR ON YOUR SCREENSHOT (clear back-of-pack) ===');
console.log('score', scored.score, 'confident', scored.confident, 'fields', fields);
console.log('nutrition', JSON.stringify(n));
console.log('ingredients', ing.slice(0, 350) || '(none)');
console.log('palm flags', JSON.stringify(add.flags));
console.log(
  'barcode',
  (bc || []).filter((r) => r.isValid).map((r) => r.text)
);
console.log('signals', {
  nutrition: /nutrition/i.test(text),
  energy: /energy/i.test(text),
  '571': /571/.test(text),
  '542': /542/.test(text),
  fat334: /33[.,]?4/.test(text),
  palm: /palm/i.test(text),
});
console.log('--- raw ---');
console.log(text.replace(/\s+/g, ' ').trim().slice(0, 900));
await w.terminate();

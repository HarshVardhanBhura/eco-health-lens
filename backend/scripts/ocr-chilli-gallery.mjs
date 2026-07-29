import { createWorker } from 'tesseract.js';
import { recognizeLabelImage, scoreLabelOcrText } from '../services/labelOcr.js';
import {
  nutritionFieldCount,
  extractIngredientsFromOcr,
  refineEnergyFromLabel,
} from '../scoring/nutritionParse.js';
import { sanitizeIngredientsText } from '../scoring/ingredients.js';

const ids = [
  '51ezu7YzowL',
  '51K4yOB31PL',
  '5142IltlTUL',
  '51Huf+0emZL',
  '81oQOYKZHxL',
  '6105Uf5JwzL',
  '71XLL1TsOTL',
  '51HJ3728w-L',
  '41AXt6ckyvL',
  '41+Lz4EmTpL',
];

const w = await createWorker('eng');
await w.setParameters({ tessedit_pageseg_mode: '6' });

let best = null;
for (const id of ids) {
  const url = `https://m.media-amazon.com/images/I/${id}._SL1500_.jpg`;
  const res = await fetch(url);
  if (!res.ok) {
    console.log(id, 'HTTP', res.status);
    continue;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const text = await recognizeLabelImage(w, buf, `${id}.jpg`, Date.now() + 30000);
  const scored = scoreLabelOcrText(text);
  let n = scored.nutrition;
  if (n) n = refineEnergyFromLabel(text, n);
  const fields = nutritionFieldCount(n);
  const ing = sanitizeIngredientsText(extractIngredientsFromOcr(text));
  console.log(
    id,
    'fields=' + fields,
    'score=' + scored.score,
    'has571=' + /571/.test(text),
    'hasNutrition=' + /nutrition/i.test(text)
  );
  console.log('  n', JSON.stringify(n));
  if (!best || fields > best.fields) best = { id, fields, n, score: scored.score, ing };
}
console.log('BEST', JSON.stringify(best));
await w.terminate();

import { scoreLabelOcrText } from '../services/labelOcr.js';
import fs from 'fs';
import { createWorker } from 'tesseract.js';
import { recognizeLabelImage } from '../services/labelOcr.js';
import { extractFromProductImages } from '../services/imageOcr.js';

const garbled = `NUTRITIONAL INFORMATIONAA SERVE SIZE 20g**
Nutrients Per100g %RDA Per Serve
Energy 546 keal 5%
Protein 694g
Carbohydrate 5499
Total Sugars 11g
Added Sugars 079 0.3%
Total Fat 332g 10%
14.9 g% 14%
Saturated Fat OR OR 76g 7%
Trans Fat 01g 1%
Sodium 663 mg 7%`;

const sc = scoreLabelOcrText(garbled);
console.log('garbled parse', sc.score, sc.confident, sc.nutrition);

const buf = fs.readFileSync('./data/tmp-lays-magic/713sNNZYajL.jpg');
const worker = await createWorker('eng');
const text = await recognizeLabelImage(worker, buf, '713sNNZYajL.jpg', Date.now() + 90000);
console.log('\nfull label OCR:\n', text?.slice(0, 500));
console.log('scored', scoreLabelOcrText(text || '').nutrition);
await worker.terminate();

const full = await extractFromProductImages([], {
  imageBuffers: [
    {
      base64: buf.toString('base64'),
      mimeType: 'image/jpeg',
      url: 'https://m.media-amazon.com/images/I/713sNNZYajL._UX1500_.jpg',
      nutritionImage: true,
      imageRole: 'nutrition_table',
      triageScore: 90,
    },
  ],
  autoNutritionOcr: true,
  ocrBudgetMs: 60000,
});
console.log('\nextract', full?.nutrition);

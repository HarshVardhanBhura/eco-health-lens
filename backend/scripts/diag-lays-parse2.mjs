import {
  normalizeOcrText,
  parseBestNutritionBlock,
  sanitizeNutritionPer100g,
} from '../scoring/nutritionParse.js';
import { scoreLabelOcrText } from '../services/labelOcr.js';

const garbled = `NUTRITIONAL INFORMATIONAA SERVE SIZE 20g**
Nutrients Per100g %RDA Per Serve
Energy 546 keal 5%
Protein 694g
Carbohydrate 5499
Total Sugars 11g
Added Sugars 079 0.3%
Total Fat 332g 10%
Saturated Fat 14.9 g 14%
Trans Fat 01g 1%
Sodium 663 mg 7%`;

console.log('NORM\n', normalizeOcrText(garbled));
console.log('parse', parseBestNutritionBlock(garbled));
console.log('score', scoreLabelOcrText(garbled).nutrition);

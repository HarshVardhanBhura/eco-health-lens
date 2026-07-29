import { readFileSync, writeFileSync } from 'fs';

let src = readFileSync('./scoring/nutritionParse.js', 'utf8');
if (!src.includes('export function parseLineBasedNutrition')) {
  src = src.replace('function parseLineBasedNutrition', 'export function parseLineBasedNutrition');
  writeFileSync('./scoring/nutritionParse.js', src);
}

const {
  parseLineBasedNutrition,
  parseNutritionTable,
  normalizeOcrText,
  parseBestNutritionBlock,
} = await import('../scoring/nutritionParse.js');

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

const norm = normalizeOcrText(garbled);
console.log('line', parseLineBasedNutrition(norm));
console.log('table', parseNutritionTable(garbled));
console.log('best', parseBestNutritionBlock(garbled));

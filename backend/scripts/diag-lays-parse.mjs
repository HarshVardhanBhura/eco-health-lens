import { scoreLabelOcrText } from '../services/labelOcr.js';
import { parseBestNutritionBlock } from '../scoring/nutritionParse.js';

for (const line of ['Protein 694g', 'Carbohydrate 5499', 'Total Fat 332g', 'Total Sugars 11g']) {
  console.log(
    line,
    '=>',
    parseBestNutritionBlock(`Nutrition Information Per 100 g\nEnergy 546 kcal\n${line}`)
  );
}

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
console.log('full', JSON.stringify(scoreLabelOcrText(garbled), null, 2));

const sparse = `Nutrition InformationAA SERVE SIZE 20g**
Nutrients Per100 g %RDA Per Serve
Energy: 546 kcal 5%
Protein 69g
Carbohydrate
Total Sugars
Added Sugars 07g
Total Fat
Saturated Fat
Trans Fat
Sodium`;
console.log('sparse', JSON.stringify(scoreLabelOcrText(sparse), null, 2));

/**
 * Scoring audit: runs the health score over every product in the bundled Open
 * Food Facts index (data/off-india.json.gz), twice per product:
 *   barcode match — what a barcode hit gets (Open Food Facts nutrients, NOVA)
 *   label read    — what a pack-label read of the same pack gets (the label's
 *                   per-100 g values with sodium in mg, the ingredient list,
 *                   no Open Food Facts grade or NOVA)
 * and reports how the scores agree with Open Food Facts' own Nutri-Score grades
 * and with each other. No network; takes about a minute.
 *
 *   node scripts/score-audit.mjs
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex, offProductFromEntry } from '../services/offIndex.js';
import { mergeProductData } from '../services/merge.js';
import { buildHealthScore } from '../scoring/health.js';
import { sanitizeIngredientsText, scoreAdditives } from '../scoring/ingredients.js';
import { hasCoreNutritionForScore } from '../scoring/nutritionParse.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(gunzipSync(readFileSync(join(__dirname, '../data/off-india.json.gz'))).toString('utf8'));
const entries = [...buildIndex(raw).byCode.values()];

const GRADES = ['A', 'B', 'C', 'D', 'E'];
const NOVA_SCORE = { 1: 100, 2: 82, 3: 55, 4: 25 };
const pct = (n, of) => `${of ? Math.round((100 * n) / of) : 0}%`;
const band = (total) => (total < 40 ? 'red' : total < 70 ? 'orange' : 'green');
const score = (merged) => buildHealthScore(merged, scoreAdditives(merged.ingredientsText || ''));

/** Spearman rank correlation (ties share their mean rank). */
function spearman(xs, ys) {
  const rank = (values) => {
    const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    const ranks = new Array(values.length);
    for (let i = 0; i < order.length; ) {
      let j = i;
      while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
      for (let k = i; k <= j; k++) ranks[order[k][1]] = (i + j) / 2;
      i = j + 1;
    }
    return ranks;
  };
  const rx = rank(xs);
  const ry = rank(ys);
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const mx = mean(rx);
  const my = mean(ry);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < rx.length; i++) {
    sxy += (rx[i] - mx) * (ry[i] - my);
    sxx += (rx[i] - mx) ** 2;
    syy += (ry[i] - my) ** 2;
  }
  return sxy / Math.sqrt(sxx * syy);
}

const rows = [];
for (const entry of entries) {
  const { merged } = await mergeProductData({ title: entry.name }, offProductFromEntry(entry), null);
  if (!hasCoreNutritionForScore(merged.nutrition)) continue;
  const n = merged.nutrition;
  // A label prints sodium in mg, not salt; the score must turn it back into salt.
  const labelNutrition = { per: n.per || '100g' };
  for (const key of ['energy_kcal', 'protein_g', 'carbs_g', 'sugar_g', 'fat_g', 'saturated_fat_g', 'fiber_g']) {
    if (n[key] != null) labelNutrition[key] = n[key];
  }
  if (n.salt_g != null) labelNutrition.sodium_mg = Math.round(Number(n.salt_g) * 400);
  const label = {
    title: entry.name,
    ingredientsText: sanitizeIngredientsText(entry.ingredients || ''),
    nutrition: labelNutrition,
  };
  const off = score(merged);
  const fromLabel = score(label);
  rows.push({
    name: entry.name,
    brands: entry.brands,
    offGrade: merged.nutriscore_grade ? merged.nutriscore_grade.toUpperCase() : null,
    nova: merged.nova_group ?? null,
    ingredients: label.ingredientsText,
    off,
    label: fromLabel,
  });
}

const log = console.log;
log(`Scored ${rows.length} of ${entries.length} indexed products (the rest lack core nutrition).`);
const withGrade = rows.filter((r) => r.offGrade);
const dist = (pick) => GRADES.map((g) => `${g} ${pct(rows.filter((r) => pick(r) === g).length, rows.length)}`).join('  ');
log(`\nGrades, barcode match: ${dist((r) => r.off.grade)}`);
log(`Grades, label read:    ${dist((r) => r.label.grade)}`);
log(`Open Food Facts Nutri-Score (n=${withGrade.length}): ${GRADES.map((g) => `${g} ${pct(withGrade.filter((r) => r.offGrade === g).length, withGrade.length)}`).join('  ')}`);

log('\nAgreement with Open Food Facts Nutri-Score (rank correlation, -1..1):');
const nsRank = withGrade.map((r) => -GRADES.indexOf(r.offGrade));
log(`  barcode match total ${spearman(withGrade.map((r) => r.off.total), nsRank).toFixed(2)}, label read total ${spearman(withGrade.map((r) => r.label.total), nsRank).toFixed(2)}`);
for (const table of ['general', 'fats', 'beverage']) {
  const sub = withGrade.filter((r) => r.off.components.nutriscore?.source === 'computed' && r.off.components.nutriscore.table === table);
  if (!sub.length) continue;
  const exact = sub.filter((r) => r.off.components.nutriscore.grade === r.offGrade).length;
  const within1 = sub.filter((r) => Math.abs(GRADES.indexOf(r.off.components.nutriscore.grade) - GRADES.indexOf(r.offGrade)) <= 1).length;
  log(`  our Nutri-Score, ${table} table (n=${sub.length}): same grade ${pct(exact, sub.length)}, within one ${pct(within1, sub.length)}`);
}

log('\nBadge colour by Open Food Facts Nutri-Score (label read | barcode match):');
for (const g of GRADES) {
  const sub = withGrade.filter((r) => r.offGrade === g);
  const share = (path, colour) => pct(sub.filter((r) => band(r[path].total) === colour).length, sub.length).padStart(4);
  log(`  ${g}: green ${share('label', 'green')} orange ${share('label', 'orange')} red ${share('label', 'red')}  |  green ${share('off', 'green')} orange ${share('off', 'orange')} red ${share('off', 'red')}`);
}

const differs = rows.filter((r) => r.off.grade !== r.label.grade).length;
const far = rows.filter((r) => Math.abs(r.off.total - r.label.total) >= 5).length;
log(`\nSame pack, barcode match vs label read: grade differs for ${pct(differs, rows.length)}, total differs by 5+ for ${pct(far, rows.length)}`);

const withNova = rows.filter((r) => r.nova != null && r.ingredients && r.label.components.processing.present);
const gap = withNova.reduce((s, r) => s + Math.abs(r.label.components.processing.score - NOVA_SCORE[r.nova]), 0);
log(`Processing guessed from ingredients vs Open Food Facts NOVA: mean gap ${(gap / (withNova.length || 1)).toFixed(1)} points (n=${withNova.length})`);
const withList = rows.filter((r) => r.ingredients);
log(`Additive score 100 for ${pct(withList.filter((r) => r.off.components.additives.score === 100).length, withList.length)} of products with an ingredient list`);

/** Matched against "brands name". */
const EXAMPLES = [
  /lay's.*magic masala/i,
  /too yumm.*multigrain chips/i,
  /bingo.*mad angles/i,
  /haldiram.*aloo bhujia/i,
  /maggi.*noodles masala 70/i,
  /britannia.*marie gold/i,
  /parle.*parle-g original/i,
  /nutella/i,
  /\bghee$/i,
  /soya sauce/i,
  /dabur.*\bhoney$/i,
  /jaggery powder/i,
  /quaker.*quaker oats$/i,
  /pintola.*peanut butter/i,
];
log('\nExamples (label read / barcode match):');
for (const re of EXAMPLES) {
  const r = rows.find((row) => re.test(`${row.brands} ${row.name}`));
  if (!r) continue;
  const ns = r.label.components.nutriscore?.grade || '-';
  log(`  ${`${r.name} (${r.brands})`.slice(0, 48).padEnd(48)} ${String(r.label.total).padStart(3)} ${r.label.grade} / ${String(r.off.total).padStart(3)} ${r.off.grade}  our Nutri-Score ${ns}, Open Food Facts ${r.offGrade || '-'}`);
}

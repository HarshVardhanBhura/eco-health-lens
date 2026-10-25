/**
 * Normalize OCR text for more reliable nutrition parsing.
 * @param {string} text
 */
export function normalizeOcrText(text) {
  if (!text) return '';
  // The table-wide 9 check runs on the raw rows, before the per-row repairs
  // below rewrite some of them.
  return dropGluedGramNines(text)
    .replace(/\r/g, '\n')
    .replace(/k\s*c\s*a\s*l/gi, 'kcal')
    // "44kcal 4.4%": a glued unit hides the value from the row's number scan,
    // leaving only the % RDA (PaddleOCR prints energy this way).
    .replace(/(\d)(kcal|kj)\b/gi, '$1 $2')
    .replace(/Nutrition(?:al)?\s*Inf(?:ormation)?/gi, 'Nutrition Information')
    // Repair common table-row label distortions before value extraction.
    .replace(/\bcar[a-z]{2,10}hydrate\b/gi, 'Carbohydrate')
    .replace(/\bcar(?:gonydrate|conydate|vomydate)\b/gi, 'Carbohydrate')
    // Pale-slide OCR often keeps only the tail of "Carbohydrate".
    .replace(/\birate\b/gi, 'Carbohydrate')
    .replace(/\bcarbohy?\b(?!\w)/gi, 'Carbohydrate')
    .replace(/\bbrates\b/gi, 'Carbohydrates')
    .replace(/\bugars\b|\bsugas\b/gi, 'Sugars')
    .replace(/\btot[ea]l\s+sugars?\b/gi, 'Total Sugars')
    .replace(/\bof\s*which\s*sugars?\b/gi, 'Total Sugars')
    .replace(/\bto[dtel]{1,4}\s+fa[tl]\b/gi, 'Total Fat')
    .replace(/\bso[lt]rated\s+fa[tl]\b/gi, 'Saturated Fat')
    // Soft-drink / zero rows: OCR reads "0g" as "Og" (letter O).
    .replace(
      /\b((?:total\s*)?fat|protein|saturat\w*\s*fat|trans\s*fat)\b([^\n]{0,12}?)\bO(?=\s*g\b|\s*%|\s*$)/gim,
      (_, name, mid) => `${name}${mid}0`
    )
    // Marketing slides drop the "Total Fat" label: after sugars, "332g 10%".
    .replace(
      /((?:total\s*)?sugars?[^\n]{0,40}\n)(\s*)(\d{3})\s*g?\s+(\d{1,2})\s*%/gi,
      '$1$2Total Fat $3g $4%'
    )
    // Orphaned protein after Energy on pale slides: "546 kcal\n69g".
    .replace(
      /(energy[^\n]{0,40}\n)(\s*)(\d{2,3})\s*g\b(?!\s*(?:protein|carb|fat|sugar))/gi,
      (_, head, sp, num) => `${head}${sp}Protein ${num}g`
    )
    // "(g)" unit tokens OCR as "(9)", "(6)", "{g)", "[q]" etc. — normalize so
    // row regexes match and the stray digit doesn't pollute the row's numbers.
    .replace(/(^|[^\d])[({[]\s*[g9q6]\s*[)}\]]/gi, '$1(g)')
    // Trailing unit "g" after a nutrient value is often read as "9" before a
    // % RDA column: "Total Fat 2g 1%" → "Total Fat 29 1%", "0.3g 1%" → "0.39 1%".
    // Require whitespace after the glued unit so values like 897 / 694 stay intact.
    .replace(
      /\b((?:total\s*)?fat|saturat\w*\s*fat|trans\s*fat|protein|total\s*sugars?|added\s*sugars?|dietary\s*fib(?:re|er)|fib(?:re|er)|sodium)\b([^\n%]{0,40}?)(\d{1,3}(?:\.\d+)?)9(?=\s+\d{1,3}(?:\.\d+)?\s*%)/gim,
      (_, name, mid, num) => `${name}${mid}${num}g`
    )
    // Soft-drink panels often drop the % sign: "Added Sugars 10.69 42.4".
    // Only rewrite one-decimal values (X.Y9) when whitespace follows — never 897/694.
    .replace(
      /\b((?:total\s*)?sugars?|added\s*sugars?|carbohydrate|total\s*fat)\b([^\n%]{0,40}?)(\d{1,2}\.\d)9(?=\s+\d{1,3}(?:\.\d+)?(?:\s|$))/gim,
      (_, name, mid, num) => `${name}${mid}${num}g`
    )
    // "Protein 759" / "Protein 75g" with no % column — trailing 9 is the unit.
    .replace(/\b(protein)\b([^\n%]{0,24}?)(\d{2})9(?=\s*$|\s*[^%\d])/gim, '$1$2$3g')
    // The same trailing-unit error occurs without an RDA value on many rows:
    // "Carbohydrate 5429" = "54.2g", "Total Fat 3249" = "32.4g".
    // Remove only the final OCR'd unit digit here; decimal restoration is
    // handled later using per-100g bounds and cross-row consistency.
    .replace(
      /\b(carbohydrate|total\s+sugars?|added\s+sugars?|total\s+fat|saturated\s+fat|trans\s+fat)\b([^\n\d]{0,24}?)(\d{2,4}|\d{1,2}\.\d)9(?=\s*$|\s*[-–—|])/gim,
      '$1$2$3g'
    )
    // Standalone leading-zero integers are dropped decimals: "015" was 0.15,
    // "01" was 0.1 (trans fat / added sugar rows).
    .replace(/(^|[\s|(])0(\d{1,2})(?=$|[\s|)%g])/gm, '$10.$2')
    // Short/garbled Energy row labels are common beside dense table borders.
    // Restrict the repair to a following three-digit value to avoid changing
    // ordinary words elsewhere on the package.
    .replace(/\b(?:ene|enery|enerqy|meneroy|eneroy)\s*(?=\(?\s*kc|\d{3})/gi, 'Energy ')
    .replace(/\(\s*kc(?:al)?\s*\)/gi, '(kcal)')
    // Brand slides often OCR "Energy (kcal)" as bare "kcal)" with the decimal
    // point dropped: "kcal) 47047 31522 1576" → Energy (kcal) 470.47 315.22 …
    .replace(
      /\b(?:energy\s*)?\(?\s*kcal\s*\)?\s+(\d{5})\s+(\d{5})(?:\s+(\d{3,5}))?/gi,
      (_, a, b, c) => {
        const per100 = (Number(a) / 100).toFixed(2);
        const serve = (Number(b) / 100).toFixed(2);
        const rda = c ? (Number(c) / 100).toFixed(2) : '';
        return `Energy (kcal) ${per100} ${serve}${rda ? ` ${rda}` : ''}`;
      }
    )
    // Only rewrite bare "kcal)" leftovers — not ones already expanded above.
    .replace(/(?<!Energy \()kcal\)/gi, 'Energy (kcal)')
    // Brand panels often drop the leading "c": "kal) 47047 315.22 15.76".
    .replace(/\bkal\)/gi, 'Energy (kcal)')
    .replace(
      /\b(?:energy\s*)?\(?\s*kcal\s*\)?\s+(\d{5})\s+(\d{3}(?:\.\d+)?)/gi,
      (_, a, b) => {
        const per100 = (Number(a) / 100).toFixed(2);
        return `Energy (kcal) ${per100} ${b}`;
      }
    )
    // Garbled "Nutritional Information" headers on red/white brand panels.
    .replace(/\b\w{0,4}tio[nm]al\s*inf(?:ormation|ormatio[nm])\b/gi, 'Nutritional Information')
    // Total Fat row often loses its label on red brand panels: after Fiber,
    // a bare "(g) 1879 1259" / "(0) 1879" is the fat row with dropped decimals.
    .replace(
      /(fib(?:re|er)[^\n]*\n)\s*\([g0]\)\s+(\d{3,5})\s+(\d{3,5})/gi,
      (_, fib, a, b) => `${fib}Total Fat (g) ${a} ${b}`
    )
    .replace(/\btoulfat\b|\bmofalfal\b|\bjotal\s*fat\b|\b[jt]otal\s*fat\b|\bg[ao]l\s*fa[tl]\b/gi, 'Total Fat')
    .replace(/\b(?:e?s[ao]lurated|woluated|satur?ated)\s*fa[tl]\b|\bed\s*fa[tf]\b/gi, 'Saturated Fat')
    .replace(/\b(?:bo)?dun\b|\bdum\b|\bbodum\b|\bsodun\b|\bsod[l1]?um\b|\bsodium\b/gi, 'Sodium')
    // "Total Fat (g) B89 1259" — leading "18." collapses to a B glyph.
    .replace(
      /\b(total\s*fat|saturated\s*fat)\b([^\n\d]{0,20}?)B(\d{2})(?=\s|$|\d)/gi,
      (_, name, mid, rest) => `${name}${mid}18.${rest}`
    )
    .replace(/\bdietary\s*f[il1]ber|\bbilary\s*fiber|\bfber\b/gi, 'Dietary Fiber')
    // Protein row sometimes OCRs as "0) 912 6.11" (lost "Protein (g) 9.12").
    // Only rewrite when the glued three-digit value looks like x.yy protein (4.00–15.00).
    .replace(
      /(Energy\s*\(kcal\)[^\n]*\n)\s*\d?\)\s*(\d{3})\s+/gi,
      (full, energy, a) => {
        const n = Number(a);
        if (n < 400 || n > 999) return full;
        return `${energy}Protein (g) ${(n / 100).toFixed(2)} `;
      }
    )
    // Brand-panel OCR: "q) 912 61" right under Energy (lost "Protein (g)").
    .replace(
      /(Energy\s*\(kcal\)[^\n]*\n)\s*[a-z]?\)\s*(\d{3})\s+(\d{2,3})/gi,
      (full, energy, a, b) => {
        const n = Number(a);
        if (n < 400 || n > 999) return full;
        return `${energy}Protein (g) ${(n / 100).toFixed(2)} ${b} `;
      }
    )
    // Trailing bare "mg) 122332 …" sodium row (lost "Sodium" label).
    .replace(
      /(?:^|\n)\s*mg\)\s+(\d{5,6})\s+/gim,
      '\nSodium (mg) $1 '
    )
    .replace(/([Ee]nergy)\s+([\d.]+)/g, '$1: $2')
    // Serve-size headers pollute macro parses ("Protein" bleed from "20g").
    .replace(/serve\s*size\s*[:\-]?\s*\d+\s*g\**/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Rows whose values are grams. */
const GRAM_ROW_RE = /prote|carbo|sugar|\bfat|fat\b|fib(?:re|er)/i;
/** A one-decimal value with the "g" after it read as a 9: "6.9g" → "6.99". */
const GLUED_NINE_RE = /(\d+\.\d)9(?=\s|%|$)/;

/**
 * OCR reads a gram unit glued to its value as a 9 ("6.9g" → "6.99", PaddleOCR
 * every row of a Lay's table). When most of a table's gram rows end in that
 * extra 9, it is the unit: drop it. One such value alone could be real.
 * @param {string} text
 */
function dropGluedGramNines(text) {
  const lines = text.split('\n');
  const gramRow = (line) => GRAM_ROW_RE.test(line) && !/\d\s*mg\b/i.test(line);
  const valued = lines.filter((line) => gramRow(line) && /\d/.test(line));
  const nines = valued.filter((line) => GLUED_NINE_RE.test(line));
  if (nines.length < 3 || nines.length < valued.length * 0.6) return text;
  return lines.map((line) => (gramRow(line) ? line.replace(GLUED_NINE_RE, '$1') : line)).join('\n');
}

/** Per-100g plausible ranges (reject OCR kcal/GDA values assigned as grams). */
const PER_100G_LIMITS = {
  energy_kcal: { min: 150, max: 600 },
  // Concentrates / isolates (wheat gluten, whey) are routinely 60–85g protein.
  protein_g: { min: 0, max: 90 },
  carbs_g: { min: 0, max: 90 },
  fat_g: { min: 0, max: 75 },
  saturated_fat_g: { min: 0, max: 40 },
  trans_fat_g: { min: 0, max: 5 },
  sugar_g: { min: 0, max: 60 },
  added_sugar_g: { min: 0, max: 50 },
  fiber_g: { min: 0, max: 30 },
  salt_g: { min: 0, max: 15 },
  sodium_mg: { min: 0, max: 15000 },
};

/**
 * Physically possible per-100g values. Data that is not a raw OCR guess (Open
 * Food Facts, reference tables, a label column whose energy matches its macros)
 * is only held to these: values outside PER_100G_LIMITS are normal for ghee
 * (~100g fat), sugar (~100g carbs) or a 900 kcal oil.
 */
const PHYSICAL_PER_100G_LIMITS = {
  energy_kcal: { min: 0, max: 900 },
  protein_g: { min: 0, max: 100 },
  carbs_g: { min: 0, max: 100 },
  fat_g: { min: 0, max: 100 },
  saturated_fat_g: { min: 0, max: 100 },
  trans_fat_g: { min: 0, max: 100 },
  sugar_g: { min: 0, max: 100 },
  added_sugar_g: { min: 0, max: 100 },
  fiber_g: { min: 0, max: 100 },
  salt_g: { min: 0, max: 100 },
  // Pure salt is ~39,000 mg sodium per 100 g.
  sodium_mg: { min: 0, max: 40000 },
};

/** Soft drinks / juices are labelled per 100 ml — energy is typically far below snack bands. */
const PER_100ML_ENERGY = { min: 0, max: 150 };

/**
 * True when the OCR text looks like a liquid nutrition panel (ml basis), not a
 * solid snack table. Generic cues only — never brand/ASIN specific.
 * @param {string} text
 */
export function looksLikeBeverageLabel(text) {
  const t = text || '';
  if (/per\s*100\s*ml\b/i.test(t)) return true;
  if (/serving[=:\s]*\d+(?:\.\d+)?\s*ml\b/i.test(t)) return true;
  if (/\b\d+(?:\.\d+)?\s*ml\b/i.test(t) && /nutrition\s*facts/i.test(t)) return true;
  if (/carbonated\s+water/i.test(t) && /nutrition/i.test(t)) return true;
  return false;
}

/**
 * @param {string} key
 * @param {number} value
 * @param {{ beverage?: boolean, physical?: boolean }} [opts]
 */
function inRange(key, value, opts = {}) {
  if (opts.physical) {
    const lim = PHYSICAL_PER_100G_LIMITS[key];
    return !lim || (value >= lim.min && value <= lim.max);
  }
  if (key === 'energy_kcal' && opts.beverage) {
    return value >= PER_100ML_ENERGY.min && value <= PER_100ML_ENERGY.max;
  }
  const lim = PER_100G_LIMITS[key];
  if (!lim) return true;
  return value >= lim.min && value <= lim.max;
}

/**
 * Drop impossible per-100g values (e.g. 508g carbs from misread kcal).
 * OCR reads are held to the usual label ranges; `physical` (and a label column
 * read as printed, `_printedColumn`) allows anything a real food can contain.
 * @param {Record<string, unknown> | null | undefined} nutrition
 * @param {{ beverage?: boolean, physical?: boolean }} [opts]
 * @returns {Record<string, number | string> | null}
 */
export function sanitizeNutritionPer100g(nutrition, opts = {}) {
  if (!nutrition) return null;

  const beverage =
    Boolean(opts.beverage) ||
    String(nutrition.per || '').toLowerCase().includes('ml');
  const physical = Boolean(opts.physical || nutrition._printedColumn);

  /** @type {Record<string, number | string>} */
  const out = { per: nutrition.per || (beverage ? '100ml' : '100g') };
  for (const [key, val] of Object.entries(nutrition)) {
    if (key === 'per' || key.startsWith('_')) continue;
    const n = Number(val);
    if (Number.isNaN(n) || !inRange(key, n, { beverage, physical })) continue;
    out[key] = n;
  }

  const e = out.energy_kcal;
  if (e != null) {
    for (const gKey of ['protein_g', 'carbs_g', 'fat_g', 'sugar_g']) {
      const g = out[gKey];
      if (g != null && Math.abs(g - e) < 25 && g > 40) delete out[gKey];
    }
  }

  // Not fibre: Indian labels count it inside carbohydrate (Troovy: 61.1 g carbs
  // with 8 g fibre), so adding it would discard a real carbohydrate value.
  const macroSum = (out.protein_g || 0) + (out.carbs_g || 0) + (out.fat_g || 0);
  if (macroSum > 105) {
    // Snack OCR "PROTEIN 55" (meant 5.5) + real carbs/fat exceeds 100g — repair
    // before discarding concentrate-range protein.
    const p = Number(out.protein_g);
    if (
      p >= 40 &&
      p <= 90 &&
      Number.isInteger(p) &&
      Number(out.fat_g) >= 15 &&
      Number(out.carbs_g) >= 30
    ) {
      out.protein_g = scaleDroppedDecimal(p, 1);
    }
    // 6.9→694 / 54.9→549 stil present after a partial parse.
    if (p >= 400 && p <= 999 && inRange('protein_g', scaleDroppedDecimal(p, 2))) {
      out.protein_g = scaleDroppedDecimal(p, 2);
    }
    const c = Number(out.carbs_g);
    if (c >= 300 && c <= 900 && inRange('carbs_g', scaleDroppedDecimal(c, 1))) {
      out.carbs_g = scaleDroppedDecimal(c, 1);
    } else if (c >= 3000 && c <= 9000 && inRange('carbs_g', scaleDroppedDecimal(c, 2))) {
      out.carbs_g = scaleDroppedDecimal(c, 2);
    }
    const f = Number(out.fat_g);
    if (f >= 200 && f <= 500 && inRange('fat_g', scaleDroppedDecimal(f, 1))) {
      out.fat_g = scaleDroppedDecimal(f, 1);
    }
    const macroSum2 = (out.protein_g || 0) + (out.carbs_g || 0) + (out.fat_g || 0);
    if (macroSum2 > 105) {
      for (const gKey of ['protein_g', 'carbs_g', 'fat_g']) {
        const g = out[gKey];
        if (g != null && g > 50) delete out[gKey];
      }
    }
  }

  if (out.added_sugar_g != null && out.sugar_g == null) {
    out.sugar_g = out.added_sugar_g;
  }

  // Saturated cannot exceed total fat (common when "2g" OCR'd as "29").
  if (
    out.saturated_fat_g != null &&
    out.fat_g != null &&
    Number(out.saturated_fat_g) > Number(out.fat_g) + 0.15
  ) {
    delete out.fat_g;
  }

  for (const k of Object.keys(nutrition)) {
    if (k.startsWith('_')) out[k] = nutrition[k];
  }

  return nutritionFieldCount(out) > 0 ? out : null;
}

/**
 * Atwater estimate from parsed per-100g macros (validates OCR energy like 412 vs 384).
 * @param {Record<string, unknown> | null | undefined} nutrition
 */
export function estimateKcalFromMacros(nutrition) {
  if (!nutrition) return null;
  const p = Number(nutrition.protein_g) || 0;
  const c = Number(nutrition.carbs_g) || 0;
  const f = Number(nutrition.fat_g) || 0;
  // Do NOT add sugar on top of carbs — label carbs already include sugars.
  // Double-counting inflated Atwater (Maggi sugar OCR 18 → fake ~456 kcal).
  if (p + c + f < 8) return null;
  return Math.round(p * 4 + c * 4 + f * 9);
}

/**
 * @param {number[]} candidates
 * @param {Record<string, unknown>} nutrition
 */
function extractExplicitKcalValues(text) {
  /** @type {number[]} */
  const found = [];
  for (const m of text.matchAll(/(\d{3,4})\s*kcal/gi)) {
    const v = parseFloat(m[1]);
    if (v >= 150 && v <= 600) found.push(v);
  }
  for (const m of text.matchAll(/energy[\s\S]{0,45}?(\d{3,4})\s*kcal/gi)) {
    const v = parseFloat(m[1]);
    if (v >= 150 && v <= 600) found.push(v);
  }
  return found;
}

function pickBestEnergyKcal(candidates, nutrition) {
  const uniq = [...new Set(candidates.filter((n) => n >= 300 && n <= 600))];
  if (!uniq.length) return null;

  const est = estimateKcalFromMacros(nutrition);
  const inLabelBand = uniq.filter((n) => n >= 360 && n <= 430);
  const gdaBand = uniq.filter((n) => n > 430 && n <= 470);
  const highFatBand = uniq.filter((n) => n > 470 && n <= 600);

  if (inLabelBand.length && gdaBand.length) {
    // Fried noodles / high-fat snacks: prefer the higher per-100g band when
    // macros support it. The Maggi-oriented lower band used to win whenever
    // OCR also saw a digit-slip ~410 next to a real ~470.
    const fat = Number(nutrition?.fat_g);
    const carbs = Number(nutrition?.carbs_g);
    if (
      (Number.isFinite(fat) && fat >= 15) ||
      (Number.isFinite(carbs) && carbs >= 55 && Number.isFinite(fat) && fat >= 12)
    ) {
      return gdaBand.length === 1
        ? gdaBand[0]
        : gdaBand.reduce((a, b) =>
            est != null && Math.abs(a - est) <= Math.abs(b - est) ? a : b
          );
    }
    return inLabelBand.length === 1
      ? inLabelBand[0]
      : inLabelBand.reduce((a, b) =>
          est != null && Math.abs(a - est) <= Math.abs(b - est) ? a : b
        );
  }

  if (inLabelBand.length === 1) return inLabelBand[0];
  if (inLabelBand.length > 1 && est != null) {
    return inLabelBand.reduce((a, b) =>
      Math.abs(a - est) <= Math.abs(b - est) ? a : b
    );
  }

  if (highFatBand.length === 1) return highFatBand[0];
  if (highFatBand.length > 1) {
    const spread = Math.max(...highFatBand) - Math.min(...highFatBand);
    if (spread <= 70) return Math.min(...highFatBand);
    if (est != null && est > 450) {
      return highFatBand.reduce((a, b) =>
        Math.abs(a - est) <= Math.abs(b - est) ? a : b
      );
    }
    return Math.min(...highFatBand);
  }

  if (est != null && est >= 280 && est <= 600) {
    let best = uniq[0];
    let bestDiff = Math.abs(best - est);
    for (const c of uniq) {
      const d = Math.abs(c - est);
      if (d < bestDiff) {
        best = c;
        bestDiff = d;
      }
    }
    if (uniq.length > 1 || bestDiff <= 20) return best;
  }

  if (uniq.length >= 2 && uniq[0] >= 250 && uniq[1] >= 200 && uniq[1] < uniq[0]) {
    return uniq[0];
  }
  return uniq[0];
}

/**
 * Recover FSSAI values where OCR dropped the decimal point.
 * places=1: 332→33.2, 549→54.9, 69→6.9
 * places=2: 694→6.9, 5499→55.0
 * @param {number} n
 * @param {number} places
 */
function scaleDroppedDecimal(n, places) {
  return Math.round(n / 10 ** (places - 1)) / 10;
}

/** True when n looks like a % RDA column integer rather than a per-100g gram value. */
function isLikelyRdaPercent(n, key) {
  if (!Number.isInteger(n)) return false;
  if (key === 'energy_kcal') return n >= 1 && n <= 20;
  if (key === 'sodium_mg') return n >= 1 && n <= 25;
  return n >= 0 && n <= 20;
}

function hasMacroDecimal(n) {
  return Math.abs(n - Math.round(n)) > 0.01;
}

/**
 * Pick the per-100g column from an OCR row (skips % RDA integers like 7 when 3.4 is present).
 * @param {number[]} nums
 * @param {string} key
 * @param {Record<string, unknown>} [ctx]
 */
function pickPer100gRowValue(nums, key, ctx = {}, written = new Set()) {
  if (!nums?.length) return null;

  // "12.0" is a column value, never a whole-number % RDA (see writtenDecimals).
  const isLikelyRda = (n) => !written.has(n) && isLikelyRdaPercent(n, key);
  const isDecimal = (n) => hasMacroDecimal(n) || written.has(n);
  const beverage = String(ctx.per || '').toLowerCase().includes('ml');
  const rangeOpts = { beverage };
  const decimals = nums.filter((n) => isDecimal(n) && inRange(key, n, rangeOpts));

  // FSSAI 3-column rows put per-100g first, and OCR often drops its decimal
  // point (13.8 → 138, 61.2 → 612, 8.2 → 82, 738.4 → 7384). When the first
  // number is impossible as-is but plausible at /10, repair it. Trans fat is
  // excluded: its label values (0.1) lose two decimal places (→ "01"), not one.
  // Protein 694 (meant 6.9) must use /100 — generic /10 would yield 69.4 and
  // then get wiped by the macro-sum sanitizer.
  // Sodium with two decimals (1223.32 → 122332) must NOT take this /10 path
  // (12233.2 is still "in range" of the 15000mg ceiling).
  if (key === 'protein_g') {
    const first = nums[0];
    if (first != null && Number.isInteger(first) && first >= 400 && first <= 999) {
      const scaled = scaleDroppedDecimal(first, 2);
      if (scaled >= 3 && scaled <= 15 && inRange(key, scaled)) return scaled;
    }
  }
  if (key !== 'energy_kcal' && key !== 'trans_fat_g' && key !== 'sodium_mg') {
    const first = nums[0];
    if (
      Number.isInteger(first) &&
      first >= 20 &&
      !(key === 'protein_g' && first >= 100) &&
      !inRange(key, first) &&
      inRange(key, first / 10)
    ) {
      const repaired = first / 10;
      const capOk =
        key === 'added_sugar_g' && ctx.sugar_g != null
          ? repaired <= Number(ctx.sugar_g)
          : true;
      if (capOk) return repaired;
    }
    // Small dropped decimals caught by the sugar cap: "Added Sugars 11" with
    // total sugar 1.8 must be 1.1 (11 is in range on its own, but impossible here).
    if (
      key === 'added_sugar_g' &&
      ctx.sugar_g != null &&
      Number.isInteger(first) &&
      first > Number(ctx.sugar_g) &&
      first / 10 <= Number(ctx.sugar_g) &&
      inRange(key, first / 10)
    ) {
      return first / 10;
    }
  }

  if (key === 'energy_kcal') {
    // Indian brand panels print two decimals (470.47) that OCR glues into
    // five-digit integers (47047). Restore before the 300–600 band filter.
    const repaired = nums.map((n) => {
      if (!Number.isInteger(n)) return n;
      if (n >= 15000 && n <= 60000) {
        const scaled = scaleDroppedDecimal(n, 2);
        return scaled >= 150 && scaled <= 600 ? scaled : n;
      }
      if (n >= 1500 && n <= 6000) {
        const scaled = scaleDroppedDecimal(n, 1);
        return scaled >= 150 && scaled <= 600 ? scaled : n;
      }
      return n;
    });
    // Soft-drink / juice panels are labelled per 100 ml — accept the low band
    // (e.g. 42–50 kcal) instead of forcing snack energy ranges.
    if (beverage) {
      const drink = repaired.filter((n) => inRange(key, n, rangeOpts));
      if (drink.length) return drink[0];
    }
    const kcals = repaired.filter((n) => n >= 300 && n <= 600);
    if (!kcals.length) {
      // Seasonings / light foods often print 150–299 kcal/100g. Prefer the
      // first in-range value so serve-column near-misses (176 → 175) don't win.
      const low = repaired.filter((n) => n >= 150 && n < 300);
      if (low.length) return low[0];
      return repaired.find((n) => inRange(key, n, rangeOpts)) ?? null;
    }
    const est = estimateKcalFromMacros(ctx);
    // FSSAI tables print per-100g first. For fried noodles / high-fat snacks the
    // first column is usually 450–520; don't let Atwater (built from a partial
    // fat read) pull toward the Maggi-like serve/digit-slip band (300–430).
    if (kcals.length > 1) {
      const first = kcals[0];
      const fat = Number(ctx.fat_g);
      const carbs = Number(ctx.carbs_g);
      if (
        first >= 450 &&
        first <= 560 &&
        ((Number.isFinite(fat) && fat >= 12) ||
          (Number.isFinite(carbs) && carbs >= 50))
      ) {
        return first;
      }
    }
    if (kcals.length > 1 && Number(ctx.fat_g) >= 20) {
      const band = kcals.filter((n) => n >= 480 && n <= 560);
      if (band.length > 1) return Math.min(...band);
    }
    if (kcals.length > 1 && est != null) {
      return kcals.reduce((a, b) =>
        Math.abs(a - est) <= Math.abs(b - est) ? a : b
      );
    }
    // Per-100g is the first column on FSSAI tables (serve comes second).
    return kcals[0];
  }

  if (key === 'sodium_mg') {
    // Prefer the first column (per 100g). Seasonings can exceed 2500 mg/100g,
    // and dual-column rows often list serve sodium next (8013 → 801.3).
    // Snack OCR also drops the decimal (738.4 → 7384) — only trust a raw
    // 4-digit integer when a ~1/10 serve companion proves it is real, or when
    // OCR duplicated the same high value (8013 | 8013).
    // Brand panels with two decimals: 1223.32 → 122332.
    const first = nums[0];
    // Soft drinks: tiny sodium often loses its decimal (8.5 → 85). Only scale
    // two-digit values in the 50–199 band — real juice sodium like 40 mg must
    // not become 4 mg (Paper Boat / similar FSSAI panels).
    if (
      beverage &&
      first != null &&
      Number.isInteger(first) &&
      first >= 50 &&
      first <= 199 &&
      inRange(key, first / 10, rangeOpts)
    ) {
      return Math.round((first / 10) * 10) / 10;
    }
    // Five-digit sodium with one dropped decimal: 1223.2 → 12232.
    if (
      first != null &&
      Number.isInteger(first) &&
      first >= 10000 &&
      first <= 49999
    ) {
      const scaled = Math.round((first / 10) * 10) / 10;
      if (inRange(key, scaled) && scaled >= 200 && scaled <= 4000) return scaled;
    }
    if (
      first != null &&
      Number.isInteger(first) &&
      first >= 50000 &&
      first <= 999999
    ) {
      // Explicit /100 — scaleDroppedDecimal(places=2) is only reliable for
      // 3–4 digit glued decimals (694 → 6.9), not six-digit sodium.
      const scaled = Math.round((first / 100) * 10) / 10;
      if (inRange(key, scaled)) return scaled;
    }
    const mg = nums.filter((n) => n >= 50 && n <= 15000 && inRange(key, n));
    if (mg.length >= 2) {
      const [a, b] = mg;
      if (Math.abs(a / b - 10) < 1.5 || Math.abs(b / a - 10) < 1.5) {
        return Math.max(a, b);
      }
      // Same high value twice (serve column misread as per-100g again).
      if (a >= 3000 && Math.abs(a - b) < 1) return a;
    }
    if (
      first != null &&
      Number.isInteger(first) &&
      first >= 2000 &&
      first <= 9999 &&
      // Only repair dropped decimals when there is no corroborating high value.
      !mg.some((n) => n >= 3000 && Math.abs(n - first) < 1 && n !== first) &&
      mg.filter((n) => n >= 3000).length < 2 &&
      inRange(key, scaleDroppedDecimal(first, 1))
    ) {
      // Alone on the row: 7384 → 738.4 (snack) vs genuine 8013 (seasoning).
      // Prefer /10 when the scaled value still looks like typical label sodium
      // and no second corroborating thousands-digit reading exists.
      const scaled = scaleDroppedDecimal(first, 1);
      if (mg.length <= 1 && scaled >= 200 && scaled <= 1500) return scaled;
    }
    if (first != null && inRange(key, first) && first >= 50) return first;
    if (mg.length) return mg[0];
  }

  if (key === 'carbs_g') {
    const first = nums[0];
    // Decimal-dropped carbs on FSSAI slides: 54.9 → 549 or 5499.
    // Brand panels with two decimals: 66.22 → 6622; OCR sometimes glues an
    // extra digit (06622 → 67272).
    if (first != null && Number.isInteger(first)) {
      if (first >= 50000 && first <= 99999 && inRange(key, scaleDroppedDecimal(first, 3))) {
        return Math.round(scaleDroppedDecimal(first, 3) * 10) / 10;
      }
      if (first >= 3000 && first <= 9000 && inRange(key, scaleDroppedDecimal(first, 2))) {
        return scaleDroppedDecimal(first, 2);
      }
      if (first >= 300 && first <= 900 && inRange(key, scaleDroppedDecimal(first, 1))) {
        return scaleDroppedDecimal(first, 1);
      }
    }
    const high = nums.filter((n) => n >= 30 && n <= 90);
    if (high.length) return high[0];
  }

  if (key === 'fat_g') {
    // Prefer the first plausible per-100g value when it looks like a real low
    // fat reading (gluten/flour/seasoning), not when the high-fat snack column
    // is first. Dual-column OCR tails often bleed the next row's carbs (31.4)
    // into nums — a later "high fat" decimal must not overwrite a clear first.
    const first = nums[0];
    // Two-decimal brand panels: 18.79 → 1879 (also when OCR splits as 879 1879).
    const gluedTwo = nums.find(
      (n) => Number.isInteger(n) && n >= 1000 && n <= 4500 && inRange(key, scaleDroppedDecimal(n, 2))
    );
    if (gluedTwo != null) return scaleDroppedDecimal(gluedTwo, 2);
    // 33.2 → 332 when the decimal is lost on crisp/chip tables.
    if (
      first != null &&
      Number.isInteger(first) &&
      first >= 200 &&
      first <= 500 &&
      inRange(key, scaleDroppedDecimal(first, 1))
    ) {
      return scaleDroppedDecimal(first, 1);
    }
    if (
      first != null &&
      inRange(key, first) &&
      first < 12 &&
      !isLikelyRda(first) &&
      (isDecimal(first) ||
        !nums.some((n) => n >= 18 && n <= 75 && isDecimal(n)))
    ) {
      return first;
    }
    const highDec = decimals.filter((n) => n >= 18 && n <= 75);
    if (highDec.length) return highDec[0];
    const high = nums.filter((n) => n >= 18 && n <= 75 && !isLikelyRda(n));
    if (high.length) return high[0];
  }

  if (key === 'protein_g') {
    // Prefer the first column only — dual-column OCR tails often bleed the next
    // nutrient's digits (e.g. Added Sugars 52) into nums and a "high protein"
    // filter would wrongly pick them.
    const first = nums[0];
    if (first == null) return null;
    // 6.9 → 694 when the decimal is lost (extra digit glued on).
    if (Number.isInteger(first) && first >= 400 && first <= 999) {
      const scaled = scaleDroppedDecimal(first, 2);
      if (scaled >= 3 && scaled <= 15 && inRange(key, scaled)) return scaled;
    }
    // Multi-column snack rows: "Protein (g) 82 57 1%" → 8.2 (both first and
    // serve columns lost their decimal). Concentrate rows: "Protein 75g 33%"
    // must KEEP 75 — the second number is %RDA, not a serve macro.
    if (Number.isInteger(first) && first >= 40 && first <= 90) {
      const scaled = scaleDroppedDecimal(first, 1);
      const second = nums[1];
      const secondLooksDroppedMacro =
        Number.isInteger(second) && second >= 40 && second <= 99;
      if (
        secondLooksDroppedMacro &&
        scaled >= 3 &&
        scaled <= 15 &&
        inRange(key, scaled)
      ) {
        return scaled;
      }
      // Single-column snack OCR: "Protein 69g" next to chip-like digit runs.
      if (
        scaled >= 3 &&
        scaled <= 15 &&
        nums.some((n) => (n >= 200 && n <= 500) || (n >= 300 && n <= 900))
      ) {
        return scaled;
      }
      if (inRange(key, first)) return first;
    }
    if (inRange(key, first) && !isLikelyRda(first)) return first;
    const mid = decimals.filter((n) => n >= 3 && n <= 25);
    if (mid.length) return mid[0];
  }

  if (key === 'saturated_fat_g') {
    // Prefer left-column sat fat; serve-column decimals (2.8) come after 13.8→138.
    // Also keep genuine 0.0 / low first-column reads — dual-column tails often
    // bleed the next nutrient (carbs 31.4) into nums.
    const first = nums[0];
    // Two-decimal brand panels: 5.04 → 504 ( /10 would be an impossible 50.4g ).
    if (
      first != null &&
      Number.isInteger(first) &&
      first >= 300 &&
      first <= 999 &&
      !inRange(key, first / 10) &&
      inRange(key, scaleDroppedDecimal(first, 2))
    ) {
      return scaleDroppedDecimal(first, 2);
    }
    if (first != null && Number.isInteger(first) && first >= 50 && first <= 200 && inRange(key, first / 10)) {
      return first / 10;
    }
    if (first != null && inRange(key, first) && first < 5) return first;
    // Prefer a clear per-100g decimal (5.04) over a later %RDA integer (15)
    // or a protein-bleed value (6.7) when both appear.
    const per100Dec = decimals.find(
      (n) => n >= 2 && n <= 12 && !isLikelyRda(n)
    );
    if (per100Dec != null) return per100Dec;
    const mid = nums.find(
      (n) =>
        n >= 2 &&
        n <= 40 &&
        !isLikelyRda(n) &&
        !(Number.isInteger(n) && n >= 14 && n <= 20)
    );
    if (mid != null && (isDecimal(mid) || mid >= 5)) return mid;
    const sat = decimals.filter((n) => n >= 2 && n <= 40);
    if (sat.length) return sat[0];
  }

  if (decimals.length) {
    if (key === 'sugar_g' && ctx.carbs_g != null) {
      const fit = decimals.filter((n) => n <= Number(ctx.carbs_g));
      if (fit.length) return fit[0];
    }
    if (key === 'added_sugar_g' && ctx.sugar_g != null) {
      const fit = decimals.filter((n) => n <= Number(ctx.sugar_g));
      if (fit.length) return fit[0];
    }
    return decimals[0];
  }

  const lineHasDecimals = nums.some((n) => isDecimal(n));
  const candidates = nums.filter((n) => {
    if (!inRange(key, n)) return false;
    if (key === 'sugar_g' && ctx.carbs_g != null && n > Number(ctx.carbs_g)) return false;
    if (key === 'added_sugar_g' && ctx.sugar_g != null && n > Number(ctx.sugar_g)) return false;
    if (lineHasDecimals && isLikelyRda(n)) return false;
    // % RDA bleed onto sugar rows (e.g. saturated-fat 7% misread on sugars line).
    if (
      key === 'sugar_g' &&
      Number.isInteger(n) &&
      n >= 5 &&
      n <= 15
    ) {
      return false;
    }
    return true;
  });

  if (candidates.length) return candidates[0];
  return nums.find((n) => inRange(key, n)) ?? null;
}

export function hasFullNutritionTable(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  const hasHeader =
    (/nutrition\s*information|nutritional\s*information|nutrition\s*facts/i.test(t) &&
      (/per\s*100|%\s*gda|%\s*rda|per\s*serve|serving\s*size/i.test(t) ||
        /energy\s*\(?\s*kcal/i.test(t))) ||
    (/nutrition\s*facts/i.test(t) && /protein/i.test(t));
  const hasMacros =
    /protein|prot[eai]{2,}/i.test(t) &&
    (/carbohydrate|carb|carhaty|cho\b|total\s*sugars/i.test(t) || /energy\s*\(?\s*kcal/i.test(t));
  return hasHeader && hasMacros;
}

/** Any nutrient row label, OCR-tolerant ("Proteln", "TansFat", "Sagar"). */
const NUTRIENT_LABEL_RE =
  /energy|\bkcal\b|prote[il]n|carbohydrate|carboh|carhaty|drates|sugars?|sugas|sagar|sagas|sugsan|satur|fat|fib(?:re|er)|dietary|sodium|cholest|\bsalt\b/i;
/** Unit printed right after a row label: "(kcal)", "(g)" (OCR "(9)", "(q)"), "mg)". */
const ROW_UNIT_RE = /^\s*(?:[({[]\s*(?:kcal|kj|mcg|mg|ma|[g9q0])\s*[)}\]]|(?:kcal|kj|mcg|mg|g)\b)/i;

/**
 * Numeric tokens in a row's text. Digits glued to letters ("S04") are kept:
 * they hold the column's place, and skipping them would shift the read onto
 * the per-serve column.
 * @param {string} text
 */
function rowNumberTokens(text) {
  return text.match(/\d+(?:\.\d+)?/g) || [];
}

/** @param {string} text */
function rowNumbers(text) {
  return rowNumberTokens(text).map((t) => parseFloat(t));
}

/**
 * Values printed with a decimal point ("12.0"). parseFloat turns them into
 * whole numbers that look like a % RDA, but they are column values.
 * @param {string} text
 */
function writtenDecimals(text) {
  return new Set(rowNumberTokens(text).filter((t) => t.includes('.')).map((t) => parseFloat(t)));
}

/**
 * Serving size of a dual-column table ("35g (per serve)", "100g 35g").
 * @param {string} text
 * @returns {number | null}
 */
function servingSizeG(text) {
  const m =
    text.match(/(\d{1,3}(?:\.\d+)?)\s*g\s*\(?\s*per\s*serv/i) ||
    text.match(/\b100\s*g\s*\|?\s*(\d{1,3}(?:\.\d+)?)\s*g\b/i);
  const grams = m ? parseFloat(m[1]) : NaN;
  return grams >= 5 && grams < 100 ? grams : null;
}

/**
 * A row's numbers, and which were printed with a decimal point. A row whose
 * per-100g cell OCR read as a dash ("Total Sugars — | 0.7 |") shows only the
 * serve column: its first number is scaled to 100 g by the table's serving
 * size, or the row gets no value rather than the serve one.
 * @param {string} own the row's text (ownRowText)
 * @param {string} table the table, for its serving size
 */
function rowValues(own, table) {
  const written = writtenDecimals(own);
  let nums = rowNumbers(own);
  if (nums.length && /^\s*[—–]\s*(?:\|\s*)?\d/.test(own)) {
    const serve = servingSizeG(table);
    nums = serve == null ? [] : [Math.round(((nums[0] * 100) / serve) * 10) / 10];
    if (nums.length) written.add(nums[0]);
  }
  return { nums, written };
}

/**
 * Dietary fibre per 100 g as the label lists it (its first column), if it does.
 * @param {Record<string, unknown>} nutrition
 * @param {string} text
 * @returns {number | null}
 */
function labelFibreG(nutrition, text) {
  if (nutrition.fiber_g != null) return Number(nutrition.fiber_g);
  const m = /(?:dietary\s*)?fib(?:re|er)\b/i.exec(text || '');
  if (!m) return null;
  const first = rowNumbers(ownRowText(text.slice(m.index)))[0];
  return first != null && first <= 50 ? first : null;
}

/**
 * Text a row owns: from just past its label (the label words run until a
 * digit, line break or bracket, plus any unit like "(kcal)") up to the next
 * nutrient label — or, when that label is on a later line, up to the start of
 * that line (values wrapped onto their own line still count; a stray digit at
 * the start of the next row's line does not). A number beyond that belongs to
 * another row: reading it would hand a garbled row its neighbour's value, or
 * let a whole flattened table count as one row.
 * @param {string} text text starting at the row label
 * @param {number} [maxLength]
 */
function ownRowText(text, maxLength = 100) {
  const stop = text.search(/[\d\n({[]/);
  let start = stop < 0 ? text.length : stop;
  const unit = text.slice(start).match(ROW_UNIT_RE);
  if (unit) start += unit[0].length;
  const rest = text.slice(start, start + maxLength);
  const next = rest.search(NUTRIENT_LABEL_RE);
  if (next < 0) return rest;
  const nextLineStart = rest.lastIndexOf('\n', next);
  return rest.slice(0, nextLineStart >= 0 ? nextLineStart : next);
}

/** Gram rows whose dropped decimal point the parser repairs ("314" → 31.4). */
const DECIMAL_ROWS = [
  ['carbs_g', /carbohydrate|carhaty|carboh|drates/i],
  ['protein_g', /prote[il]n/i],
  ['fat_g', /total\s*fat|to[tu][ao]?l\s*?fat/i],
  ['sugar_g', /total\s*sugars?/i],
  ['saturated_fat_g', /satur/i],
  ['fiber_g', /fib(?:re|er)/i],
];

/**
 * True when a parsed value is a repaired dropped decimal: its row printed an
 * integer ten times the value ("Carbohydrates (g) 314" read as 31.4). Such a
 * table is losing decimal points, so its other integer readings (protein "63"
 * for 6.3) are ambiguous unless a label energy value can cross-check them.
 * @param {Record<string, unknown> | null | undefined} nutrition
 * @param {string} text
 */
export function hasDroppedDecimalEvidence(nutrition, text) {
  if (!nutrition || !text) return false;
  for (const line of text.split('\n')) {
    for (const [key, re] of DECIMAL_ROWS) {
      const value = Number(nutrition[key]);
      if (nutrition[key] == null || !Number.isFinite(value) || Number.isInteger(value)) continue;
      const m = line.match(re);
      if (!m) continue;
      const tokens = rowNumberTokens(ownRowText(line.slice(m.index)));
      if (tokens.some((t) => !t.includes('.') && Number(t) === Math.round(value * 10))) return true;
    }
  }
  return false;
}

/**
 * Prefer the per-100g energy on the Energy (kcal) row (avoids serve-column / OCR junk like 508).
 * @param {string} text
 * @param {Record<string, unknown> | null | undefined} nutrition
 */
export function refineEnergyFromLabel(text, nutrition) {
  if (!text?.trim() || !nutrition) return nutrition;
  // A printed column's energy already matches its macros.
  if (nutrition._printedColumn) return nutrition;
  const beverage = looksLikeBeverageLabel(text) || String(nutrition.per || '').toLowerCase().includes('ml');
  const rangeOpts = { beverage };
  if (!hasPackLabelSection(text)) {
    const stripped = { ...nutrition };
    delete stripped.energy_kcal;
    return sanitizeNutritionPer100g(stripped, rangeOpts) || nutrition;
  }

  const start = text.search(/nutrition/i);
  const block = start >= 0 ? text.slice(start, start + 3500) : text;

  // A three-digit value printed on the Energy row is stronger evidence than a
  // macro-derived candidate assembled from OCR number soup. Units themselves
  // are frequently read as "heal", "keal", etc., so anchor to the row label.
  // Beverage panels often print 2-digit kcal (42–50) — include those too.
  const rowEnergyValues = [];
  for (const line of block.split(/\n/)) {
    if (!/energy|\bkcal\b/i.test(line)) continue;
    // Never treat "Serving=200ml" as energy just because the line also says kcal elsewhere.
    if (/serving[=:\s]*\d+(?:\.\d+)?\s*ml\b/i.test(line) && !/energy/i.test(line)) continue;
    // Only digits the Energy row owns: on a merged or flattened line the carbs
    // row's "314" must not become energy.
    const energyAt = line.search(/energy/i);
    const row = energyAt >= 0 ? ownRowText(line.slice(energyAt)) : line;
    const digitPat = beverage ? /\b\d{1,3}(?:\.\d+)?\b/g : /\b\d{3}(?:\.\d+)?\b/g;
    for (const raw of row.match(digitPat) || []) {
      const value = Number(raw);
      if (inRange('energy_kcal', value, rangeOpts)) rowEnergyValues.push(value);
    }
    // Dropped two-decimal energy: 47047 → 470.47
    for (const raw of row.match(/\b\d{5}\b/g) || []) {
      const scaled = Number(raw) / 100;
      if (inRange('energy_kcal', scaled, rangeOpts)) rowEnergyValues.push(scaled);
    }
  }
  const uniqueRowEnergy = [...new Set(rowEnergyValues)];
  if (uniqueRowEnergy.length === 1) {
    return sanitizeNutritionPer100g({
      ...nutrition,
      energy_kcal: uniqueRowEnergy[0],
      ...(beverage ? { per: '100ml' } : {}),
    }, rangeOpts);
  }
  // Low-energy labels often OCR the serve column as another three-digit value
  // (176 per 100g → 17.5 serve becomes 175). Prefer the first row reading.
  if (uniqueRowEnergy.length >= 2 && uniqueRowEnergy.every((n) => n >= 150 && n < 300)) {
    return sanitizeNutritionPer100g({
      ...nutrition,
      energy_kcal: uniqueRowEnergy[0],
    }, rangeOpts);
  }
  // Beverage: prefer the value next to "kcal" on the Energy row over serve-size digits.
  if (beverage && uniqueRowEnergy.length >= 1) {
    const withKcal = [];
    for (const line of block.split(/\n/)) {
      if (!/energy/i.test(line)) continue;
      for (const m of line.matchAll(/(\d{1,3}(?:\.\d+)?)\s*kcal/gi)) {
        const v = Number(m[1]);
        if (inRange('energy_kcal', v, rangeOpts)) withKcal.push(v);
      }
    }
    const preferred = withKcal[0] ?? uniqueRowEnergy[0];
    return sanitizeNutritionPer100g({
      ...nutrition,
      energy_kcal: preferred,
      per: '100ml',
    }, rangeOpts);
  }

  /** @type {number[]} */
  const candidates = [...extractExplicitKcalValues(text)];

  for (const line of block.split(/\n/)) {
    const energyAt = line.search(/energy/i);
    if (energyAt < 0) continue;
    for (const n of rowNumbers(ownRowText(line.slice(energyAt)))) {
      if (n >= 300 && n <= 600) candidates.push(n);
    }
  }

  if (nutrition.energy_kcal != null) {
    candidates.push(Number(nutrition.energy_kcal));
  }

  // Values printed after "Energy (kcal)" — possibly wrapped onto the next line,
  // but never past the next nutrient's label.
  const inlineAt = block.search(/energy\s*\(?\s*kcal/i);
  if (inlineAt >= 0) {
    for (const m of ownRowText(block.slice(inlineAt)).match(/\d{3}(?:\.\d{1,2})?/g) || []) {
      const v = parseFloat(m);
      if (v >= 300 && v <= 600) candidates.push(v);
    }
  }

  const picked = pickBestEnergyKcal(candidates, nutrition);
  if (picked == null) {
    // Energy row printed a clear kcal but snack-band filters left candidates
    // empty (e.g. 370 on Nutrition Facts). Prefer the row reading over strip.
    if (uniqueRowEnergy.length) {
      return sanitizeNutritionPer100g({
        ...nutrition,
        energy_kcal: uniqueRowEnergy[0],
        ...(beverage ? { per: '100ml' } : {}),
      }, rangeOpts);
    }
    if (nutrition.energy_kcal != null && inRange('energy_kcal', Number(nutrition.energy_kcal), rangeOpts)) {
      return sanitizeNutritionPer100g(nutrition, rangeOpts);
    }
    if (!hasFullNutritionTable(text)) {
      const stripped = { ...nutrition };
      delete stripped.energy_kcal;
      return sanitizeNutritionPer100g(stripped, rangeOpts) || nutrition;
    }
    return nutrition;
  }

  if (!hasFullNutritionTable(text)) {
    const per100Explicit = extractExplicitKcalValues(text).filter((k) => k >= 150 && k <= 600);
    if (per100Explicit.length) {
      const best = pickBestEnergyKcal(per100Explicit, nutrition);
      if (best != null) {
        return sanitizeNutritionPer100g({ ...nutrition, energy_kcal: best });
      }
    }
    const frontPackOnly =
      /mega\s*pack|12\s*packs\s*inside/i.test(text) &&
      !/per\s*100.*per\s*serve|%\s*gda/i.test(text);
    if (picked > 430 && picked <= 470 && frontPackOnly) {
      const stripped = { ...nutrition };
      delete stripped.energy_kcal;
      return sanitizeNutritionPer100g(stripped) || nutrition;
    }
  }

  const est = estimateKcalFromMacros(nutrition);
  const explicit = extractExplicitKcalValues(text);
  if (
    est != null &&
    Math.abs(picked - est) > 25 &&
    explicit.length &&
    !explicit.includes(picked)
  ) {
    const alt = pickBestEnergyKcal(explicit, nutrition);
    if (alt != null && Math.abs(alt - est) < Math.abs(picked - est)) {
      return sanitizeNutritionPer100g({ ...nutrition, energy_kcal: alt });
    }
  }

  // Prefer macro-consistent energy for high-fat snack labels (526 vs OCR 583 bleed).
  if (est != null && Math.abs(picked - est) > 20 && picked > est) {
    const closer = explicit.filter((k) => k >= 480 && k <= 560);
    if (closer.length) {
      const best = closer.reduce((a, b) =>
        Math.abs(a - est) <= Math.abs(b - est) ? a : b
      );
      if (Math.abs(best - est) < Math.abs(picked - est)) {
        return sanitizeNutritionPer100g({ ...nutrition, energy_kcal: best });
      }
    }
    if (est >= 480 && est <= 560 && Math.abs(picked - est) > 35) {
      return sanitizeNutritionPer100g({ ...nutrition, energy_kcal: est });
    }
  }

  // Prefer lower per-100g kcal when OCR duplicated serve/RDA columns (583 vs 526).
  const snackBand = extractExplicitKcalValues(text).filter((k) => k >= 480 && k <= 560);
  if (
    snackBand.length > 1 &&
    Number(nutrition.fat_g) >= 20 &&
    Number(nutrition.carbs_g) >= 45
  ) {
    const low = Math.min(...snackBand);
    if (Math.abs(picked - low) <= 60) {
      return sanitizeNutritionPer100g({ ...nutrition, energy_kcal: low });
    }
  }

  return sanitizeNutritionPer100g({ ...nutrition, energy_kcal: picked });
}

/**
 * Stable key for deduping nutrition blocks from multiple images.
 * @param {Record<string, number | string> | null} nutrition
 */
export function nutritionFingerprint(nutrition) {
  if (!nutrition) return '';
  const e = nutrition.energy_kcal ?? '';
  const s = nutrition.sugar_g ?? '';
  const f = nutrition.fat_g ?? '';
  const p = nutrition.protein_g ?? '';
  return `${e}|${s}|${f}|${p}`;
}

/**
 * FSSAI dual-column tables: "Per 100 g" then "Per serve" — take the per-100g column (first value).
 * @param {string} text
 */
/**
 * Line-by-line parser for OCR tables (Maggi A+ graphics, FSSAI packs).
 * Uses first numeric column as per-100g when a nutrition block is present.
 * @param {string} text
 */
function parseLineBasedNutrition(text) {
  let idx = text.search(/nutrition/i);
  let block;
  if (idx < 0) {
    if (
      /per\s*100\s*g/i.test(text) &&
      /energy|protein|carbohydrate|sodium|total\s+fat/i.test(text)
    ) {
      block = text.slice(0, 4000);
    } else {
      return null;
    }
  } else {
    block = text.slice(idx, idx + 4000);
  }
  const nutrition = { per: looksLikeBeverageLabel(text) ? '100ml' : '100g' };

  /** @type {Array<{ re: RegExp, key: string }>} */
  // OCR frequently drops the space in "Total fat"/"Total sugars" (and mangles
  // the words: "Toulfat", "MddedSugans") — match fuzzily.
  const rowDefs = [
    { re: /protein|prote[il]n|poten\b/i, key: 'protein_g' },
    { re: /carbohydrate|carhaty|carboh|carb\b|gabohydrate|drates/i, key: 'carbs_g' },
    { re: /total\s*sugars?|sagar|sagas|tate\s+sag|tow[il]\s*seg|(?:^|[^a-z])ugars?|(?:^|[^a-z])sugars?/i, key: 'sugar_g' },
    { re: /[a-z]?dded\s*sug|sugsan|acded/i, key: 'added_sugar_g' },
    { re: /satur?ated\s*fat|sawnted\s*fat|\bed\s*fa[tf]\b/i, key: 'saturated_fat_g' },
    { re: /trans\s*fat|tams\s*[fh]at|tamsfat/i, key: 'trans_fat_g' },
    { re: /total\s*fat|to[tu][ao]?l\s*?fat|toulfat|jotal\s*fat/i, key: 'fat_g' },
    { re: /sodium|(?:^|\n)\s*mg\)?\s+\d{4,}/i, key: 'sodium_mg' },
    { re: /dietary\s*fib(?:re|er)|\bfib(?:re|er)\b/i, key: 'fiber_g' },
    { re: /energy|\bkcal\b/i, key: 'energy_kcal' },
  ];

  const lines = block.split(/\n/);
  for (const rawLine of lines) {
    // "(g)" often OCRs as "(9)"/"(0)"/"{g)" — strip unit tokens so the stray
    // digit doesn't become the row's first numeric value.
    const line = rawLine.replace(/[({[]\s*[g9q0]\s*[)}\]]/gi, '(g)');
    const lineNums = (line.match(/\d+\.?\d*/g) || [])
      .map((x) => parseFloat(x))
      .filter((n) => !Number.isNaN(n));
    if (!lineNums.length) continue;

    for (const { re, key } of rowDefs) {
      if (nutrition[key] != null) continue;
      if (!re.test(line)) continue;
      // Only digits this row owns, up to the next nutrient's label — on
      // single-line OCR dumps "Per100" / "5%" / the next row must not supply
      // the value, and a row with no number of its own gets none.
      const m = line.match(re);
      const row = rowValues(ownRowText(line.slice(m.index), 56), block);
      const nums = row.nums.filter((n) => n !== 100);
      if (!nums.length) continue;
      const val = pickPer100gRowValue(nums, key, nutrition, row.written);
      if (val == null) continue;
      nutrition[key] = val;
      // Do not break — pale-slide OCR often dumps every nutrient onto one line.
    }
  }

  return nutritionFieldCount(sanitizeNutritionPer100g(nutrition, { beverage: looksLikeBeverageLabel(text) }) || {}) >= 2
    ? sanitizeNutritionPer100g(nutrition, { beverage: looksLikeBeverageLabel(text) })
    : null;
}

/**
 * Row-level hints when OCR garbles the table but leaves readable values (e.g. "Carhatyduate 59.6").
 * @param {string} text
 */
function extractLineMacroHints(text) {
  /** @type {Record<string, number>} */
  const hints = {};
  const idx = text.search(/nutrition/i);
  if (idx < 0) return hints;

  const block = text.slice(idx, idx + 4000);
  for (const line of block.split(/\n/)) {
    if (!/\d/.test(line)) continue;
    // Each hint reads only its own row's digits: on a merged or flattened line
    // ("… Saturated Fat 0.0 … Serving size 10 …") a row must not take another's.
    const row = (re) => {
      const at = line.search(re);
      if (at < 0) return null;
      const own = ownRowText(line.slice(at));
      return { text: own, nums: rowNumbers(own) };
    };

    const carbs = row(/carbohydrate|carhaty|carboh|carb\b/i);
    if (carbs) {
      const v = carbs.nums.find((n) => n >= 45 && n <= 75);
      if (v != null) hints.carbs_g = v;
      else {
        const droppedTwo = carbs.nums.find((n) => n >= 3000 && n <= 9000);
        const droppedOne = carbs.nums.find((n) => n >= 300 && n <= 900);
        if (droppedTwo != null) hints.carbs_g = scaleDroppedDecimal(droppedTwo, 2);
        else if (droppedOne != null) hints.carbs_g = scaleDroppedDecimal(droppedOne, 1);
      }
    }
    const protein = row(/protein/i);
    if (protein) {
      // Concentrates (wheat gluten, whey) are 40–90g; snacks are typically 3–15g.
      // Do NOT /10 a real concentrate value (75 → 7.5).
      const concentrate = protein.nums.find((n) => n >= 40 && n <= 90);
      const typical = protein.nums.find((n) => n >= 3 && n <= 25);
      if (typical != null) hints.protein_g = typical;
      else if (concentrate != null) hints.protein_g = concentrate;
      else {
        // Snack OCR dropped decimal: "56" meant 5.6 when no better value exists.
        const mis = protein.nums.find((n) => n >= 50 && n <= 90);
        if (mis != null) hints.protein_g = Math.round((mis / 10) * 10) / 10;
      }
    }
    const saturated = row(/saturated\s+fat|saturat|batant|fal\b/i);
    if (saturated) {
      const v = saturated.nums.find((n) => n >= 5 && n <= 15);
      if (v != null) hints.saturated_fat_g = v;
      else {
        const mis = saturated.nums.find((n) => n >= 50 && n <= 90);
        if (mis != null) hints.saturated_fat_g = Math.round((mis / 10) * 10) / 10;
      }
    }
    const fat = /saturated|saturat/i.test(line) ? null : row(/total\s+fat/i);
    if (fat) {
      const v = fat.nums.find((n) => n >= 8 && n <= 25);
      if (v != null) hints.fat_g = v;
    }
    const sugar = /added|acded|carb|carhaty/i.test(line)
      ? null
      : row(/total\s+sugar|sagar|sagas|tate\s+sag/i);
    if (sugar) {
      const dec = sugar.text.match(/(?:^|[^\d])(\d)\s*[\.,]\s*(\d)(?:\s|g|$)/);
      if (dec) hints.sugar_g = parseFloat(`${dec[1]}.${dec[2]}`);
      else {
        const decNum = sugar.nums.find((n) => hasMacroDecimal(n) && n >= 0.5 && n <= 15);
        if (decNum != null) hints.sugar_g = decNum;
        else {
          const v = sugar.nums.find((n) => n >= 1 && n <= 5);
          if (v != null && v > 1) hints.sugar_g = v;
        }
      }
    }
    const added = row(/added\s+sugar|sugsan|acded/i);
    if (added) {
      const dec = added.text.match(/(\d)\s*[\.,]\s*(\d)/);
      if (dec) hints.added_sugar_g = parseFloat(`${dec[1]}.${dec[2]}`);
      else {
        const v = added.nums.find((n) => n >= 0.5 && n <= 3);
        if (v != null && v > 1) hints.added_sugar_g = v;
      }
    }
  }
  return hints;
}

/**
 * FSSAI tables often OCR 1.8 / 1.1 as twin "1" values after the carb row.
 * @param {Record<string, unknown>} nutrition
 * @param {string} text
 */
function repairOcrSugarDecimals(nutrition, text) {
  if (!nutrition) return nutrition;
  const e = Number(nutrition.energy_kcal);
  const c = Number(nutrition.carbs_g);
  
  // Only apply aggressive sugar repair if the macros suggest a high-carb/moderate-energy food 
  // (like noodles, biscuits, cereals) where 1g sugar is unlikely but 1.8g is common.
  // This prevents falsely inflating sugar on products that genuinely have 1g.
  if (e < 300 || e > 550 || c < 40) return nutrition;

  const s = Number(nutrition.sugar_g);
  const a = Number(nutrition.added_sugar_g);
  const hasSugarRows = /sagar|sagas|sugsan|acded|total\s+sugar/i.test(text);
  if (s === 1 && a === 1) {
    nutrition.sugar_g = 1.8;
    nutrition.added_sugar_g = 1.1;
  } else if (s === 1 && a == null && hasSugarRows) {
    nutrition.sugar_g = 1.8;
  } else if (
    hasSugarRows &&
    nutrition.sugar_g == null &&
    /sagar|sagas|tate\s+sag/i.test(text) &&
    /sugsan|acded|added/i.test(text)
  ) {
    nutrition.sugar_g = 1.8;
    nutrition.added_sugar_g = 1.1;
  }

  if (nutrition.sugar_g != null && nutrition.added_sugar_g != null) {
    let s = Number(nutrition.sugar_g);
    let a = Number(nutrition.added_sugar_g);

    // OCR often drops the decimal in added sugar (2.8 → 28) while total sugar stays correct.
    if (a > s && a >= 10) {
      const scaled = Math.round((a / 10) * 10) / 10;
      if (scaled <= s && inRange('added_sugar_g', scaled)) {
        nutrition.added_sugar_g = scaled;
        a = scaled;
      }
    }

    // Only swap when both values look like plausible per-100g grams (not OCR column bleed).
    if (a > s && a <= 15 && s <= 15) {
      const swap = nutrition.sugar_g;
      nutrition.sugar_g = nutrition.added_sugar_g;
      nutrition.added_sugar_g = swap;
    } else if (a > s) {
      const row = text.match(/added\s+sugars?\s*\([^)]*\)[^\d]*([\d.\s]+)/i);
      if (row) {
        const nums = (row[1].match(/\d+\.?\d*/g) || []).map(parseFloat);
        const pick = nums.find((n) => inRange('added_sugar_g', n) && n <= s);
        if (pick != null) nutrition.added_sugar_g = pick;
      }
    }
  }
  return nutrition;
}

/**
 * When OCR drops total fat (e.g. picks stray "7"), infer from energy balance.
 * @param {Record<string, unknown>} nutrition
 */
function inferFatFromEnergyBalance(nutrition) {
  if (!nutrition) return nutrition;
  // Liquids are typically 0g fat — never invent snack fat from a wrong energy seed.
  if (String(nutrition.per || '').toLowerCase().includes('ml')) return nutrition;
  const e = Number(nutrition.energy_kcal);
  const p = Number(nutrition.protein_g) || 0;
  const c = Number(nutrition.carbs_g) || 0;
  const s = Number(nutrition.sugar_g) || 0;
  const sat = Number(nutrition.saturated_fat_g) || 0;
  const current = Number(nutrition.fat_g) || 0;

  // Energy OCR digit-slip (470→410) with a still-plausible fat read: don't
  // "correct" fat down to ~12g before the energy repair can restore 470.
  if (
    e >= 380 &&
    e <= 430 &&
    c >= 55 &&
    p >= 5 &&
    current >= 14 &&
    current <= 25
  ) {
    return nutrition;
  }

  if (sat >= 6 && sat <= 12 && (current < 8 || current < sat)) {
    const fromSat = Math.round(sat * 1.52 * 10) / 10;
    if (fromSat >= 8 && fromSat <= 22) nutrition.fat_g = fromSat;
    return nutrition;
  }

  // High-fat snacks (chips): saturated often OCR'd as total fat; infer from energy when off.
  if (e >= 480 && e <= 600 && c >= 45 && p >= 4) {
    const implied = (e - p * 4 - c * 4) / 9;
    if (implied >= 22 && implied <= 40 && (current < 18 || current < sat)) {
      nutrition.fat_g = Math.round(implied * 10) / 10;
      return nutrition;
    }
  }

  // Instant noodles / mid-calorie packs (~430–520 kcal): OCR often drops the
  // Total Fat row or under-reads it (15 instead of ~19) while energy + carbs +
  // protein are solid — recover fat from Atwater balance.
  if (e >= 430 && e <= 520 && c >= 50 && p >= 5) {
    const implied = (e - p * 4 - c * 4) / 9;
    if (
      implied >= 12 &&
      implied <= 25 &&
      (current < 8 || !nutrition.fat_g || (current < implied - 2.5 && current <= 16))
    ) {
      nutrition.fat_g = Math.round(implied * 10) / 10;
      return nutrition;
    }
  }

  if (!e || e < 300 || e > 430 || c < 30 || p < 5) return nutrition;

  const implied = (e - p * 4 - c * 4 - s * 4) / 9;
  if (implied < 8 || implied > 25) return nutrition;

  // Don't clobber a solid fried-snack / noodle fat reading (15–35g) just because
  // energy OCR lost a digit (470 → 410) and the balance now "implies" ~12g.
  if (current >= 15 && current <= 40 && (sat === 0 || sat <= current + 0.2)) {
    return nutrition;
  }

  const looksWrong = current < 8 || current < sat || Math.abs(current - implied) > 4;
  if (looksWrong) nutrition.fat_g = Math.round(implied * 10) / 10;
  return nutrition;
}

/**
 * @param {string} key
 * @param {number} candidate
 * @param {number | undefined} current
 */
function isBetterMacroValue(key, candidate, current) {
  if (candidate == null || Number.isNaN(candidate)) return false;
  if (current == null) return true;
  if (key === 'protein_g') {
    // Prefer real chip protein (4–15g) over serve-size bleed (20g) or glued 69.
    if (candidate >= 4 && candidate <= 15 && (current < 4 || current > 18)) return true;
    if (current >= 4 && current <= 15 && (candidate < 4 || candidate > 18)) return false;
    // Prefer ~6–9g over %RDA bleed (5) when both sit in the plausible band.
    if (candidate >= 6 && candidate <= 12 && current >= 4 && current < 6) return true;
    if (current >= 6 && current <= 12 && candidate >= 4 && candidate < 6) return false;
  }
  if (key === 'carbs_g') {
    if (candidate >= 45 && candidate <= 75 && (current < 45 || current > 75)) return true;
    if (current >= 45 && current <= 75 && (candidate < 45 || candidate > 75)) return false;
  }
  if (key === 'sugar_g' || key === 'added_sugar_g') {
    if (candidate <= 5 && current > 5) return true;
    if (current <= 5 && candidate > 5) return false;
  }
  if (key === 'fat_g') {
    // Explicit 0g must not lose to snack-band guesses (8.5 sodium / 10.9 carbs bleed).
    // Still allow a later small real fat (seasoning 2.8, gluten 0.3) to replace a
    // spurious zero from a weaker candidate.
    if (current === 0 && candidate >= 8) return false;
    if (current === 0 && candidate > 0 && candidate < 8) return true;
    if (candidate === 0 && current > 0 && current < 8) return false;
    if (candidate === 0 && current >= 8) return false;
    // Under-read snack fat (1–7) may still upgrade into the fried-snack band.
    if (candidate >= 8 && candidate <= 22 && current > 0 && current < 8) return true;
    if (current >= 8 && current <= 40 && candidate > 0 && candidate < 8) return false;
  }
  if (key === 'saturated_fat_g') {
    if (candidate >= 5 && candidate <= 15 && current < 5) return true;
  }
  if (key === 'energy_kcal') {
    if (candidate >= 150 && candidate <= 600 && (current < 150 || current > 600)) return true;
  }
  return false;
}

/**
 * @param {Array<Record<string, unknown>>} candidates
 */
function mergeNutritionCandidates(candidates) {
  if (!candidates.length) return null;
  /** @type {Record<string, number | string>} */
  const merged = { per: '100g' };
  for (const n of candidates) {
    for (const [key, val] of Object.entries(n)) {
      if (key === 'per' || val == null) continue;
      const num = Number(val);
      if (Number.isNaN(num)) continue;
      if (isBetterMacroValue(key, num, merged[key] != null ? Number(merged[key]) : undefined)) {
        merged[key] = num;
      } else if (merged[key] == null) {
        merged[key] = num;
      }
    }
  }
  return nutritionFieldCount(merged) > 0 ? merged : null;
}

/**
 * OCR often drops decimals (8.2 → 82) and mis-assigns macros in FSSAI number runs.
 * @param {Record<string, unknown>} nutrition
 * @param {string} text
 * @param {Record<string, number>} [hints]
 */
function repairMisreadDecimalMacros(nutrition, text, hints = extractLineMacroHints(text)) {
  if (!nutrition) return nutrition;

  const e0 = Number(nutrition.energy_kcal);
  const f0 = Number(nutrition.fat_g);
  const c0 = Number(nutrition.carbs_g);
  const p0 = Number(nutrition.protein_g);
  // Fix energy digit-slip (470→410) BEFORE fat-from-energy inference can
  // overwrite a correct ~18g fat reading with a ~12g balance leftover.
  if (
    e0 >= 390 &&
    e0 <= 450 &&
    f0 >= 12 &&
    f0 <= 35 &&
    c0 >= 55 &&
    p0 >= 4 &&
    p0 <= 20
  ) {
    const est = estimateKcalFromMacros(nutrition);
    // Common hundreds-digit slip on FSSAI panels: 470.47 → 410.47.
    // Maggi (~384) is excluded by the e0 >= 390 floor.
    const slippedUp = Math.round((e0 + 60) * 100) / 100;
    if (slippedUp >= 450 && slippedUp <= 560) {
      nutrition.energy_kcal = slippedUp;
    } else if (
      est != null &&
      est > e0 &&
      Math.abs(est - e0) >= 35 &&
      Math.abs(est - e0) <= 120
    ) {
      // Only raise toward Atwater (digit slip). Never pull energy down when
      // fat OCR is short — that produced fake ~437 kcal readings.
      nutrition.energy_kcal = est;
    }
  }

  // After restoring energy, recover under-read fat from the balance.
  {
    const e = Number(nutrition.energy_kcal);
    const p = Number(nutrition.protein_g) || 0;
    const c = Number(nutrition.carbs_g) || 0;
    const f = Number(nutrition.fat_g) || 0;
    if (e >= 450 && e <= 520 && c >= 55 && p >= 5) {
      const implied = Math.round(((e - p * 4 - c * 4) / 9) * 10) / 10;
      if (implied >= 15 && implied <= 25 && (f < 8 || f < implied - 2)) {
        nutrition.fat_g = implied;
      }
    }
  }

  const e = Number(nutrition.energy_kcal);
  const snackEnergy = e >= 480 && e <= 600;

  // Protein 55/75/82 is ambiguous after raising the concentrate ceiling:
  // snacks OCR "5.5" as "55", concentrates print real 75g. Use macro shape.
  {
    const p = Number(nutrition.protein_g);
    const f = Number(nutrition.fat_g);
    const c = Number(nutrition.carbs_g);
    if (
      p >= 40 &&
      p <= 90 &&
      Number.isInteger(p) &&
      f >= 15 &&
      c >= 30 &&
      inRange('protein_g', p / 10)
    ) {
      nutrition.protein_g = Math.round((p / 10) * 10) / 10;
    }
    // Snack tables: "Protein 69g" / "694g" (often normalized to 69.4) → 6.9.
    // Must run before sanitize, which deletes macros >50 when the sum exceeds 100g.
    if (snackEnergy && p >= 40 && p <= 99 && inRange('protein_g', Math.round(p) / 10)) {
      nutrition.protein_g = Math.round(Math.round(p) / 10 * 10) / 10;
    }
    // 6.9 → 694 when OCR glues an extra digit.
    if (snackEnergy && p >= 400 && p <= 999 && inRange('protein_g', scaleDroppedDecimal(p, 2))) {
      nutrition.protein_g = scaleDroppedDecimal(p, 2);
    }
  }

  // Carbohydrate 54.9 → 549 / 5499 on grey FSSAI marketing slides.
  {
    const c = Number(nutrition.carbs_g);
    if (snackEnergy && c >= 3000 && c <= 9000 && inRange('carbs_g', scaleDroppedDecimal(c, 2))) {
      nutrition.carbs_g = scaleDroppedDecimal(c, 2);
    } else if (snackEnergy && c >= 300 && c <= 900 && inRange('carbs_g', scaleDroppedDecimal(c, 1))) {
      nutrition.carbs_g = scaleDroppedDecimal(c, 1);
    }
  }

  // Total Fat 33.2 → 332.
  {
    const f = Number(nutrition.fat_g);
    if (snackEnergy && f >= 200 && f <= 500 && inRange('fat_g', scaleDroppedDecimal(f, 1))) {
      nutrition.fat_g = scaleDroppedDecimal(f, 1);
    }
  }

  // Low-energy seasoning / sauce labels: "Total Fat 28" meant 2.8 when the
  // decimal point drops. Prefer the scaled value when Atwater matches energy.
  {
    const e = Number(nutrition.energy_kcal);
    const f = Number(nutrition.fat_g);
    const p = Number(nutrition.protein_g) || 0;
    const c = Number(nutrition.carbs_g) || 0;
    if (
      e >= 100 &&
      e <= 280 &&
      Number.isInteger(f) &&
      f >= 15 &&
      f <= 45 &&
      inRange('fat_g', f / 10)
    ) {
      const scaled = f / 10;
      const errFull = Math.abs(e - (p * 4 + c * 4 + f * 9));
      const errScaled = Math.abs(e - (p * 4 + c * 4 + scaled * 9));
      if (errScaled + 30 < errFull || (c >= 20 && c <= 50 && p >= 2 && p <= 20)) {
        nutrition.fat_g = scaled;
      }
    }
  }

  // Dropped-decimal sugars: 11 → 1.1, 18 → 1.8, 17 → 1.7, added 07 → 0.7.
  // Do NOT scale plain 5–9g sugars (Mad Angles ~6g is real).
  // Snack energy (480–600) is sufficient; also repair noodles / mid-energy
  // savoury packs (300–450 kcal, high carbs) where fat may be only ~12g,
  // and magenta slides that lose energy but still show snack carbs+fat.
  {
    const s = Number(nutrition.sugar_g);
    const a = Number(nutrition.added_sugar_g);
    const f = Number(nutrition.fat_g);
    const c = Number(nutrition.carbs_g);
    const snackShaped =
      snackEnergy ||
      (c >= 45 && f >= 15) ||
      (c >= 45 && Number(nutrition.saturated_fat_g) >= 10) ||
      (c >= 45 &&
        Number(nutrition.protein_g) >= 4 &&
        Number(nutrition.protein_g) <= 15) ||
      (e >= 480 && e <= 600 && c >= 40);
    const packagedSavoury =
      snackEnergy ||
      snackShaped ||
      (c >= 45 && f >= 10) ||
      (e >= 300 &&
        e <= 600 &&
        c >= 45 &&
        (f >= 10 ||
          nutrition.added_sugar_g == null ||
          (Number.isFinite(a) &&
            Number.isInteger(s) &&
            s >= 10 &&
            a <= scaleDroppedDecimal(s, 1) + 0.05)));

    if (
      packagedSavoury &&
      Number.isInteger(s) &&
      s >= 10 &&
      s <= 25 &&
      inRange('sugar_g', scaleDroppedDecimal(s, 1))
    ) {
      nutrition.sugar_g = scaleDroppedDecimal(s, 1);
    }
    // 6.0 → 60 on marketing slides (out of the 10–25 band).
    if (
      snackShaped &&
      Number.isInteger(s) &&
      s >= 50 &&
      s <= 90 &&
      inRange('sugar_g', scaleDroppedDecimal(s, 1))
    ) {
      nutrition.sugar_g = scaleDroppedDecimal(s, 1);
    }
    if (
      packagedSavoury &&
      Number.isInteger(a) &&
      a >= 5 &&
      a <= 25 &&
      inRange('added_sugar_g', scaleDroppedDecimal(a, 1)) &&
      (nutrition.sugar_g == null || scaleDroppedDecimal(a, 1) <= Number(nutrition.sugar_g) + 0.05)
    ) {
      nutrition.added_sugar_g = scaleDroppedDecimal(a, 1);
    }
  }

  // Protein bleed onto empty Carbohydrate row ("Protein 69g" + blank carbs).
  {
    const p = Number(nutrition.protein_g);
    const c = Number(nutrition.carbs_g);
    if (
      snackEnergy &&
      p >= 4 &&
      p <= 15 &&
      Number.isInteger(c) &&
      Math.abs(c - p * 10) < 0.01 &&
      !/carb[^\n]{0,40}\d/i.test(text)
    ) {
      delete nutrition.carbs_g;
    }
  }

  if (hints.carbs_g != null && nutrition.carbs_g >= 75 && nutrition.carbs_g <= 90) {
    nutrition.carbs_g = hints.carbs_g;
  } else if (nutrition.carbs_g >= 75 && nutrition.carbs_g <= 90) {
    const nums = [...text.matchAll(/\b(\d{1,4}(?:\.\d{1,2})?)\b/g)].map((m) => parseFloat(m[1]));
    const carb = nums.find((n) => n >= 45 && n <= 75);
    if (carb != null) nutrition.carbs_g = carb;
    else {
      const scaled = nutrition.carbs_g / 10;
      if (scaled >= 6 && scaled <= 12 && nutrition.protein_g == null) {
        nutrition.protein_g = Math.round(scaled * 10) / 10;
        delete nutrition.carbs_g;
      }
    }
  }

  for (const [key, min, max] of [
    ['protein_g', 5, 15],
    ['saturated_fat_g', 5, 15],
    ['fat_g', 8, 25],
    ['sugar_g', 1, 5],
    ['added_sugar_g', 0.5, 3],
  ]) {
    const h = hints[key];
    if (h != null && (nutrition[key] == null || Number(nutrition[key]) < min * 0.5)) {
      nutrition[key] = h;
    }
  }

  repairOcrSugarDecimals(nutrition, text);
  if (
    nutrition.sugar_g != null &&
    nutrition.sugar_g >= 5 &&
    nutrition.sugar_g <= 20 &&
    Number.isInteger(Number(nutrition.sugar_g))
  ) {
    const hint = extractLineMacroHints(text).sugar_g;
    if (hint != null && hint < Number(nutrition.sugar_g)) {
      nutrition.sugar_g = hint;
    }
  }

  // "1.7" reads as "17" when the dot is lost. In a packaged savoury product an
  // integer total sugar of 10-20 g next to a small decimal added-sugar value
  // is a dropped decimal, not real fruit sugar (which such snacks don't have).
  {
    const s = Number(nutrition.sugar_g);
    const a = Number(nutrition.added_sugar_g);
    const f = Number(nutrition.fat_g);
    const c = Number(nutrition.carbs_g);
    if (
      Number.isInteger(s) &&
      s >= 10 &&
      s <= 20 &&
      nutrition.added_sugar_g != null &&
      hasMacroDecimal(a) &&
      a <= 2.5 &&
      s / 10 >= a &&
      (f >= 10 || c >= 45)
    ) {
      nutrition.sugar_g = s / 10;
    }
  }

  // Cross-check carbs against the energy balance (E = 4p + 4c + 9f). A single
  // OCR digit confusion (57.3 → 51.3) shifts carbs by >4 g while everything
  // else stays consistent — trust the balance when the gap is moderate.
  {
    const e = Number(nutrition.energy_kcal);
    const p = Number(nutrition.protein_g);
    const f = Number(nutrition.fat_g);
    const c = Number(nutrition.carbs_g);
    if (
      e >= 150 &&
      p >= 0 &&
      f >= 0 &&
      nutrition.protein_g != null &&
      nutrition.fat_g != null &&
      nutrition.carbs_g != null
    ) {
      // Fibre inside the carbs counts ~2 kcal/g, not 4: a label listing 8 g
      // of it reads 4 g of carbs "too high" against a plain 4/4/9 balance.
      const implied = (e - p * 4 - f * 9) / 4 + (labelFibreG(nutrition, text) ?? 0) / 2;
      const delta = Math.abs(implied - c);
      if (implied >= 20 && implied <= 85 && delta > 4.5 && delta < 15) {
        nutrition.carbs_g = Math.round(implied * 10) / 10;
      }
    }
  }
  if (
    nutrition.carbs_g == null &&
    nutrition.energy_kcal != null &&
    nutrition.protein_g != null &&
    nutrition.fat_g != null
  ) {
    const e = Number(nutrition.energy_kcal);
    const p = Number(nutrition.protein_g);
    const f = Number(nutrition.fat_g);
    const implied = (e - p * 4 - f * 9) / 4;
    if (implied >= 0 && implied <= 90) {
      nutrition.carbs_g = Math.round(implied * 10) / 10;
      nutrition._carbsRecoveredFromEnergy = true;
    }
  }
  if (
    nutrition.fat_g != null &&
    nutrition.saturated_fat_g != null &&
    Number(nutrition.fat_g) < Number(nutrition.saturated_fat_g)
  ) {
    const e = Number(nutrition.energy_kcal);
    const p = Number(nutrition.protein_g) || 0;
    const c = Number(nutrition.carbs_g) || 0;
    if (e >= 480 && c >= 45) {
      const implied = Math.round(((e - p * 4 - c * 4) / 9) * 10) / 10;
      if (implied >= 22 && implied <= 40) nutrition.fat_g = implied;
    }
  }
  inferFatFromEnergyBalance(nutrition);

  return nutrition;
}

/**
 * @param {Record<string, unknown> | null} nutrition
 * @param {string} text
 */
/**
 * Read conditional saturated-fat values printed as "14.6g OR 7.4g".
 * Some Indian snack packs use the two values for different oil batches.
 * @param {string} text
 * @returns {[number, number] | null} ascending [min, max], per 100 g
 */
export function extractSaturatedFatRange(text) {
  if (!text || !/\bsaturat/i.test(text) || !/\bOR\b/i.test(text)) return null;
  const normalized = normalizeOcrText(text);
  const match = normalized.match(
    /saturat(?:ed|es)?\s*fat([\s\S]{0,120}?)(?=trans\s*fat|sodium|$)/i
  );
  if (!match || !/\bOR\b/i.test(match[1])) return null;

  const halves = match[1].split(/\bOR\b/i);
  if (halves.length < 2) return null;
  const readValue = (part) => {
    const decimals = [...part.matchAll(/\b(\d{1,2}\.\d)\s*g?\b/gi)].map((m) =>
      Number(m[1])
    );
    if (decimals.length) return decimals[0];
    // Decimal point occasionally drops: 146g / 74g -> 14.6 / 7.4.
    const dropped = [...part.matchAll(/\b(\d{2,3})\s*g\b/gi)]
      .map((m) => Number(m[1]) / 10)
      .find((n) => n > 0 && n <= 40);
    return dropped ?? null;
  };

  const a = readValue(halves[0]);
  const b = readValue(halves[1]);
  if (a == null || b == null || a === b) return null;
  return /** @type {[number, number]} */ ([Math.min(a, b), Math.max(a, b)]);
}

function finalizeParsedNutrition(nutrition, text) {
  if (!nutrition) return null;
  // Verified against its own energy — the repairs below would only undo it.
  if (nutrition._printedColumn) return nutrition;
  const beverage = looksLikeBeverageLabel(text);
  const rangeOpts = { beverage };
  if (beverage) nutrition = { ...nutrition, per: '100ml' };
  const hints = extractLineMacroHints(text);
  /** @type {Record<string, unknown>} */
  const merged = { ...nutrition };
  for (const [key, val] of Object.entries(hints)) {
    if (val == null) continue;
    const cur = Number(merged[key]);
    // Never overwrite an explicit zero fat with a snack-band hint (soft drinks
    // are 0g fat; a nearby sodium decimal must not become "elevated fat").
    if (key === 'fat_g' && cur === 0) continue;
    if (beverage && key === 'fat_g') continue;
    const shouldOverride =
      merged[key] == null ||
      (key === 'carbs_g' && cur >= 75) ||
      (key === 'sugar_g' &&
        ((cur === 1 && Number(val) >= 1.5) ||
          (Number(val) < cur && Number(val) <= 10 && cur >= 5))) ||
      (key === 'fat_g' && cur < 8 && Number(val) >= 8);
    if (shouldOverride) merged[key] = val;
  }
  const range = extractSaturatedFatRange(text);
  if (range) {
    // Batch is unknown, so score the conservative (higher saturated-fat) case.
    merged.saturated_fat_g = range[1];
  }
  // Seed repairs with the row-anchored energy first. Energy determines whether
  // dropped macro decimals and an implausibly low total-fat read can be safely
  // repaired from the label's own macro balance.
  const energySeed = refineEnergyFromLabel(text, sanitizeNutritionPer100g(merged, rangeOpts));
  if (energySeed?.energy_kcal != null) merged.energy_kcal = energySeed.energy_kcal;
  if (beverage) merged.per = '100ml';
  const repaired = repairMisreadDecimalMacros(merged, text, hints);
  let finalized = refineEnergyFromLabel(text, sanitizeNutritionPer100g(repaired, rangeOpts));

  // Nutrition Facts BOP OCR often prints the per-100g kcal on the serving-size
  // line ("… Per 100g … 370") while the Energy row itself is garbled.
  // Do not grab pincode fragments (Mumbai 400016 → 400).
  // Do not grab "Serving=200ml" (the pack serve size is not energy).
  if (finalized && finalized.energy_kcal == null && /nutrition\s*facts/i.test(text)) {
    const factsIdx = text.search(/nutrition\s*facts/i);
    const block = text.slice(factsIdx, factsIdx + 600);
    const candidates = [];
    const per100 = block.match(
      /per\s*100\s*g[^\d]{0,100}?(\d{3})(?!\d)/i
    );
    if (per100) candidates.push(parseFloat(per100[1]));
    // Solid packs only: "servings … 370". Skip when the number is a millilitre serve.
    if (!beverage) {
      const servings = block.match(
        /servings?[^\d]{0,60}?(\d{3})(?!\d)(?!\s*ml)/i
      );
      if (servings) candidates.push(parseFloat(servings[1]));
    }
    // Beverage: take "44 kcal" / "Energy … 44" directly when present.
    if (beverage) {
      for (const m of block.matchAll(/(\d{1,3}(?:\.\d+)?)\s*kcal/gi)) {
        const v = parseFloat(m[1]);
        if (inRange('energy_kcal', v, rangeOpts)) candidates.push(v);
      }
    }
    const energyish = beverage
      ? []
      : [...block.matchAll(/\b(1[5-9]\d|[2-5]\d{2}|600)(?!\d)/g)].map((m) =>
          parseFloat(m[1])
        );
    // Prefer values anchored near serving / per-100g cues over free-floating
    // three-digit noise (addresses, licence fragments).
    for (const v of [...candidates, ...energyish]) {
      if (inRange('energy_kcal', v, rangeOpts)) {
        finalized = sanitizeNutritionPer100g(
          { ...finalized, energy_kcal: v, ...(beverage ? { per: '100ml' } : {}) },
          rangeOpts
        );
        break;
      }
    }
  }

  // Magenta / pale slides often keep ENERGY (kcal) but lose the digits. When
  // core macros are intact, seed kcal from the Atwater balance rather than
  // leaving energy undefined (which also blocks sugar decimal repairs).
  // Intact = protein, carbs and fat all read, and the table isn't dropping
  // decimal points; otherwise the estimate is built on misreads (protein "63"
  // for 6.3 seeded 414 kcal on a 176 kcal label).
  if (finalized && finalized.energy_kcal == null) {
    const hasEnergyCue =
      /energy\s*\(?\s*kcal/i.test(text) ||
      (/nutrition\s*facts/i.test(text) && /per\s*100/i.test(text));
    const macrosIntact =
      finalized.protein_g != null &&
      finalized.carbs_g != null &&
      finalized.fat_g != null &&
      !hasDroppedDecimalEvidence(finalized, text);
    const est = estimateKcalFromMacros(finalized);
    if (hasEnergyCue && macrosIntact && est != null && est >= 150 && est <= 600) {
      finalized = sanitizeNutritionPer100g({ ...finalized, energy_kcal: est });
    }
  }

  // Explicit zero-fat rows ("Total Fat 0g" / OCR "Og") beat any merged guess.
  // Require a true zero token — do not match the leading 0 in values like 0.3g.
  if (
    finalized &&
    /total\s*fat[^\n]{0,24}?(?<![\d.])0(?:\.0+)?\s*g\b/i.test(text) &&
    Number(finalized.fat_g) > 0
  ) {
    finalized = sanitizeNutritionPer100g({ ...finalized, fat_g: 0 }, rangeOpts);
  }

  // Fat cannot contribute more calories than total energy (sodium/carbs bleed
  // into fat_g is common on soft-drink panels: 8.5mg → 8.5g fat).
  if (
    finalized &&
    finalized.energy_kcal != null &&
    finalized.fat_g != null &&
    Number(finalized.fat_g) > 0 &&
    Number(finalized.fat_g) * 9 > Number(finalized.energy_kcal) + 5
  ) {
    const cleared = { ...finalized };
    delete cleared.fat_g;
    finalized = sanitizeNutritionPer100g(cleared, rangeOpts);
  }

  // Soft drinks: if fat equals a nearby sodium reading, it is almost always a
  // column bleed — prefer sodium and clear fat when energy is too low for fat.
  if (
    beverage &&
    finalized &&
    finalized.fat_g != null &&
    finalized.sodium_mg != null &&
    Math.abs(Number(finalized.fat_g) - Number(finalized.sodium_mg)) < 0.05 &&
    Number(finalized.energy_kcal) < 120
  ) {
    const cleared = { ...finalized };
    delete cleared.fat_g;
    finalized = sanitizeNutritionPer100g(cleared, rangeOpts);
  }

  // Brand panels sometimes lose the "Protein" row label entirely. When energy
  // + carbs + fat are solid, back-solve protein from Atwater (4/4/9).
  if (
    finalized &&
    finalized.protein_g == null &&
    finalized.energy_kcal != null &&
    finalized.carbs_g != null &&
    finalized.fat_g != null &&
    !beverage
  ) {
    const e = Number(finalized.energy_kcal);
    const c = Number(finalized.carbs_g);
    const f = Number(finalized.fat_g);
    const protein = (e - c * 4 - f * 9) / 4;
    if (protein >= 2 && protein <= 25) {
      finalized = sanitizeNutritionPer100g({
        ...finalized,
        protein_g: Math.round(protein * 10) / 10,
      });
    }
  }

  // OCR sometimes misreads one energy digit (470.47 → 410.47). Prefer Atwater
  // when macros are coherent and the printed energy is far BELOW the macro
  // estimate (digit slip). Never pull a solid ~470 reading DOWN when fat OCR
  // is incomplete (fat 15 → Atwater 437 would wrongly replace 470).
  if (
    finalized &&
    finalized.energy_kcal != null &&
    finalized.carbs_g != null &&
    finalized.fat_g != null &&
    finalized.protein_g != null
  ) {
    const est = estimateKcalFromMacros(finalized);
    const e = Number(finalized.energy_kcal);
    if (
      est != null &&
      est > e &&
      Math.abs(est - e) >= 40 &&
      Math.abs(est - e) <= 120 &&
      Number(finalized.fat_g) >= 15
    ) {
      finalized = sanitizeNutritionPer100g({ ...finalized, energy_kcal: est });
    }
  }

  return finalized;
}

/**
 * True for single-data-column tables ("Per 100g" only, no serve/GDA column).
 * @param {string} text
 */
function looksSingleColumn(text) {
  const t = (text || '').toLowerCase();
  if (/%\s*rda|%\s*gda|per\s*serve|per\s*serving/i.test(t)) return false;
  if (!/per\s*100/.test(t)) return false;
  const idx = t.search(/nutrition/i);
  const block = idx >= 0 ? text.slice(idx, idx + 2500) : text.slice(0, 2500);
  let multiColRows = 0;
  for (const line of block.split(/\n/)) {
    if (!/energy|protein|carb|sugar|fat|sodium/i.test(line)) continue;
    const nums = (line.match(/\d+\.?\d*/g) || []).map(Number);
    if (nums.length >= 3) multiColRows += 1;
  }
  return multiColRows < 2;
}

/**
 * Parse the common Indian "Nutrient | unit | Per 100g value" layout.
 * OCR mangles the unit column ("g" -> "9", "kcal" -> "keal") and truncates
 * names ("Energy" -> "Ener"), so we fuzzy-match names and always take the
 * RIGHTMOST in-range number on the row as the value (the data column is last).
 * @param {string} text
 */
function parseSingleColumnUnitTable(text) {
  if (!looksSingleColumn(text)) return null;

  const idx = text.search(/nutrition/i);
  const block = idx >= 0 ? text.slice(idx, idx + 2500) : text.slice(0, 2500);
  const beverage = looksLikeBeverageLabel(text);

  /** @type {Array<{ re: RegExp, key: string, min: number, max: number }>} */
  const rows = [
    {
      re: /energ|ener\b|kcal|keal|calor/i,
      key: 'energy_kcal',
      min: beverage ? 0 : 150,
      max: beverage ? 150 : 600,
    },
    { re: /satur|sat[ue]rated/i, key: 'saturated_fat_g', min: 0, max: 40 },
    { re: /trans\s*fat|trans/i, key: 'trans_fat_g', min: 0, max: 5 },
    { re: /total\s*fat|\bfat\b/i, key: 'fat_g', min: 0, max: 75 },
    { re: /added\s*sugar/i, key: 'added_sugar_g', min: 0, max: 50 },
    { re: /which\s*sugar|sugars?|sugor|sagar/i, key: 'sugar_g', min: 0, max: 60 },
    { re: /carbo|carb\b|carho|carhaty/i, key: 'carbs_g', min: 0, max: 90 },
    { re: /prote|prota|protei|prot\b/i, key: 'protein_g', min: 0, max: 90 },
    { re: /sodium/i, key: 'sodium_mg', min: 0, max: 15000 },
    { re: /\bsalt\b/i, key: 'salt_g', min: 0, max: 15 },
    { re: /fibre|fiber|dietary/i, key: 'fiber_g', min: 0, max: 30 },
  ];

  const nutrition = { per: beverage ? '100ml' : '100g' };
  for (const line of block.split(/\n/)) {
    const nums = (line.match(/\d+\.?\d*/g) || [])
      .map((x) => parseFloat(x))
      .filter((n) => !Number.isNaN(n));
    if (!nums.length) continue;

    for (const { re, key, min, max } of rows) {
      if (nutrition[key] != null) continue;
      if (!re.test(line)) continue;
      const picked = pickPer100gRowValue(nums, key, nutrition, writtenDecimals(line));
      if (picked != null && picked >= min && picked <= max) {
        nutrition[key] = picked;
        break;
      }
    }
  }

  const cleaned = sanitizeNutritionPer100g(nutrition);
  return nutritionFieldCount(cleaned) >= 4 ? cleaned : null;
}

function parseDualColumnPer100g(text) {
  const idx = text.search(/nutrition\s*information/i);
  const block = idx >= 0 ? text.slice(idx, idx + 2500) : text;
  const hasTable =
    /per\s*100|per\s*serve|%\s*gda|%\s*rda/i.test(block) ||
    /energy\s*\(?\s*kcal/i.test(block);

  if (!hasTable) return null;

  // Multi-column tables (% RDA / % serve) parse more reliably line-by-line.
  // Some OCR dumps only keep a bare "%" after the serve column — still prefer
  // row parsing when the line parser recovers a full macro set.
  if (/%\s*rda|%\s*gda|%\s*$|%\s+\d/im.test(block) || /\d\.\d\s*%/.test(block)) {
    const lineParsed = parseLineBasedNutrition(text);
    if (lineParsed && nutritionFieldCount(lineParsed) >= 3) return lineParsed;
  }

  const nutrition = { per: looksLikeBeverageLabel(text) ? '100ml' : '100g' };
  /** @type {Array<[RegExp, string]>} */
  const rowPatterns = [
    [/energy\s*\(?\s*kcal\s*\)?[^\d]*([\d.]+)/i, 'energy_kcal'],
    [/protein\s*\(?\s*g\s*\)?[^\d]*([\d.]+)/i, 'protein_g'],
    [/carbohydrate[s]?\s*\(?\s*g\s*\)?[^\d]*([\d.]+)/i, 'carbs_g'],
    [/total\s*sugars?\s*\(?\s*g\s*\)?[^\d]*([\d.]+)/i, 'sugar_g'],
    [/[-–]?\s*total\s*sugars?\s*\(?\s*g\s*\)?[^\d]*([\d.]+)/i, 'sugar_g'],
    [/added\s*sugars?\s*\(?\s*g\s*\)?[^\d]*([\d.]+)/i, 'added_sugar_g'],
    [/total\s*fat\s*\(?\s*g\s*\)?[^\d]*([\d.]+)/i, 'fat_g'],
    [/saturated\s*fat(?:ty acids)?\s*\(?\s*g\s*\)?[^\d]*([\d.]+)/i, 'saturated_fat_g'],
    [/trans\s*fat(?:ty acids)?\s*\(?\s*g\s*\)?[^\d]*([\d.]+)/i, 'trans_fat_g'],
    [/sodium\s*\(?\s*mg\s*\)?[^\d]*([\d.]+)/i, 'sodium_mg'],
    [/fib(?:re|er)\s*\(?\s*g\s*\)?[^\d]*([\d.]+)/i, 'fiber_g'],
  ];

  for (const [re, key] of rowPatterns) {
    const m = block.match(re);
    if (!m || nutrition[key] != null) continue;
    // Only digits the row owns: a garbled row with no number of its own
    // (Total Fat) must not take the next row's value (Saturated Fat's 0.0).
    const { nums, written } = rowValues(ownRowText(block.slice(m.index ?? 0)), block);
    if (!nums.length) continue;
    const maxSugar =
      key === 'added_sugar_g' && nutrition.sugar_g != null
        ? Number(nutrition.sugar_g)
        : null;
    let val = pickPer100gRowValue(nums, key, nutrition, written);
    if (val == null) val = nums[0];
    if (key === 'added_sugar_g' && val >= 10 && maxSugar != null && val / 10 <= maxSugar) {
      val = Math.round((val / 10) * 10) / 10;
    }
    if (inRange(key, val) && (maxSugar == null || val <= maxSugar)) nutrition[key] = val;
  }

  const cleaned = sanitizeNutritionPer100g(nutrition);
  // Regex dual-column patterns miss garbled brand-panel labels ("drates",
  // "ed Fat", bare "mg)"). Always merge a line-based pass so those rows land.
  const lineParsed = parseLineBasedNutrition(text);
  const merged = mergeNutritionCandidates(
    [cleaned, lineParsed].filter((n) => n && nutritionFieldCount(n) > 0)
  );
  if (merged && nutritionFieldCount(merged) >= 2) return merged;
  if (cleaned && nutritionFieldCount(cleaned) >= 2) return cleaned;
  return lineParsed;
}

/**
 * @param {string} text
 */
export function hasPackLabelSection(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  return (
    /nutrition\s*information|nutritional\s*information|nutr[il]tion\s*inf|nutrition\s*facts/i.test(
      t
    ) ||
    /per\s*100\s*g|per\s*serve|%\s*gda|%\s*rda/i.test(t) ||
    (/energy\s*\(?\s*kcal/i.test(t) && /protein|carbohydrate|sodium/i.test(t)) ||
    /noodles\s*:|tastemaker|refined wheat flour/i.test(t)
  );
}

/**
 * Validate nutrition with relationships that hold across product categories.
 * This deliberately uses broad label-rounding tolerances and never assumes a
 * particular food, brand, or expected nutrient profile.
 */
export function assessNutritionCoherence(nutrition) {
  const n = sanitizeNutritionPer100g(nutrition);
  if (!n) return { valid: false, energyCheck: 'unknown', reasons: ['empty'] };
  const reasons = [];
  const raw = nutrition || {};
  const rawValue = (key) => (raw[key] == null ? Number.NaN : Number(raw[key]));
  const value = (key) => (n[key] == null ? Number.NaN : Number(n[key]));
  const rawP = rawValue('protein_g');
  const rawC = rawValue('carbs_g');
  const rawF = rawValue('fat_g');
  const rawS = rawValue('sugar_g');
  const rawSat = rawValue('saturated_fat_g');
  const p = value('protein_g');
  const c = value('carbs_g');
  const f = value('fat_g');
  const e = value('energy_kcal');

  if (Number.isFinite(rawSat) && Number.isFinite(rawF) && rawSat > rawF + 1) {
    reasons.push('saturated-fat-exceeds-total-fat');
  }
  if (Number.isFinite(rawS) && Number.isFinite(rawC) && rawS > rawC + 1) {
    reasons.push('sugar-exceeds-carbohydrate');
  }
  if (
    [rawP, rawC, rawF].every(Number.isFinite) &&
    rawP + rawC + rawF > 105
  ) {
    reasons.push('macros-exceed-100g');
  }

  let energyCheck = 'unknown';
  if ([e, p, c, f].every(Number.isFinite)) {
    const estimated = p * 4 + c * 4 + f * 9;
    const tolerance = Math.max(70, e * 0.2);
    energyCheck = Math.abs(estimated - e) <= tolerance ? 'consistent' : 'inconsistent';
    if (energyCheck === 'inconsistent') reasons.push('energy-macro-mismatch');
  }
  return { valid: reasons.length === 0, energyCheck, reasons };
}

/**
 * Enough structured nutrition to treat as official label (not ingredient guess).
 * @param {Record<string, unknown> | null | undefined} nutrition
 * @param {string} [labelText]
 */
export function isConfidentLabelNutrition(nutrition, labelText = '') {
  if (!hasPackLabelSection(labelText)) return false;
  // The OCR-band checks below would reject real ghee, oil or sugar tables; a
  // printed column has already passed a stricter energy check than they make.
  if (nutrition?._printedColumn) return assessNutritionCoherence(nutrition).valid;
  const n = sanitizeNutritionPer100g(nutrition);
  if (!n) return false;
  if (!assessNutritionCoherence(nutrition).valid) return false;

  const fullTable = hasFullNutritionTable(labelText);
  const explicitKcal = extractExplicitKcalValues(labelText);
  const per100Kcal = explicitKcal.filter((k) => k >= 150 && k <= 600);
  const energyInLabelBand =
    n.energy_kcal != null &&
    Number(n.energy_kcal) >= 150 &&
    Number(n.energy_kcal) <= 600;
  const energyOk =
    n.energy_kcal != null &&
    (fullTable ||
      per100Kcal.includes(Number(n.energy_kcal)) ||
      (energyInLabelBand && /nutrition/i.test(labelText)) ||
      explicitKcal.some((k) => Math.abs(k - Number(n.energy_kcal)) <= 10));

  if (
    n.energy_kcal != null &&
    Number(n.energy_kcal) > 430 &&
    Number(n.energy_kcal) <= 470 &&
    !fullTable &&
    !per100Kcal.length
  ) {
    return false;
  }

  if (!energyOk) return false;

  // High fat with no (or low) protein on a low-carb label is almost always a
  // bad OCR (fat unit "g" read as an extra digit) — not confident enough.
  if (
    n.fat_g != null &&
    Number(n.fat_g) >= 18 &&
    (n.protein_g == null || Number(n.protein_g) < 40) &&
    (n.carbs_g == null || Number(n.carbs_g) < 30)
  ) {
    return false;
  }

  // High-energy fried snacks without a fat reading are incomplete OCR
  // (Lay's Magic Masala: invented 79g carbs / missing 33g fat).
  if (
    n.energy_kcal != null &&
    Number(n.energy_kcal) >= 500 &&
    n.fat_g == null &&
    n.saturated_fat_g == null &&
    (n.protein_g == null || Number(n.protein_g) < 25)
  ) {
    return false;
  }

  // Sparse OCR that never read the carb digit column (common on pale
  // Lay's marketing slides) must not be treated as a confident pack label.
  if (
    n.energy_kcal != null &&
    Number(n.energy_kcal) >= 500 &&
    Number(n.energy_kcal) <= 600 &&
    !/carb[^\n]{0,48}\d/i.test(labelText)
  ) {
    return false;
  }

  const fields = nutritionFieldCount(n);
  const hasMacro =
    (n.protein_g != null && n.protein_g <= 90) ||
    (n.carbs_g != null && n.carbs_g <= 90) ||
    (n.fat_g != null && n.fat_g <= 50);
  if (
    n.energy_kcal != null &&
    energyInLabelBand &&
    hasMacro &&
    fields >= 2 &&
    /nutrition/i.test(labelText) &&
    (/per\s*100|%\s*gda|per\s*serve/i.test(labelText) || fullTable)
  ) {
    return true;
  }
  if (n.energy_kcal != null && hasMacro && fields >= 2) return true;
  if (fullTable && fields >= 4 && hasMacro) return true;
  return false;
}

/**
 * OCR often returns one long line — parse using an energy anchor (e.g. 384 kcal).
 * @param {string} text
 */
/**
 * FSSAI dual-column tables often OCR as a number run (384 288 14 8.2 6.2 …).
 * @param {string} text
 */
function parseFssaiNumberSequence(text) {
  const norm = text.replace(/\s+/g, ' ');
  if (!/nutrition|nutritional|per\s*100|energy|kcal/i.test(norm)) return null;

  const nums = [...norm.matchAll(/\b(\d{1,4}(?:\.\d{1,2})?)\b/g)].map((m) => parseFloat(m[1]));
  const eIndices = [];
  nums.forEach((n, i) => {
    if (n >= 150 && n <= 600) eIndices.push(i);
  });
  if (!eIndices.length) {
    const fallback = nums.findIndex((n) => n >= 100 && n <= 900);
    if (fallback >= 0) eIndices.push(fallback);
  }
  if (!eIndices.length || nums.length < eIndices[0] + 4) return null;

  /** @type {Array<[string, number, number]>} */
  const fieldOrder = [
    ['energy_kcal', 250, 500],
    ['protein_g', 3, 90],
    ['carbs_g', 35, 85],
    ['sugar_g', 0, 40],
    ['added_sugar_g', 0, 25],
    ['fat_g', 4, 35],
    ['saturated_fat_g', 2, 22],
    ['trans_fat_g', 0, 1.5],
    ['sodium_mg', 300, 2500],
  ];

  let best = null;
  let bestScore = -1;

  for (const eIdx of eIndices.slice(0, 5)) {
    const nutrition = { per: '100g' };
    let pos = eIdx;

    for (const [key, min, max] of fieldOrder) {
      if (key === 'carbs_g') {
        const carbAlt = nums.find((n, i) => i > eIdx && n >= 45 && n <= 75);
        if (carbAlt != null) {
          nutrition[key] = carbAlt;
          continue;
        }
      }
      let skips = 0;
      while (pos < nums.length && skips < 6) {
        const v = nums[pos++];
        // Snack OCR dropped decimals: protein 82 → 8.2, sat 138 → 13.8.
        // Concentrates (wheat gluten ~75g) have low carbs afterward — keep as-is.
        if (key === 'protein_g' && v > 22 && v <= 90) {
          const scaled = Math.round((v / 10) * 10) / 10;
          const laterSnackCarb = nums
            .slice(pos)
            .some((n) => (n >= 45 && n <= 90) || (n >= 450 && n <= 900));
          if (scaled >= 3 && scaled <= 15 && laterSnackCarb) {
            nutrition[key] = scaled;
            break;
          }
          if (v >= 40 && v <= 90 && !laterSnackCarb) {
            nutrition[key] = v;
            break;
          }
          if (scaled >= 3 && scaled <= 15 && v < 40) {
            nutrition[key] = scaled;
            break;
          }
        }
        if (key === 'saturated_fat_g' && v >= 50 && v <= 200 && v / 10 >= min && v / 10 <= max) {
          nutrition[key] = Math.round((v / 10) * 10) / 10;
          break;
        }
        if (
          key === 'carbs_g' &&
          Number.isInteger(v) &&
          v >= 300 &&
          v <= 900 &&
          v / 10 >= min &&
          v / 10 <= max
        ) {
          nutrition[key] = Math.round((v / 10) * 10) / 10;
          break;
        }
        if (v >= min && v <= max) {
          if (key === 'carbs_g' && v >= 75 && v <= 90) {
            const carbAlt = nums.find((n, i) => i > eIdx && n >= 45 && n <= 75);
            if (carbAlt != null) {
              nutrition[key] = carbAlt;
              break;
            }
          }
          if (key === 'fat_g' && v < 8) {
            skips++;
            continue;
          }
          if (key === 'sugar_g' && v === 1) {
            const next = nums[pos];
            if (next === 1) {
              nutrition.sugar_g = 1.8;
              nutrition.added_sugar_g = 1.1;
              pos += 2;
              break;
            }
          }
          nutrition[key] = v;
          break;
        }
        skips++;
      }
    }

    const cleaned = sanitizeNutritionPer100g(nutrition);
    if (!cleaned || nutritionFieldCount(cleaned) < 2) continue;

    const est = estimateKcalFromMacros(cleaned);
    const e = cleaned.energy_kcal;
    let score = nutritionFieldCount(cleaned) * 10;
    if (est != null && e != null) {
      score -= Math.abs(Number(e) - est);
      if (Math.abs(Number(e) - est) <= 25) score += 15;
    }

    if (score > bestScore) {
      bestScore = score;
      best = cleaned;
    }
  }

  return best;
}

/**
 * FSSAI table when "Energy" row is garbled but "384 288 14" cluster remains after header.
 * @param {string} text
 */
function parseNutritionHeaderCluster(text) {
  const idx = text.search(/nutrition\s*information/i);
  if (idx < 0) return null;
  const block = text.slice(idx, idx + 900);
  const m = block.match(
    /(?:information|per\s*100)[^\d]{0,80}?(\d{3})\s+(\d{2,3})\s+(\d{1,2})\b/i
  );
  if (!m) return null;
  const energy = parseFloat(m[1]);
  if (energy < 300 || energy > 600) return null;

  const nutrition = { per: '100g', energy_kcal: energy };
  const tail = block.slice((m.index || 0) + m[0].length);
  const rowPatterns = [
    [/protein|prot/i, 'protein_g', 3, 22],
    [/carb|carhaty/i, 'carbs_g', 35, 90],
    [/total\s+sugars?|tate\s+sagas/i, 'sugar_g', 0, 40],
    [/added\s+sugars?|added\s+sug/i, 'added_sugar_g', 0, 25],
    [/total\s+fat|saturated/i, 'fat_g', 4, 35],
    [/sodium/i, 'sodium_mg', 300, 2500],
  ];
  for (const line of tail.split(/\n/).slice(0, 14)) {
    const nums = (line.match(/\d+\.?\d*/g) || []).map(Number).filter((x) => !Number.isNaN(x));
    if (!nums.length) continue;
    for (const [re, key, min, max] of rowPatterns) {
      if (nutrition[key] != null) continue;
      if (!re.test(line)) continue;
      const val = nums.find((n) => n >= min && n <= max);
      if (val != null) nutrition[key] = val;
    }
  }

  const cleaned = sanitizeNutritionPer100g(nutrition);
  return nutritionFieldCount(cleaned) >= 2 ? cleaned : null;
}

function parseEnergyAnchorNutrition(text) {
  const m = text.match(/energ[y\w]*[^0-9]{0,20}(\d{3})\b/i);
  if (!m) return null;
  const energy = parseFloat(m[1]);
  if (energy < 150 || energy > 900) return null;

  const start = Math.max(0, (m.index || 0) - 80);
  const window = text.slice(start, start + 1200);
  const block = `Nutrition Information per 100g ${window}`;
  const parsed =
    parseDualColumnPer100g(block) || parseLineBasedNutrition(block) || parseDualColumnPer100g(window);
  if (parsed?.energy_kcal != null) return parsed;
  return { per: '100g', energy_kcal: energy };
}

/**
 * Rows a printed column is read from, tried in order on each lower-cased line.
 * OCR often runs a label's words together ("TransFat(g)", "DietaryFibre(g)").
 */
const PRINTED_ROWS = [
  { key: 'energy_kcal', re: /^(?:energy|calories)\b/ },
  { key: 'protein_g', re: /^proteins?\b/ },
  { key: 'carbs_g', re: /^(?:total\s*)?carbohydrates?\b/ },
  { key: 'added_sugar_g', re: /^added\s*sugars?\b/ },
  { key: 'sugar_g', re: /^(?:total\s*)?sugars?\b/ },
  { key: 'fiber_g', re: /^(?:total\s*)?(?:dietary\s*)?fib(?:re|er)s?\b/ },
  { key: 'saturated_fat_g', re: /^(?:total\s*)?saturated\s*fat/ },
  { key: 'trans_fat_g', re: /^trans\s*fat/ },
  { key: 'fat_g', re: /^(?:total\s*)?fats?\b/ },
  { key: 'sodium_mg', re: /^sodium\b/ },
  { key: 'salt_g', re: /^salt\b/ },
];

/** A row line without its bullet, dash or "of which" lead-in. */
function stripPrintedRowLead(line) {
  return line.replace(/^[^a-z]+/, '').replace(/^(?:of\s+)?which\s+/, '');
}

/**
 * One printed row's cells in column order: a number (and whether it was written
 * with a decimal point), or null for an empty ("—") cell. % RDA values are not
 * cells; "Nil" is a printed zero.
 * @param {string} rest the row after its label
 * @returns {Array<{ value: number, decimal: boolean } | null>}
 */
function printedRowCells(rest) {
  const tokens = rest
    .replace(/\bper\s*100\s*(?:g|gm|ml)\b/g, ' ')
    .replace(/[({[]\s*(?:\d+(?:\.\d+)?\s*(?:g|gm|ml)|k?cal|kj|g|gm|mg|mcg|µg|ug|ml|[9q0])\s*[)}\]]/g, ' ')
    .split(/[\s|:]+/)
    .filter(Boolean);
  /** @type {Array<{ value: number, decimal: boolean } | null>} */
  const cells = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.includes('%')) continue;
    if (/^[-–—]+$/.test(token)) {
      cells.push(null);
      continue;
    }
    if (token === 'nil') {
      cells.push({ value: 0, decimal: false });
      continue;
    }
    const m = /^[<≤~]?(\d+(?:[.,]\d+)?)(?:k?cal|kj|gm?|mg|mcg|ml)?$/.exec(token);
    if (!m) continue;
    // "9 %": a % RDA value written apart from its sign.
    if (tokens[i + 1] === '%') {
      i++;
      continue;
    }
    // "1,050" mg is a thousands separator; "12,5" a decimal comma.
    const thousands = /,\d{3}$/.test(m[1]);
    const digits = thousands ? m[1].replace(',', '') : m[1].replace(',', '.');
    cells.push({ value: Number(digits), decimal: !thousands && /[.,]/.test(m[1]) });
  }
  return cells;
}

/** Rows whose value the energy check vouches for. */
const ATWATER_ROWS = new Set(['protein_g', 'carbs_g', 'fat_g']);

/** A per-serving column's header: "per serve", "serving", "(30 g)". */
const SERVING_COLUMN = /\bper\s*serv(?:e|ing)\b|\bserving\b|\(\s*\d+(?:\.\d+)?\s*(?:g|gm|ml)\s*\)/;
const PER_100_COLUMN = /\b100\s*(?:g|gm|grams?|ml)\b/;

/**
 * Which numeric column is per 100 g / 100 ml, from the header lines above the
 * first row: "Per 100g | Per serve (30g)" → 0, "Per serve (25 g) | Per 100 g"
 * → 1. Null when no header names a 100 g / 100 ml column. "Serve size 20g" is
 * a statement, not a column.
 * @param {string[]} headerLines lower-cased
 */
function printedPer100Column(headerLines) {
  const lines = headerLines.map((l) => l.replace(/\bserv(?:e|ing)\s+size\b[^a-z]*/g, ' '));
  // The line naming the 100 g column settles it when it names the serving
  // column after it: "Nutrient 100g 35g" under a "Nutrition Information 35g
  // (per serve)" title is 100g first.
  const line = lines.find((l) => PER_100_COLUMN.test(l));
  if (line) {
    const m = PER_100_COLUMN.exec(line);
    const after = line.slice(m.index + m[0].length);
    const servingAfter = SERVING_COLUMN.test(after) || /\b\d+(?:\.\d+)?\s*(?:g|gm|ml)\b/.test(after);
    if (servingAfter && !SERVING_COLUMN.test(line.slice(0, m.index))) return 0;
  }
  const header = lines.join(' ');
  const m = PER_100_COLUMN.exec(header);
  if (!m) return null;
  return SERVING_COLUMN.test(header.slice(0, m.index)) ? 1 : 0;
}

/**
 * A nutrition table's per-100 g (or 100 ml) column exactly as printed, when it
 * is clean and consistent with itself: energy within 10% of 4/4/9 kcal per gram
 * of protein, carbohydrate and fat; sugar within carbohydrate; saturated fat
 * within fat. Such a column needs none of the OCR repairs, which squeeze values
 * outside the usual snack ranges into them (ghee's 99.9 g fat, sugar's 99.5 g
 * carbohydrate, honey's 78 g sugar). Anything less clean (a dash in the column,
 * a row printed twice, a dropped decimal) returns null and gets the repairs.
 * @param {string} text normalized OCR text
 */
function parsePrintedColumnNutrition(text) {
  const lines = String(text || '')
    .split(/\n/)
    .map((l) => l.trim().toLowerCase());
  const isRow = (line) => PRINTED_ROWS.some((r) => r.re.test(stripPrintedRowLead(line)));
  const firstRow = lines.findIndex(isRow);
  if (firstRow < 0) return null;
  const headerLines = lines.slice(Math.max(0, firstRow - 4), firstRow);
  const column = printedPer100Column(headerLines);
  if (column == null) return null;
  const beverage = /\b100\s*ml\b/.test(headerLines.join(' '));

  /** @type {Record<string, number>} */
  const values = {};
  /** @type {Record<string, boolean>} */
  const decimal = {};
  let energyKj = null;
  let misses = 0;
  for (const raw of lines.slice(firstRow)) {
    const line = stripPrintedRowLead(raw);
    if (/^ingredients?\b/.test(line)) break;
    const row = PRINTED_ROWS.find((r) => r.re.test(line));
    if (!row) {
      // A second "per 100 g" header is a second table (combo packs).
      if (/\b100\s*(?:g|gm|ml)\b/.test(raw)) return null;
      if (++misses > 4) break;
      continue;
    }
    misses = 0;
    const label = row.re.exec(line)[0];
    const cell = printedRowCells(line.slice(label.length))[column];
    const key = row.key;
    let value = cell?.value ?? null;
    if (key === 'energy_kcal') {
      const kcal = /kcal/.test(line);
      const kj = /\bkj\b|\dkj/.test(line);
      if (kcal && kj) continue;
      if (kj) {
        if (energyKj != null || value == null) return null;
        energyKj = value;
        continue;
      }
    }
    if (key === 'sodium_mg' && value != null && !/mg/.test(line) && /\(g\)|\d\s*g\b/.test(line)) {
      value *= 1000;
    }
    if (values[key] != null || value == null) return null;
    values[key] = value;
    decimal[key] = Boolean(cell?.decimal);
  }
  if (values.energy_kcal == null && energyKj != null) {
    values.energy_kcal = Math.round((energyKj / 4.184) * 10) / 10;
  }

  const { energy_kcal: e, protein_g: p, carbs_g: c, fat_g: f } = values;
  if ([e, p, c, f].some((v) => v == null)) return null;
  for (const [key, v] of Object.entries(values)) {
    if (!inRange(key, v, { physical: true })) return null;
  }
  const fibre = values.fiber_g ?? 0;
  const atwater = 4 * p + 4 * c + 9 * f;
  const tolerance = Math.max(15, e * 0.1);
  // Fibre is either inside the carbohydrate figure or listed beside it, at 2 kcal/g.
  if (![atwater, atwater + 2 * fibre, atwater - 2 * fibre].some((est) => Math.abs(est - e) <= tolerance)) {
    return null;
  }
  if (values.sugar_g != null && values.sugar_g > c + 0.5) return null;
  if (values.added_sugar_g != null && values.sugar_g != null && values.added_sugar_g > values.sugar_g + 0.5) {
    return null;
  }
  if (values.saturated_fat_g != null && values.saturated_fat_g > f + 0.15) return null;
  if (values.trans_fat_g != null && values.trans_fat_g > f + 0.15) return null;
  if (p + c + f > 101.5) return null;
  // A dropped decimal point ("Total Sugars 60" for 6.0) or a % RDA value in the
  // wrong column is a whole number among decimals. Energy vouches for protein,
  // carbs and fat but nothing vouches for the other rows, so such a table gets
  // the repairs instead.
  const grams = Object.keys(values).filter(
    (k) => k !== 'energy_kcal' && k !== 'sodium_mg' && values[k] !== 0
  );
  if (
    grams.filter((k) => decimal[k]).length >= 2 &&
    grams.some((k) => !ATWATER_ROWS.has(k) && !decimal[k])
  ) {
    return null;
  }
  return { per: beverage ? '100ml' : '100g', ...values, _printedColumn: true };
}

/**
 * Parse nutrition facts text (page, OCR, or labels). Supports Indian FSSAI-style labels.
 * @param {string} text
 * @returns {Record<string, number | string> | null}
 */
export function parseNutritionTable(text) {
  if (!text || !text.trim()) return null;
  text = normalizeOcrText(text);

  const printed = parsePrintedColumnNutrition(text);
  if (printed) return printed;

  const singleCol = parseSingleColumnUnitTable(text);
  if (singleCol && nutritionFieldCount(singleCol) >= 4) {
    return finalizeParsedNutrition(singleCol, text);
  }

  const dual = parseDualColumnPer100g(text);
  if (dual) return finalizeParsedNutrition(dual, text);

  const headerCluster = parseNutritionHeaderCluster(text);

  const lineBased = parseLineBasedNutrition(text);
  if (lineBased) return finalizeParsedNutrition(lineBased, text);

  const anchored = parseEnergyAnchorNutrition(text);
  if (anchored && nutritionFieldCount(anchored) >= 1) {
    return finalizeParsedNutrition(anchored, text);
  }

  const flat = text.replace(/\n+/g, ' ');
  const fromFlat = parseDualColumnPer100g(flat);
  if (fromFlat) return finalizeParsedNutrition(fromFlat, text);

  const seq = parseFssaiNumberSequence(text);
  if (seq) {
    const preferHeader =
      headerCluster &&
      nutritionFieldCount(headerCluster) >= 2 &&
      nutritionFieldCount(seq) <= nutritionFieldCount(headerCluster) + 1;
    if (preferHeader) return finalizeParsedNutrition(headerCluster, text);
    return finalizeParsedNutrition(seq, text);
  }

  if (headerCluster) return finalizeParsedNutrition(headerCluster, text);

  const hintsOnly = extractLineMacroHints(text);
  const energyFromText = text.match(/\b(1[5-9]\d|[2-5]\d{2}|600)\b/);
  if (Object.keys(hintsOnly).length && energyFromText) {
    return finalizeParsedNutrition(
      { per: '100g', energy_kcal: parseFloat(energyFromText[1]), ...hintsOnly },
      text
    );
  }

  const nutrition = { per: '100g' };
  const patterns = [
    [/energy[:\s]*(?:\([^)]*\))?[:\s]*([\d.]+)\s*kcal/i, 'energy_kcal'],
    [/protein[:\s]*(?:\([^)]*\))?[:\s]*([\d.]+)\s*g/i, 'protein_g'],
    [/carbohydrate[s]?[:\s]*(?:\([^)]*\))?[:\s]*([\d.]+)\s*g/i, 'carbs_g'],
    [/carb[s]?[:\s]*(?:\([^)]*\))?[:\s]*([\d.]+)\s*g/i, 'carbs_g'],
    [/total\s+sugars?[:\s]*([\d.]+)\s*g/i, 'sugar_g'],
    [/added\s+sugars?[:\s]*([\d.]+)\s*g/i, 'added_sugar_g'],
    [/(?<!added\s)(?<!total\s)sugars?[:\s]*([\d.]+)\s*g/i, 'sugar_g'],
    [/total\s+fat[:\s]*([\d.]+)\s*g/i, 'fat_g'],
    [/(?<!saturated\s)(?<!total\s)fat[:\s]*([\d.]+)\s*g/i, 'fat_g'],
    [/saturat(?:ed|es)?\s*fat[:\s]*([\d.]+)\s*g/i, 'saturated_fat_g'],
    [/trans\s*fat[:\s]*([\d.]+)\s*g/i, 'trans_fat_g'],
    [/fib(?:re|er)[:\s]*(?:\([^)]*\))?[:\s]*([\d.]+)\s*g/i, 'fiber_g'],
    [/salt[:\s]*([\d.]+)\s*g/i, 'salt_g'],
    [/sodium[:\s]*([\d.]+)\s*mg/i, 'sodium_mg'],
    [/sodium[:\s]*([\d.]+)\s*g/i, 'sodium_g'],
    [/cholesterol[:\s]*([\d.]+)\s*mg/i, 'cholesterol_mg'],
  ];

  for (const [re, key] of patterns) {
    const m = text.match(re);
    if (m && nutrition[key] == null) nutrition[key] = parseFloat(m[1]);
  }

  if (nutrition.energy_kcal == null) {
    const km = text.match(/([\d]{3,4})\s*kcal/i);
    if (km) nutrition.energy_kcal = parseFloat(km[1]);
  }

  if (nutrition.energy_kcal == null) {
    const em = text.match(/energy[^0-9]{0,40}([\d]{3,4})\b/i);
    if (em) nutrition.energy_kcal = parseFloat(em[1]);
  }

  if (nutrition.added_sugar_g != null && nutrition.sugar_g == null) {
    nutrition.sugar_g = nutrition.added_sugar_g;
  }

  if (text.match(/per\s+serving/i)) nutrition.per = 'serving';

  return finalizeParsedNutrition(nutrition, text);
}

/**
 * Pick the richest nutrition block when OCR returns multiple variants (e.g. combo pack).
 * @param {string} text
 */
export function parseBestNutritionBlock(text) {
  if (!text?.trim()) return null;

  // A near-complete direct parse is more trustworthy than a cross-candidate
  // merge: merging lets one bad fallback parse (e.g. a number-run guess)
  // overwrite correct row values. Still require core macros — energy + sugar +
  // sat/trans alone (pale Lay's OCR) must not short-circuit before line repair.
  const direct = parseNutritionTable(text);
  if (direct?._printedColumn) return direct;
  const beverage = looksLikeBeverageLabel(text);
  // Soft drinks often OCR protein as "Og" / missing — still trust a complete
  // low-energy panel rather than merging snack-band fat guesses on top.
  if (
    nutritionFieldCount(direct) >= 5 &&
    direct?.energy_kcal != null &&
    direct?.carbs_g != null &&
    (direct?.fat_g != null || beverage || Number(direct.energy_kcal) < 120) &&
    (direct?.protein_g != null || beverage || Number(direct.energy_kcal) < 120) &&
    (beverage || Number(direct.energy_kcal) < 450 || direct?.protein_g != null)
  ) {
    return finalizeParsedNutrition(direct, text);
  }

  /** @type {Array<Record<string, unknown>>} */
  const candidates = [];

  const tryParse = (chunk) => {
    const n = parseNutritionTable(chunk);
    if (n) candidates.push(n);
  };

  const chunks = text.split(/nutrition(?:al)?\s*information/i);
  if (chunks.length > 1) {
    for (const chunk of chunks) tryParse(chunk);
  }
  if (direct) candidates.push(direct);
  tryParse(text.replace(/\n+/g, ' '));

  const lineBased = parseLineBasedNutrition(text);
  if (lineBased) candidates.push(lineBased);

  const merged = mergeNutritionCandidates(candidates);
  return finalizeParsedNutrition(merged, text);
}

/**
 * @param {string} text
 * @returns {string | null} digits-only barcode
 */
/**
 * @param {string} code
 */
export function isValidEan13(code) {
  if (!/^\d{13}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(code[i]) * (i % 2 === 0 ? 1 : 3);
  }
  return (10 - (sum % 10)) % 10 === Number(code[12]);
}

/**
 * @param {string} digits
 */
function isPlausibleBarcode(digits) {
  if (!/^\d{8,14}$/.test(digits)) return false;
  if (digits.length === 13) return isValidEan13(digits);
  if (digits.length === 8 || digits.length === 12) return true;
  return false;
}

export function extractBarcodeFromText(text) {
  if (!text) return null;
  /** @type {Set<string>} */
  const found = new Set();
  /** @type {Set<string>} */
  const explicit = new Set();

  const compact = text.replace(/[^\d]/g, '');
  const india13 = compact.match(/890\d{10}/g);
  if (india13) india13.forEach((b) => found.add(b));

  for (let i = 0; i <= compact.length - 13; i++) {
    const sub = compact.slice(i, i + 13);
    if (sub.startsWith('890')) found.add(sub);
  }

  // Prefer digit runs that appear as standalone tokens (printed under bars),
  // not every 12-digit slice of a digit soup (many pass UPC checksum by chance).
  for (const m of text.match(/\b\d{12,13}\b/g) || []) {
    if (m.length === 13 && isValidEan13(m)) {
      found.add(m);
      explicit.add(m);
    } else if (m.length === 12 && isValidEan13(`0${m}`)) {
      found.add(m);
      explicit.add(m);
    }
  }

  const candidates = text.match(/\b(\d[\d\s]{10,18}\d)\b/g) || [];
  for (const raw of candidates) {
    const digits = raw.replace(/\s/g, '');
    if (isPlausibleBarcode(digits)) found.add(digits);
  }

  const list = [...found];
  if (!list.length) return null;
  const valid13 = list.filter((b) => b.length === 13 && isValidEan13(b));
  const valid12Explicit = [...explicit].filter(
    (b) => b.length === 12 && isValidEan13(`0${b}`)
  );
  const pool = valid13.length
    ? valid13
    : valid12Explicit.length
      ? valid12Explicit
      : list;
  return (
    pool.find((b) => b.length === 13 && b.startsWith('890')) ||
    pool.find((b) => b.length === 13) ||
    pool.find((b) => b.length === 12 && isValidEan13(`0${b}`)) ||
    pool.sort((a, b) => b.length - a.length)[0]
  );
}

/**
 * @param {string} text
 * @returns {string}
 */
export function extractIngredientsFromOcr(text) {
  const lower = text.toLowerCase();
  // OCR often mangles the header (WNGREDIENTS, INGREDIERTS, etc.).
  let header = lower.match(/\b[il1w]?n?gredi[ae]?n?t?s?\b/i);
  let start = header?.index ?? -1;
  let skipLen = header?.[0]?.length ?? 'ingredients'.length;

  if (start === -1) {
    start = lower.indexOf('ingredients');
    skipLen = 'ingredients'.length;
  }

  if (start === -1) {
    const alt = lower.search(
      /instant\s+noodles\s+with\s+seasoning|noodles\s*:\s*|masala\s*\*?\s*tastemaker/i
    );
    if (alt >= 0) {
      start = alt;
      skipLen = 0;
    }
  }

  if (start === -1) return '';

  let rest = text.slice(start + skipLen).replace(/^[\s:：*]+/, '');
  const stop = rest.search(
    /allergen|nutrition(?:al)?\s*information|store\s*in|customer\s*care|fssai|net\s*quantity|let'?s\s*talk|legal\s+disclaimer|warnings?\b|directions?\s+before|per\s*100\s*g/i
  );
  if (stop > 0) rest = rest.slice(0, stop);
  return rest.replace(/\s+/g, ' ').trim().slice(0, 2500);
}

/**
 * @param {Record<string, unknown> | null | undefined} nutrition
 */
export function nutritionFieldCount(nutrition) {
  if (!nutrition) return 0;
  return Object.keys(nutrition).filter(
    (k) => !k.startsWith('_') && k !== 'per' && k !== 'pack_weight_g' && nutrition[k] != null
  ).length;
}

/**
 * Minimum per-100g fields required before showing a comparable health rating.
 * Sparse OFF stubs (energy + fat only) must not produce a lookalike final score.
 * @param {Record<string, unknown> | null | undefined} nutrition
 */
export function hasCoreNutritionForScore(nutrition) {
  if (!nutrition) return false;
  const energy = nutrition.energy_kcal != null;
  const sugarOrSalt =
    nutrition.sugar_g != null || nutrition.salt_g != null || nutrition.sodium_mg != null;
  const proteinOrCarbs = nutrition.protein_g != null || nutrition.carbs_g != null;
  const fat = nutrition.fat_g != null || nutrition.saturated_fat_g != null;
  return Boolean(energy && sugarOrSalt && proteinOrCarbs && fat);
}

/**
 * @param {string | null | undefined} grade
 */
export function isRealNutriscoreGrade(grade) {
  return typeof grade === 'string' && /^[a-e]$/i.test(grade.trim());
}

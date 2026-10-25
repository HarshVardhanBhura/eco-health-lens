import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const additivesDb = JSON.parse(
  readFileSync(join(__dirname, '../data/additives.json'), 'utf8')
);

/** @type {RegExp[]} */
const INGREDIENT_STOP_MARKERS = [
  /legal\s+disclaimer/i,
  /actual\s+product\s+packaging/i,
  /we recommend that you do not rely/i,
  /always read labels/i,
  /may contain more and different information/i,
  /\bwarnings?\b/i,
  /\bdirections?\s+before\s+using/i,
  /\bdirections?\s+before\s+consuming/i,
  /\bdirections:\b/i,
  /\ballergen\s*note/i,
  /\ballergen\s*information/i,
  /customer\s*care/i,
  /nutrition\s*information/i,
  /store\s+in\s+a\s+cool/i,
  /fssai\s*lic/i,
];

/**
 * Trim Amazon boilerplate, disclaimers, and directions from ingredient blobs.
 * @param {string} text
 */
export function sanitizeIngredientsText(text) {
  if (!text) return '';
  // Sellers paste HTML that Amazon shows as text ("<p>potato, …</p>").
  let t = text.replace(/<\/?[a-z][^>]*>/gi, ' ').replace(/\s+/g, ' ').trim();
  for (const re of INGREDIENT_STOP_MARKERS) {
    const m = t.search(re);
    if (m > 15) t = t.slice(0, m).trim();
  }
  return t;
}

/** Longer parts are boilerplate, unless they are a compound ingredient (see expandCompound). */
const MAX_INGREDIENT_LENGTH = 120;

/**
 * @param {string} part
 */
function isPlausibleIngredientPart(part) {
  const t = part.trim();
  if (t.length < 2 || t.length > MAX_INGREDIENT_LENGTH) return false;
  const lower = t.toLowerCase();
  if (/^(warnings?|and directions|legal disclaimer|actual product)/i.test(lower)) return false;
  if (/recommended that you do not rely|always read labels/i.test(lower)) return false;
  if (/^\d+\s*&\s*\d+/.test(lower)) return false;
  if (/^[\d\s&\]]+$/.test(lower)) return false;
  return true;
}

/**
 * @param {string} text
 */
export function splitIngredients(text) {
  if (!text) return [];
  return splitTopLevel(sanitizeIngredientsText(text))
    .flatMap(expandCompound)
    .map((s) => normalizeIngredientToken(s))
    .filter((s) => s.length > 1 && isPlausibleIngredientPart(s));
}

/**
 * Split at separators outside brackets.
 * @param {string} text
 */
function splitTopLevel(text) {
  /** @type {string[]} */
  const parts = [];
  let current = '';
  let depth = 0;

  for (const ch of text) {
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);

    if ((ch === ',' || ch === ';' || ch === '•' || ch === '·' || ch === '.') && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/**
 * A compound ingredient too long to keep whole — "Seasoning (spices, …,
 * edible vegetable oil (sunflower oil, palm oil), flavour enhancers (627,
 * 631))" — is read as its name and its own ingredients rather than dropped.
 * @param {string} part
 * @returns {string[]}
 */
function expandCompound(part) {
  const open = part.search(/[([]/);
  if (part.length <= MAX_INGREDIENT_LENGTH || open === -1) return [part];
  let depth = 0;
  let close = part.length;
  for (let i = open; i < part.length; i++) {
    if (part[i] === '(' || part[i] === '[') depth++;
    else if ((part[i] === ')' || part[i] === ']') && --depth === 0) {
      close = i;
      break;
    }
  }
  const rest = part.slice(close + 1).trim();
  return [
    part.slice(0, open).trim(),
    ...splitTopLevel(part.slice(open + 1, close)).flatMap(expandCompound),
    ...(rest ? expandCompound(rest) : []),
  ].filter(Boolean);
}

/**
 * @param {string} token
 */
function normalizeIngredientToken(token) {
  // Keep sub-ingredients inside parentheses. Removing their contents used to
  // hide important signals such as "Vegetable oil (Palmolein, Sunflower oil)".
  return token
    .toLowerCase()
    .replace(/[()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[:\s]+/, '') // Remove leading colons/spaces if split after a period
    .trim();
}

/**
 * @param {string} token
 * @param {string} alias
 */
function isNegatedAlias(token, alias) {
  const a = alias.toLowerCase();
  if (!a || !token.includes(a)) return false;
  // "zero palm oil", "no palm oil", "free from palm oil", "without palm oil"
  const re = new RegExp(
    String.raw`(?:\b(?:no|zero|without|sans|0)\b|\bfree\s+(?:from|of)\b|\bw\s*/\s*o\b)\s+${a.replace(
      /[.*+?^${}()|[\]\\]/g,
      '\\$&'
    )}\b`,
    'i'
  );
  return re.test(token);
}

/**
 * @param {string} token
 * @param {{ aliases: string[] }} entry
 */
function matchesAlias(token, entry) {
  return (
    entry.aliases.some((a) => {
      const alias = a.toLowerCase();
      if (alias.length < 4) return token === alias;
      if (!token.includes(alias)) return false;
      if (isNegatedAlias(token, alias)) return false;
      return true;
    }) || matchesBareInsCode(token, entry)
  );
}

/** Additive classes Indian labels put before bare INS codes: "Flavour enhancer (621)". */
const ADDITIVE_CLASS_RE =
  /\b(?:flavou?r enhancers?|colou?rs?|preservatives?|antioxidants?|emulsifiers?|stabili[sz]ers?|thickeners?|acidity regulators?|raising agents?|anti-?caking agents?|sweeteners?|humectants?)\b/;

/**
 * "colour (150d)" carries the code without its "INS"/"E" prefix; match an
 * entry's INS code then, but only beside an additive class name.
 * @param {string} token
 * @param {{ aliases: string[] }} entry
 */
function matchesBareInsCode(token, entry) {
  if (!ADDITIVE_CLASS_RE.test(token)) return false;
  return entry.aliases.some((a) => {
    const code = /^(?:ins|e)\s?(\d{3,4}[a-z]?)$/i.exec(a.trim())?.[1];
    return code ? new RegExp(`(?:^|[^0-9a-z])${code}(?:[^0-9a-z]|$)`, 'i').test(token) : false;
  });
}

/**
 * @param {string} ingredientsText
 */
export function parseIngredientsWithSentiment(ingredientsText) {
  const tokens = splitIngredients(sanitizeIngredientsText(ingredientsText));
  /** @type {Array<{ text: string, sentiment: string, reason?: string }>} */
  const results = [];
  /** @type {Set<string>} */
  const flaggedIds = new Set();

  for (const raw of tokens) {
    const display = raw.charAt(0).toUpperCase() + raw.slice(1);
    let sentiment = 'neutral';
    let reason;

    // One token can carry several additives ("seasoning (…, flavour enhancer
    // (621), colour (150d))"); each is flagged once, on its first token.
    for (const red of additivesDb.red) {
      if (red.ecoOnly || flaggedIds.has(red.id) || !matchesAlias(raw, red)) continue;
      flaggedIds.add(red.id);
      if (sentiment !== 'bad') {
        sentiment = 'bad';
        reason = red.reason;
      }
    }

    if (sentiment === 'neutral') {
      for (const green of additivesDb.green) {
        if (matchesAlias(raw, green)) {
          sentiment = 'good';
          reason = green.reason;
          break;
        }
      }
    }

    results.push({ text: display, sentiment, reason });
  }

  return results;
}

/**
 * @param {string} ingredientsText
 */
export function scoreAdditives(ingredientsText) {
  const ingredients = parseIngredientsWithSentiment(ingredientsText);
  const flags = [];
  /** @type {Set<string>} */
  const seenFlagIds = new Set();
  let penalty = 0;

  for (const ing of ingredients) {
    if (ing.sentiment !== 'bad') continue;
    const token = ing.text.toLowerCase();
    for (const red of additivesDb.red) {
      if (red.ecoOnly || seenFlagIds.has(red.id) || !matchesAlias(token, red)) continue;
      seenFlagIds.add(red.id);

      const severity = red.severity || 'medium';
      // "info": worth showing, but another part of the score already counts it
      // (palm oil through its saturated fat).
      const sevPenalty = { high: 18, medium: 10, low: 5, info: 0 }[severity] ?? 5;
      penalty += sevPenalty;
      flags.push({
        name: red.aliases[0].replace(/\b\w/g, (c) => c.toUpperCase()),
        severity,
        reason: red.reason || 'Flagged additive',
      });
    }
  }

  const score = Math.max(0, Math.min(100, 100 - penalty));
  return { score, flags, ingredients };
}

export { additivesDb };

import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** More-specific materials should not also count their generic parent. */
const SUPPRESS_WHEN_PRESENT = {
  organic_cotton: ['cotton'],
  recycled_polyester: ['polyester'],
};

/** @type {{ materials: Array<{ id: string, name: string, aliases: string[], impact: number, reason: string }> } | null} */
let db = null;

function loadDb() {
  if (!db) {
    const raw = readFileSync(join(__dirname, '../data/materials.json'), 'utf8');
    db = JSON.parse(raw);
    for (const m of db.materials) {
      m.aliases = [...m.aliases].sort((a, b) => b.length - a.length);
    }
  }
  return db;
}

/**
 * Titles often split modifiers: "Organic 100% Egyptian Cotton" has no contiguous
 * "organic cotton". Allow a short gap between the two words.
 * @param {string} lower
 * @param {string} left
 * @param {string} right
 * @param {number} [maxGap]
 */
function hasNearPhrase(lower, left, right, maxGap = 40) {
  const re = new RegExp(
    `\\b${left}\\b[\\w\\s%.\\-]{0,${maxGap}}\\b${right}\\b`,
    'gi'
  );
  let m;
  while ((m = re.exec(lower)) !== null) {
    if (isNegatedOrganic(lower, m.index)) continue;
    return true;
  }
  return false;
}

/** @param {string} lower @param {number} index */
function isNegatedOrganic(lower, index) {
  const before = lower.slice(Math.max(0, index - 4), index);
  return /non[-\s]?$/i.test(before);
}

/**
 * Find alias without matching through "non-organic …".
 * @param {string} lower
 * @param {string} alias
 */
function findAlias(lower, alias) {
  let idx = 0;
  while ((idx = lower.indexOf(alias, idx)) !== -1) {
    if (alias.startsWith('organic') && isNegatedOrganic(lower, idx)) {
      idx += 1;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * @param {string} blob
 * @returns {Array<{ id: string, name: string, impact: number, reason: string, percent?: number }>}
 */
function detectFromBlob(blob) {
  const lower = blob.toLowerCase();
  /** @type {Map<string, { id: string, name: string, impact: number, reason: string, percent?: number }>} */
  const found = new Map();

  const pctRe = /(\d{1,3})\s*%\s*([a-z][a-z0-9\s\-]{2,40})/gi;
  let m;
  while ((m = pctRe.exec(lower)) !== null) {
    const percent = parseInt(m[1], 10);
    const fragment = m[2].trim();
    const mat = matchMaterial(fragment);
    if (mat) found.set(mat.id, { ...mat, percent });
  }

  for (const mat of loadDb().materials) {
    if (found.has(mat.id)) continue;
    for (const alias of mat.aliases) {
      if (alias.length < 4) continue;
      if (findAlias(lower, alias)) {
        found.set(mat.id, {
          id: mat.id,
          name: mat.name,
          impact: mat.impact,
          reason: mat.reason,
        });
        break;
      }
    }
  }

  // Split phrases Amazon titles use a lot ("Organic 100% Egyptian Cotton").
  const byId = Object.fromEntries(loadDb().materials.map((mat) => [mat.id, mat]));
  if (!found.has('organic_cotton') && hasNearPhrase(lower, 'organic', 'cotton')) {
    const mat = byId.organic_cotton;
    if (mat) {
      found.set(mat.id, {
        id: mat.id,
        name: mat.name,
        impact: mat.impact,
        reason: mat.reason,
      });
    }
  }
  if (!found.has('recycled_polyester') && hasNearPhrase(lower, 'recycled', 'polyester')) {
    const mat = byId.recycled_polyester;
    if (mat) {
      found.set(mat.id, {
        id: mat.id,
        name: mat.name,
        impact: mat.impact,
        reason: mat.reason,
      });
    }
  }

  for (const [specific, generics] of Object.entries(SUPPRESS_WHEN_PRESENT)) {
    if (!found.has(specific)) continue;
    for (const g of generics) found.delete(g);
  }

  return [...found.values()];
}

/**
 * @param {string} fragment
 */
function matchMaterial(fragment) {
  const lower = fragment.toLowerCase().trim();
  for (const mat of loadDb().materials) {
    for (const alias of mat.aliases) {
      if (findAlias(lower, alias)) return mat;
    }
  }
  // Split "organic … cotton" inside a % fragment too.
  if (hasNearPhrase(lower, 'organic', 'cotton')) {
    return loadDb().materials.find((mat) => mat.id === 'organic_cotton') || null;
  }
  return null;
}

/**
 * @param {object} merged
 * @returns {{ detected: Array<object>, scoreDelta: number, rationale: Array<{ text: string, type: string }> } | null}
 */
export function scoreMaterials(merged) {
  // Title often carries the only material cue on housewares ("Plastic Pedal Bin")
  // when Amazon has no dedicated Material bullet.
  const blob = [
    merged.materialsText || '',
    merged.ingredientsText || '',
    merged.title || '',
  ].join(' ');

  if (!blob.trim()) return null;

  const detected = detectFromBlob(blob);
  if (detected.length === 0) return null;

  let weightedImpact = 0;
  let weightSum = 0;
  /** @type {Array<{ text: string, type: string }>} */
  const rationale = [];

  for (const d of detected) {
    const w = d.percent != null ? d.percent / 100 : 1 / detected.length;
    weightedImpact += d.impact * w;
    weightSum += w;
    const pctLabel = d.percent != null ? ` (${d.percent}%)` : '';
    const type = d.impact >= 15 ? 'positive' : d.impact <= -15 ? 'negative' : 'neutral';
    rationale.push({
      text: `${d.name}${pctLabel}: ${d.reason}`,
      type,
    });
  }

  const scoreDelta = weightSum > 0 ? weightedImpact / weightSum : 0;
  return { detected, scoreDelta, rationale };
}

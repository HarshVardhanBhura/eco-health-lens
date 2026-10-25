import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** More-specific materials should not also count their generic parent. */
const SUPPRESS_WHEN_PRESENT = {
  organic_cotton: ['cotton'],
  recycled_polyester: ['polyester'],
};

/** Titles split these modifiers from their fibre: "Organic 100% Egyptian Cotton". */
const SPLIT_PHRASES = [
  ['organic', 'cotton', 'organic_cotton'],
  ['recycled', 'polyester', 'recycled_polyester'],
];

/**
 * Share (%) of a material listed without a percentage when the listed ones
 * already make 100% — a lining or trim beside "100% nylon".
 */
const UNLISTED_SHARE_PCT = 10;

/** A percentage never belongs to a material across one of these. */
const CLAUSE_BREAK = /[,;|/\n+&]|\band\b|\.\s|\.$/;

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

/** @param {string} text */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * "non-organic cotton", "plastic-free", "free from PVC": the text names the
 * material only to say it is not there.
 * @param {string} lower
 * @param {number} start
 * @param {number} end
 */
function isNegated(lower, start, end) {
  const before = lower.slice(Math.max(0, start - 12), start);
  const after = lower.slice(end, end + 8);
  return (
    /(?:\bnon[-\s]?|\bno\s+|\bwithout\s+|\bfree\s+(?:from|of)\s+)$/.test(before) ||
    /^[-\s]?free\b/.test(after)
  );
}

/**
 * Every place the text names a material, as whole words ("silky" is not silk),
 * with where it starts and ends. A longer name wins over one inside it
 * ("organic cotton" over "cotton").
 * @param {string} lower
 * @returns {Array<{ mat: { id: string, name: string, impact: number, reason: string }, start: number, end: number }>}
 */
function materialMentions(lower) {
  const { materials } = loadDb();
  const mentions = [];
  for (const mat of materials) {
    for (const alias of mat.aliases) {
      const re = new RegExp(`(?<![a-z])${escapeRegExp(alias)}(?:e?s)?(?![a-z])`, 'g');
      for (const m of lower.matchAll(re)) {
        const end = m.index + m[0].length;
        if (!isNegated(lower, m.index, end)) mentions.push({ mat, start: m.index, end });
      }
    }
  }
  const byId = Object.fromEntries(materials.map((mat) => [mat.id, mat]));
  for (const [left, right, id] of SPLIT_PHRASES) {
    const re = new RegExp(`\\b${left}\\b[\\w\\s%.\\-]{0,40}?\\b${right}\\b`, 'g');
    for (const m of lower.matchAll(re)) {
      const end = m.index + m[0].length;
      if (!byId[id] || isNegated(lower, m.index, end)) continue;
      // A modifier and filler in between ("100% egyptian"), never another material.
      if (mentions.some((x) => x.start > m.index && x.end < end - right.length)) continue;
      mentions.push({ mat: byId[id], start: m.index, end });
    }
  }
  mentions.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
  /** @type {typeof mentions} */
  const kept = [];
  for (const m of mentions) {
    if (!kept.some((k) => m.start >= k.start && m.end <= k.end)) kept.push(m);
  }
  return kept.sort((a, b) => a.start - b.start);
}

/**
 * Pair each "NN%" with the material it describes: the one right after it
 * ("95% polyester") or right before it ("Cotton 95%"), whichever way this text
 * writes its composition, and never across a comma or "and". So "95% polyester
 * and cotton lining" gives the 95% to polyester, not to the first material in
 * our table.
 * @param {string} lower
 * @param {ReturnType<typeof materialMentions>} mentions
 * @returns {Map<ReturnType<typeof materialMentions>[number], number>}
 */
function pairPercentages(lower, mentions) {
  const percents = [...lower.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)]
    .map((m) => ({ value: Number(m[1]), start: m.index, end: m.index + m[0].length }))
    .filter((p) => p.value > 0 && p.value <= 100);
  const adjacent = (gap) => /^[\s:(–-]*$/.test(gap);
  const after = percents.filter((p) =>
    mentions.some((m) => m.start >= p.end && adjacent(lower.slice(p.end, m.start)))
  ).length;
  const before = percents.filter((p) =>
    mentions.some((m) => m.end <= p.start && adjacent(lower.slice(m.end, p.start)))
  ).length;
  const percentFirst = after >= before;

  /** @type {Map<ReturnType<typeof materialMentions>[number], number>} */
  const paired = new Map();
  for (const p of percents) {
    // "Organic 100% Egyptian Cotton", or the alias "100% cotton": the
    // percentage sits inside the name.
    let mention = mentions.find((m) => m.start <= p.start && m.end >= p.end);
    if (!mention) {
      const candidates = percentFirst
        ? mentions.filter(
            (m) => m.start >= p.end && m.start - p.end <= 40 && !CLAUSE_BREAK.test(lower.slice(p.end, m.start))
          )
        : mentions
            .filter(
              (m) => m.end <= p.start && p.start - m.end <= 40 && !CLAUSE_BREAK.test(lower.slice(m.end, p.start))
            )
            .reverse();
      mention = candidates.find((m) => !paired.has(m));
    }
    if (mention && !paired.has(mention)) paired.set(mention, p.value);
  }
  return paired;
}

/**
 * @param {string} blob
 * @returns {Array<{ id: string, name: string, impact: number, reason: string, percent?: number }>}
 */
function detectFromBlob(blob) {
  const lower = blob.toLowerCase();
  const mentions = materialMentions(lower);
  const paired = pairPercentages(lower, mentions);
  /** @type {Map<string, { id: string, name: string, impact: number, reason: string, percent?: number }>} */
  const found = new Map();
  for (const m of mentions) {
    const entry = found.get(m.mat.id) || {
      id: m.mat.id,
      name: m.mat.name,
      impact: m.mat.impact,
      reason: m.mat.reason,
    };
    // The title and the material field often both say "100% cotton" — one share.
    if (paired.has(m)) entry.percent = Math.max(entry.percent ?? 0, paired.get(m));
    found.set(m.mat.id, entry);
  }

  for (const [specific, generics] of Object.entries(SUPPRESS_WHEN_PRESENT)) {
    const kept = found.get(specific);
    if (!kept) continue;
    for (const g of generics) {
      const generic = found.get(g);
      if (generic?.percent != null && kept.percent == null) kept.percent = generic.percent;
      found.delete(g);
    }
  }

  return [...found.values()];
}

/**
 * @param {object} merged
 * @returns {{ detected: Array<object>, scoreDelta: number, rationale: Array<{ text: string, type: string }> } | null}
 */
export function scoreMaterials(merged) {
  // Title often carries the only material cue on housewares ("Plastic Pedal Bin")
  // when Amazon has no dedicated Material bullet. Newlines keep a percentage in
  // one field from pairing with a material in the next.
  const blob = [
    merged.materialsText || '',
    merged.ingredientsText || '',
    merged.title || '',
  ].join('\n');

  if (!blob.trim()) return null;

  const detected = detectFromBlob(blob);
  if (detected.length === 0) return null;

  // Materials without a percentage share what the listed ones leave; once those
  // make 100%, they are minor parts.
  const listedPct = detected.reduce((sum, d) => sum + (d.percent ?? 0), 0);
  const unlisted = detected.filter((d) => d.percent == null).length;
  const unlistedPct = unlisted
    ? listedPct < 100
      ? (100 - listedPct) / unlisted
      : UNLISTED_SHARE_PCT
    : 0;

  let weightedImpact = 0;
  let weightSum = 0;
  /** @type {Array<{ text: string, type: string }>} */
  const rationale = [];

  for (const d of detected) {
    const w = d.percent ?? unlistedPct;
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

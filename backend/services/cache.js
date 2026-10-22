import { createHash } from 'crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = process.env.CACHE_FILE || join(__dirname, '..', 'data', 'cache.json');
const TTL_SECONDS = 7 * 24 * 60 * 60;
/** Bump when scoring/extraction logic changes to invalidate old cached results. */
export const CACHE_SCHEMA_VERSION = 'v82';
/** Rows kept at most; the oldest go first once this is exceeded. */
const MAX_ENTRIES = 2000;

/**
 * Request fields that never influence the result: the page URL (carries
 * per-user query strings) and the cache-bypass flag itself.
 */
const KEY_IGNORED_FIELDS = new Set(['url', 'forceRefresh']);

/** @type {Record<string, { payload: object, created_at: number }>} */
let memory = {};

function loadStore() {
  try {
    if (existsSync(CACHE_FILE)) {
      memory = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    }
  } catch {
    memory = {};
  }
}

function saveStore() {
  saveTimer = null;
  try {
    mkdirSync(dirname(CACHE_FILE), { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify(memory), 'utf8');
  } catch {
    /* ignore write errors in dev */
  }
}

/**
 * The whole store is rewritten on save (several MB when full), and a listing
 * batch stores up to 24 results at once — so writes are coalesced instead of
 * blocking the event loop once per result.
 */
const SAVE_DELAY_MS = 2000;
/** @type {ReturnType<typeof setTimeout> | null} */
let saveTimer = null;

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(saveStore, SAVE_DELAY_MS);
  saveTimer.unref?.();
}

loadStore();
process.once('exit', () => {
  if (saveTimer) saveStore();
});

/**
 * Results are computed from page data and pack images the client sends, so the
 * key covers every input that can change the result — not just the ASIN. A
 * stored result is only returned for a request carrying the same data, so one
 * client's (possibly fabricated) payload is never served to another client.
 * @param {object} payload
 */
export function cacheKey(payload) {
  const retailer = payload.retailer || 'unknown';
  const id = payload.asin || (payload.barcode ? `barcode:${payload.barcode}` : `url:${payload.url}`);
  return `${retailer}:${id}:${CACHE_SCHEMA_VERSION}:${payloadDigest(payload)}`;
}

/** @param {object} payload */
function payloadDigest(payload) {
  const hash = createHash('sha256');
  const relevant = Object.fromEntries(
    Object.entries(payload).filter(([field]) => !KEY_IGNORED_FIELDS.has(field))
  );
  updateCanonicalJson(hash, relevant);
  return hash.digest('hex');
}

/**
 * Stream `value` into `hash` as canonical JSON (sorted keys) without first
 * serializing the whole payload, which can carry ~27 MB of base64 images.
 * @param {import('crypto').Hash} hash
 * @param {unknown} value
 */
function updateCanonicalJson(hash, value) {
  if (Array.isArray(value)) {
    hash.update('[');
    value.forEach((item, i) => {
      if (i) hash.update(',');
      updateCanonicalJson(hash, item);
    });
    hash.update(']');
  } else if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    hash.update('{');
    keys.forEach((k, i) => {
      if (i) hash.update(',');
      hash.update(`${JSON.stringify(k)}:`);
      updateCanonicalJson(hash, value[k]);
    });
    hash.update('}');
  } else {
    hash.update(JSON.stringify(value) ?? 'null');
  }
}

export function getCached(key) {
  const now = Math.floor(Date.now() / 1000);
  const row = memory[key];
  if (!row) return null;
  const ttl = row.ttl || TTL_SECONDS;
  if (now - row.created_at > ttl) {
    delete memory[key];
    scheduleSave();
    return null;
  }
  return row.payload;
}

/**
 * @param {string} key
 * @param {object} result
 * @param {number} [ttlSeconds] per-entry TTL (defaults to 7 days). Weak/estimated
 *   results pass a shorter TTL so reloads stay fast but are re-checked sooner.
 */
export function setCached(key, result, ttlSeconds = TTL_SECONDS) {
  const now = Math.floor(Date.now() / 1000);
  memory[key] = {
    payload: result,
    created_at: now,
    ttl: ttlSeconds,
  };
  pruneStore(now);
  scheduleSave();
}

/**
 * Drop expired rows, then the oldest beyond MAX_ENTRIES. Content-based keys
 * mean several rows per product, and the whole store is rewritten on each save.
 * @param {number} now unix seconds
 */
function pruneStore(now) {
  for (const [key, row] of Object.entries(memory)) {
    if (now - row.created_at > (row.ttl || TTL_SECONDS)) delete memory[key];
  }
  const keys = Object.keys(memory);
  if (keys.length <= MAX_ENTRIES) return;
  keys.sort((a, b) => memory[a].created_at - memory[b].created_at);
  for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) delete memory[key];
}

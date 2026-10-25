/**
 * Memo of OCR and barcode-decode results, keyed by a hash of the exact image
 * bytes a pass reads (an upload, a server-fetched Amazon image, or a sharp crop
 * of either) plus the engine settings. Only pixels go into the key — never
 * client-supplied text — so an entry is only read back by a request carrying
 * the same image, and it holds exactly what the engine returned for it. Repeat
 * images (the same product viewed by different users) skip Tesseract and zxing.
 * In-memory and LRU-bounded; it resets when the process restarts.
 */
import { createHash } from 'crypto';

/** Rough cap on stored results, in characters of their JSON (~16 MB). */
const DEFAULT_BUDGET_CHARS = 8_000_000;

/**
 * @param {{ budgetChars?: number }} [options]
 */
export function createOcrMemo({ budgetChars = DEFAULT_BUDGET_CHARS } = {}) {
  /** @type {Map<string, { value: unknown, weight: number }>} */
  const entries = new Map();
  let weight = 0;

  return {
    /** @param {string} key */
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      // Re-insert so Map order tracks recency (least recently used first).
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    /**
     * @param {string} key
     * @param {unknown} value
     */
    set(key, value) {
      const prev = entries.get(key);
      if (prev) {
        weight -= prev.weight;
        entries.delete(key);
      }
      const entry = { value, weight: key.length + JSON.stringify(value).length };
      entries.set(key, entry);
      weight += entry.weight;
      for (const [oldKey, old] of entries) {
        if (weight <= budgetChars) break;
        entries.delete(oldKey);
        weight -= old.weight;
      }
    },
    stats: () => ({ entries: entries.size, weight }),
  };
}

export const ocrMemo = createOcrMemo();

/**
 * @param {string} kind engine namespace, e.g. 'tesseract' or 'zxing'
 * @param {Buffer} buffer image bytes the engine reads
 * @param {Record<string, unknown>} [settings] engine settings that affect the output
 */
export function memoKey(kind, buffer, settings = {}) {
  const digest = createHash('sha256').update(buffer).digest('hex');
  const canonical = JSON.stringify(
    Object.keys(settings)
      .sort()
      .map((k) => [k, settings[k]])
  );
  return `${kind}:${digest}:${canonical}`;
}

/**
 * Keep only what the pipeline reads from a Tesseract result (text and line
 * boxes), so memo hits and live passes hand back the same shape.
 * @param {{ data?: { text?: string, lines?: Array<{ text: string, confidence: number, bbox: object }> } }} result
 */
function toMemoResult(result) {
  const data = result?.data || {};
  return {
    data: {
      text: data.text || '',
      lines: (data.lines || []).map((line) => ({
        text: line.text,
        confidence: line.confidence,
        bbox: line.bbox,
      })),
    },
  };
}

/**
 * Stand-in for the part of the tesseract.js Worker API the pipeline uses
 * (setParameters / recognize / terminate) that answers repeat passes from the
 * memo. The real worker is only created on the first miss, so a fully memoized
 * request never starts Tesseract.
 * @param {() => Promise<import('tesseract.js').Worker>} create
 * @param {ReturnType<typeof createOcrMemo>} [memo]
 */
export function createMemoizedOcrWorker(create, memo = ocrMemo) {
  /** Settings requested so far; applied to the real worker right before each pass. */
  const desired = {};
  const applied = {};
  /** @type {Promise<import('tesseract.js').Worker> | null} */
  let real = null;
  // Passes run one at a time, each with the settings current when it was
  // requested (a timed-out pass can still be running when the next is queued).
  let queue = Promise.resolve();
  let hits = 0;
  let misses = 0;

  const ready = () => (real ??= create());

  return {
    /** @param {Record<string, string>} params */
    async setParameters(params) {
      Object.assign(desired, params);
    },
    /**
     * Memoized result for this image under the current settings, if any.
     * @param {Buffer} buffer
     */
    lookup(buffer) {
      const hit = memo.get(memoKey('tesseract', buffer, desired));
      if (hit) hits++;
      return hit;
    },
    ready,
    /** @param {Buffer} buffer */
    async recognize(buffer) {
      const settings = { ...desired };
      const key = memoKey('tesseract', buffer, settings);
      const hit = memo.get(key);
      if (hit) {
        hits++;
        return hit;
      }
      misses++;
      const pass = queue.then(async () => {
        const worker = await ready();
        const changed = Object.fromEntries(
          Object.entries(settings).filter(([k, v]) => applied[k] !== v)
        );
        if (Object.keys(changed).length) {
          await worker.setParameters(changed);
          Object.assign(applied, changed);
        }
        const result = toMemoResult(await worker.recognize(buffer));
        memo.set(key, result);
        return result;
      });
      queue = pass.catch(() => {});
      return pass;
    },
    async terminate() {
      const worker = await real?.catch(() => null);
      await worker?.terminate();
    },
    memoStats: () => ({ hits, misses }),
  };
}

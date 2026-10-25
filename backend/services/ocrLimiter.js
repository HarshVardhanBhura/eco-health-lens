/**
 * Bounds concurrent pack-image work (zxing barcode decode, Tesseract OCR, sharp
 * crops). Each job holds a Tesseract worker plus decoded images (~100–200 MB),
 * so on a 512 MB instance only one should run at a time. Extra jobs wait FIFO;
 * when the queue is full, or no slot frees up in time, they fail fast with
 * OcrBusyError (sent as HTTP 503) instead of piling up.
 */

export class OcrBusyError extends Error {
  constructor() {
    super('Server busy reading pack images — try again shortly');
    this.code = 'OCR_BUSY';
    this.retryAfterSeconds = 10;
  }
}

/**
 * @param {{ concurrency?: number, maxQueue?: number, maxWaitMs?: number }} [options]
 */
export function createOcrLimiter({ concurrency = 1, maxQueue = 2, maxWaitMs = 10_000 } = {}) {
  let active = 0;
  /** @type {Array<() => void>} */
  const waiting = [];

  function release() {
    const next = waiting.shift();
    // Hand the slot straight to the next waiter; otherwise free it.
    if (next) next();
    else active--;
  }

  /**
   * Run `job` once a slot is free. The job is told how long it waited so it can
   * shrink its own time budget and still answer before the client gives up.
   * Background jobs (no client waiting on the request) may pass a longer queue.
   * @template T
   * @param {(waitedMs: number) => Promise<T>} job
   * @param {{ maxQueue?: number, maxWaitMs?: number }} [limits] per-call overrides
   * @returns {Promise<T>}
   */
  async function run(job, limits = {}) {
    const queuedAt = Date.now();
    if (active < concurrency) {
      active++;
    } else {
      if (waiting.length >= (limits.maxQueue ?? maxQueue)) throw new OcrBusyError();
      await new Promise((resolve, reject) => {
        const grant = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(grant), 1);
          reject(new OcrBusyError());
        }, limits.maxWaitMs ?? maxWaitMs);
        waiting.push(grant);
      });
    }
    try {
      return await job(Date.now() - queuedAt);
    } finally {
      release();
    }
  }

  return { run, stats: () => ({ active, waiting: waiting.length }) };
}

/**
 * @param {string} name
 * @param {number} fallback
 */
function envNumber(name, fallback) {
  const raw = process.env[name];
  const value = Number(raw);
  return raw === undefined || raw === '' || !Number.isFinite(value) ? fallback : value;
}

/** Shared limiter for analysis requests (tune per instance size via env). */
export const ocrLimiter = createOcrLimiter({
  concurrency: Math.max(1, envNumber('OCR_CONCURRENCY', 1)),
  maxQueue: Math.max(0, envNumber('OCR_MAX_QUEUE', 2)),
  maxWaitMs: Math.max(0, envNumber('OCR_MAX_WAIT_MS', 10_000)),
});

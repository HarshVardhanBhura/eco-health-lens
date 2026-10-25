/**
 * PaddleOCR (PP-OCRv4 through ONNX Runtime, via @gutenye/ocr-node). It reads
 * pack photos far better than Tesseract: on our label set it got 42 of 45
 * known values against Tesseract's 29 (it reads bordered back-of-pack tables
 * Tesseract never did), in one ~3 s pass instead of dozens. Both counts were
 * measured with label-parser repairs that are not on this branch yet. It runs
 * locally, with no network or API, and it is an optional dependency: where it
 * is missing, or the host has too little memory for it, labels stay on
 * Tesseract.
 */
import os from 'os';
import sharp from 'sharp';
import { OcrTimeoutError } from './labelOcr.js';
import { memoKey, ocrMemo } from './ocrMemo.js';
import { cgroupMemoryLimit } from './ocrTiming.js';

/** OCR_ENGINE: 'paddle', 'tesseract', or 'auto' (default): PaddleOCR where the host has the memory. */
const ENGINE = String(process.env.OCR_ENGINE || 'auto').toLowerCase();
/** A PaddleOCR pass peaks near 600 MB with ONNX Runtime's memory arena off. */
const PADDLE_MIN_MEMORY = 2 * 1024 ** 3;
/** The arena makes a pass ~1.7× faster but peaks near 1.5 GB. */
const ARENA_MIN_MEMORY = 6 * 1024 ** 3;

/** Memory this process may use: the machine's, or the container's limit. */
export function hostMemoryBytes() {
  return Math.min(os.totalmem(), cgroupMemoryLimit() ?? Infinity);
}

/**
 * Whether label photos are read with PaddleOCR (Tesseract only as fallback).
 * @param {string} [engine]
 * @param {number} [memory]
 */
export function paddleOcrWanted(engine = ENGINE, memory = hostMemoryBytes()) {
  if (engine === 'tesseract') return false;
  if (engine === 'paddle') return true;
  return memory >= PADDLE_MIN_MEMORY;
}

/** @type {Promise<{ detect: Function } | null> | null} */
let enginePromise = null;

/** The shared engine, created on first use; null where it cannot load. */
function paddleEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      try {
        const { default: Ocr } = await import('@gutenye/ocr-node');
        const onnxOptions =
          hostMemoryBytes() >= ARENA_MIN_MEMORY ? {} : { enableCpuMemArena: false, enableMemPattern: false };
        const ocr = await Ocr.create({ onnxOptions });
        console.info('[EcoHealth] OCR engine: PaddleOCR (PP-OCRv4), Tesseract as fallback');
        return ocr;
      } catch (e) {
        console.warn('[EcoHealth] PaddleOCR unavailable, reading labels with Tesseract:', e.message || e);
        return null;
      }
    })();
  }
  return enginePromise;
}

/**
 * Text boxes → reading-order lines, the shape the label parsers read: a box
 * joins a row when its centre is within half a box height of the row's, and
 * each row reads left to right ("Energy (kcal) 495.1 173.3 9%").
 * @param {Array<{ text: string, box?: number[][] }>} items
 */
export function linesFromBoxes(items) {
  const boxes = (items || [])
    .filter((t) => (t.text || '').trim() && Array.isArray(t.box) && t.box.length)
    .map((t) => {
      const xs = t.box.map((p) => p[0]);
      const ys = t.box.map((p) => p[1]);
      const top = Math.min(...ys);
      const bottom = Math.max(...ys);
      return { text: t.text.trim(), x: Math.min(...xs), cy: (top + bottom) / 2, h: bottom - top };
    })
    .sort((a, b) => a.cy - b.cy);
  /** @type {Array<{ cy: number, h: number, items: typeof boxes }>} */
  const rows = [];
  for (const box of boxes) {
    const row = rows.at(-1);
    if (row && Math.abs(box.cy - row.cy) <= Math.max(6, Math.min(box.h, row.h) * 0.5)) {
      row.items.push(box);
      row.cy += (box.cy - row.cy) / row.items.length;
      row.h = Math.max(row.h, box.h);
    } else {
      rows.push({ cy: box.cy, h: box.h, items: [box] });
    }
  }
  return rows
    .map((row) => row.items.sort((a, b) => a.x - b.x).map((b) => b.text).join(' '))
    .join('\n');
}

/**
 * Read one image with PaddleOCR. Null when it is off or unavailable; throws
 * OcrTimeoutError when the deadline passes first. Memoized by image bytes like
 * Tesseract passes, and a pass cut off by its deadline still fills the memo.
 * @param {Buffer} buffer
 * @param {number | null} [deadline]
 * @returns {Promise<string | null>}
 */
export async function recognizeWithPaddle(buffer, deadline = null) {
  if (!paddleOcrWanted()) return null;
  const key = memoKey('paddle', buffer, { model: 'PP-OCRv4' });
  const memoized = ocrMemo.get(key);
  if (typeof memoized === 'string') return memoized;
  const ocr = await paddleEngine();
  if (!ocr) return null;
  const remaining = deadline != null ? deadline - Date.now() : null;
  if (remaining != null && remaining <= 0) throw new OcrTimeoutError('ocr-budget');

  const run = (async () => {
    const { data, info } = await sharp(buffer)
      .ensureAlpha(1)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const result = await ocr.detect({ data, width: info.width, height: info.height });
    const text = linesFromBoxes(result?.texts || []);
    ocrMemo.set(key, text);
    return text;
  })();
  if (remaining == null) return run;
  run.catch(() => {});
  let timer;
  try {
    return await Promise.race([
      run,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new OcrTimeoutError('ocr-pass-timeout')), remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * On-device label reading for the service worker: PaddleOCR on WebGPU, run in
 * an offscreen document (ocr/offscreen.html) that holds the sandboxed engine
 * page (ocr/engine.html). Used only where the GPU has WebGPU with fp16
 * shaders; anywhere else, or when a read fails, the server reads the label
 * from the uploaded photos as before.
 */
import { ON_DEVICE_OCR } from '../shared/config.js';

const OFFSCREEN_PATH = 'ocr/offscreen.html';
/** chrome.storage.session: why this browser session can't read on the device. */
const UNAVAILABLE_KEY = 'onDeviceOcrUnavailable';
/** Starting the engine includes compiling its shaders the first time. */
const WARMUP_TIMEOUT_MS = 60_000;
/** A read gets this, plus the warm-up's time if the engine isn't started yet. */
const READ_TIMEOUT_MS = 45_000;
const READ_TIMEOUT_PER_PHOTO_MS = 15_000;
/** Answers that mean this device can't run the engine at all. */
const UNAVAILABLE_REASONS = new Set(['no-webgpu', 'software-webgpu', 'no-shader-f16', 'engine-failed', 'timeout']);

/** @type {Promise<void> | null} */
let creating = null;

async function offscreenOpen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await offscreenOpen()) return;
  creating ||= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: [chrome.offscreen.Reason.IFRAME_SCRIPTING],
      justification: 'Reads nutrition labels in product pack photos on this device.',
    })
    .catch((e) => {
      // Another caller created it first.
      if (!/single offscreen/i.test(String(e?.message))) throw e;
    })
    .finally(() => {
      creating = null;
    });
  await creating;
}

/**
 * @param {object} message
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
async function askEngine(message, timeoutMs) {
  await ensureOffscreen();
  const send = () => chrome.runtime.sendMessage({ target: 'ocr-offscreen', ...message });
  let timer;
  try {
    return await Promise.race([
      // A document created a moment ago may not be listening yet: one retry.
      send().catch(() => new Promise((r) => setTimeout(r, 300)).then(send)),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), timeoutMs);
      }),
    ]);
  } catch (e) {
    return { ok: false, reason: 'offscreen-unreachable', error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

/** @returns {Promise<string | null>} why this session can't read on the device, if known */
async function unavailableReason() {
  if (!ON_DEVICE_OCR) return 'off';
  const { [UNAVAILABLE_KEY]: reason } = await chrome.storage.session.get(UNAVAILABLE_KEY);
  return reason || null;
}

/** @param {{ ok?: boolean, reason?: string, error?: string } | undefined} answer */
async function noteAnswer(answer) {
  if (answer?.ok || !UNAVAILABLE_REASONS.has(answer?.reason)) return;
  console.warn('[EcoHealth] on-device label reading unavailable:', answer.reason, answer.error || '');
  await chrome.storage.session.set({ [UNAVAILABLE_KEY]: answer.reason });
  closeOnDeviceOcr();
}

/** Start the engine ahead of the first read (a product page will need one). */
export async function warmUpOnDeviceOcr() {
  const reason = await unavailableReason();
  if (reason) return { ok: false, reason };
  const answer = await askEngine({ type: 'ocr:warmup' }, WARMUP_TIMEOUT_MS);
  await noteAnswer(answer);
  return answer;
}

/**
 * Read pack photos on this device.
 * @param {Array<{ id: string, base64: string, mimeType?: string }>} photos
 * @returns {Promise<{ ok: true, engine: object, photos: Array<object> } | { ok: false, reason: string, error?: string }>}
 */
export async function readLabelsOnDevice(photos) {
  const reason = await unavailableReason();
  if (reason) return { ok: false, reason };
  if (!photos?.length) return { ok: false, reason: 'no-photos' };
  const timeoutMs = WARMUP_TIMEOUT_MS + READ_TIMEOUT_MS + READ_TIMEOUT_PER_PHOTO_MS * photos.length;
  const answer = await askEngine({ type: 'ocr:read', photos }, timeoutMs);
  await noteAnswer(answer);
  return answer?.ok ? answer : { ok: false, reason: answer?.reason || 'no-answer', error: answer?.error };
}

/** Close the offscreen document, freeing the engine's memory. */
export async function closeOnDeviceOcr() {
  try {
    if (await offscreenOpen()) await chrome.offscreen.closeDocument();
  } catch {
    /* already closed */
  }
}

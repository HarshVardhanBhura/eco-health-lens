/**
 * Offscreen document for on-device label reading. It holds the sandboxed OCR
 * engine page (engine.html, which may use eval for OpenCV.js) in an iframe and
 * relays the service worker's requests to it: messages with
 * target 'ocr-offscreen' come in through chrome.runtime, go to the engine by
 * postMessage, and the engine's answer goes back as the response.
 * After IDLE_MS without a request it asks the service worker to close it,
 * which frees the engine's memory (a few hundred MB).
 */
const IDLE_MS = 10 * 60_000;

const frame = document.createElement('iframe');
frame.src = chrome.runtime.getURL('ocr/engine.html');
document.body.append(frame);

/** Resolves once the engine page's script is listening. */
const engineReady = new Promise((resolve) => {
  addEventListener('message', function onHello(event) {
    if (event.source !== frame.contentWindow || event.data?.type !== 'ocr:hello') return;
    removeEventListener('message', onHello);
    resolve();
  });
});

/** @type {Map<number, (body: object) => void>} */
const pending = new Map();
let nextId = 1;
// The engine page is sandboxed (an opaque "null" origin), so check the sender.
addEventListener('message', (event) => {
  if (event.source !== frame.contentWindow || event.data?.type !== 'ocr:done') return;
  const done = pending.get(event.data.id);
  if (!done) return;
  pending.delete(event.data.id);
  const { type, id, ...body } = event.data;
  done(body);
});

/**
 * @param {object} message
 * @param {Transferable[]} [transfer]
 */
async function askEngine(message, transfer = []) {
  await engineReady;
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    frame.contentWindow.postMessage({ ...message, id }, '*', transfer);
  });
}

/** @param {string} base64 */
function bytesOf(base64) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64).buffer;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

let idleTimer = null;
function restartIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!pending.size) chrome.runtime.sendMessage({ type: 'OCR_OFFSCREEN_IDLE' }).catch(() => {});
    else restartIdleTimer();
  }, IDLE_MS);
}

/** @param {{ type: string, photos?: Array<{ id: string, base64: string, mimeType?: string }> }} message */
async function handle(message) {
  if (message.type === 'ocr:warmup') return askEngine({ type: 'ocr:warmup' });
  if (message.type === 'ocr:read') {
    const photos = (message.photos || []).map((p) => ({ id: p.id, mimeType: p.mimeType, bytes: bytesOf(p.base64) }));
    return askEngine({ type: 'ocr:read', photos }, photos.map((p) => p.bytes));
  }
  return { ok: false, reason: 'unknown-request' };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'ocr-offscreen') return false;
  restartIdleTimer();
  handle(message)
    .catch((e) => ({ ok: false, reason: 'offscreen-failed', error: String(e?.message || e) }))
    .then((body) => {
      restartIdleTimer();
      sendResponse(body);
    });
  return true;
});
restartIdleTimer();

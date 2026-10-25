/**
 * On-device OCR engine: PaddleOCR (PP-OCRv4, fp16) on ONNX Runtime Web's
 * native WebGPU backend. It runs in a sandboxed extension page (extension/ocr/engine.html), since OpenCV.js needs
 * eval, which other extension pages forbid. The offscreen document
 * (extension/ocr/offscreen.js) holds that page in an iframe and relays the
 * service worker's requests, each answered by one { type: 'ocr:done', id }:
 *   { type: 'ocr:warmup', id }  start the engine and compile its shaders
 *   { type: 'ocr:read', id, photos: [{ id, bytes: ArrayBuffer, mimeType }] }
 * build-ocr.mjs bundles this file, with patch-ocr-common.mjs applied to the
 * library, into extension/ocr/vendor/engine.js.
 */
import * as ort from 'onnxruntime-web';
import Ocr from '@gutenye/ocr-browser';

const base = new URL('./', location.href);
ort.env.wasm.wasmPaths = new URL('vendor/ort/', base).href;
// A sandboxed page is never cross-origin isolated, so WebAssembly gets one
// thread; on WebGPU it only runs the few ops the GPU doesn't.
ort.env.wasm.numThreads = 1;

/** Recorded with every read, so the server can tell which engine made it. */
const ENGINE = { name: 'paddle-browser', model: 'PP-OCRv4 fp16', runtime: `onnxruntime-web ${ort.env.versions?.web || ''}`.trim() };
/** Bigger photos are shrunk to this longest side (Amazon's are 1,500 px). */
const MAX_SIDE = 2560;

/** @type {Promise<{ ok: true, ocr: any, gpu: object } | { ok: false, reason: string, error?: string }> | null} */
let engine = null;

function startEngine() {
  engine ||= (async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) return { ok: false, reason: 'no-webgpu' };
    if (adapter.info?.isFallbackAdapter) return { ok: false, reason: 'software-webgpu' };
    // The fp16 models need fp16 shaders; without them the server reads labels.
    if (!adapter.features.has('shader-f16')) return { ok: false, reason: 'no-shader-f16' };
    const models = new URL('models/', base);
    const ocr = await Ocr.create({
      models: {
        detectionPath: new URL('ch_PP-OCRv4_det_infer.fp16.onnx', models).href,
        recognitionPath: new URL('ch_PP-OCRv4_rec_infer.argmax.fp16.onnx', models).href,
        dictionaryPath: new URL('ppocr_keys_v1.txt', models).href,
      },
      onnxOptions: { executionProviders: ['webgpu'] },
    });
    // One small read compiles both models' shaders before a real label arrives.
    await ocr.detect(sampleLine());
    return { ok: true, ocr, gpu: { vendor: adapter.info?.vendor || '', architecture: adapter.info?.architecture || '' } };
  })().catch((e) => {
    engine = null;
    return { ok: false, reason: 'engine-failed', error: String(e?.message || e) };
  });
  return engine;
}

/** A line of dark text on white, for the warm-up read. */
function sampleLine() {
  const canvas = new OffscreenCanvas(320, 64);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 320, 64);
  ctx.fillStyle = '#000';
  ctx.font = '28px sans-serif';
  ctx.fillText('Energy 100 kcal', 16, 42);
  const { data, width, height } = ctx.getImageData(0, 0, 320, 64);
  return { data, width, height };
}

/**
 * @param {ArrayBuffer} bytes
 * @param {string} mimeType
 */
async function pixelsOf(bytes, mimeType) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType || 'image/jpeg' }));
  const factor = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * factor);
  const h = Math.round(bitmap.height * factor);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const { data, width, height } = ctx.getImageData(0, 0, w, h);
  return { data, width, height };
}

/** @param {Array<{ id: string, bytes: ArrayBuffer, mimeType?: string }>} photos */
async function read(photos) {
  const started = await startEngine();
  if (!started.ok) return started;
  const results = [];
  for (const photo of photos) {
    const t0 = performance.now();
    try {
      const pixels = await pixelsOf(photo.bytes, photo.mimeType);
      const out = await started.ocr.detect(pixels);
      results.push({
        id: photo.id,
        width: pixels.width,
        height: pixels.height,
        ms: Math.round(performance.now() - t0),
        lines: out.texts.map((t) => ({ text: t.text, score: t.mean, box: t.box })),
      });
    } catch (e) {
      results.push({ id: photo.id, error: String(e?.message || e) });
    }
  }
  return { ok: true, engine: { ...ENGINE, gpu: started.gpu }, photos: results };
}

/** @param {any} message */
async function handle(message) {
  if (message.type === 'ocr:warmup') {
    const started = await startEngine();
    return started.ok ? { ok: true, engine: { ...ENGINE, gpu: started.gpu } } : started;
  }
  if (message.type === 'ocr:read') return read(message.photos || []);
  return { ok: false, reason: 'unknown-request' };
}

// One request at a time: the engine's models can't run two reads at once.
let queue = Promise.resolve();
addEventListener('message', (event) => {
  if (event.source !== parent || !event.data?.type?.startsWith('ocr:')) return;
  const { id } = event.data;
  queue = queue
    .then(() => handle(event.data))
    .catch((e) => ({ ok: false, reason: 'engine-failed', error: String(e?.message || e) }))
    .then((body) => parent.postMessage({ ...body, type: 'ocr:done', id }, '*'));
});
parent.postMessage({ type: 'ocr:hello' }, '*');

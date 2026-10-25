/**
 * Builds the extension's on-device OCR engine into extension/ocr/vendor/
 * (git-ignored): the engine page's script (engine.js, with the library patched
 * by patch-ocr-common.mjs) and ONNX Runtime's WebGPU WebAssembly files. The
 * models in extension/ocr/models/ are committed; make-models.mjs regenerates
 * them. Run after `npm install` (repo root), and before loading the extension
 * unpacked; package-extension.mjs runs it too.
 * Usage: node scripts/ocr/build-ocr.mjs
 */
import { build } from 'esbuild';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ocrCommonPatchPlugin } from './patch-ocr-common.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ocrDir = join(root, 'extension', 'ocr');
const vendor = join(ocrDir, 'vendor');
const ort = join(root, 'node_modules', 'onnxruntime-web', 'dist');

const MODELS = ['ch_PP-OCRv4_det_infer.fp16.onnx', 'ch_PP-OCRv4_rec_infer.argmax.fp16.onnx', 'ppocr_keys_v1.txt'];
const missing = MODELS.filter((f) => !existsSync(join(ocrDir, 'models', f)));
if (missing.length) {
  console.error(`extension/ocr/models/ is missing ${missing.join(', ')} — run node scripts/ocr/make-models.mjs`);
  process.exit(1);
}
if (!existsSync(ort)) {
  console.error('onnxruntime-web is not installed — run npm install in the repo root');
  process.exit(1);
}

await build({
  entryPoints: [join(root, 'scripts', 'ocr', 'engine.js')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  outfile: join(vendor, 'engine.js'),
  plugins: [ocrCommonPatchPlugin],
  // OpenCV.js's Node-only branch requires these; the browser never takes it.
  external: ['fs', 'path', 'crypto'],
  // The native WebGPU backend (the package's default entry is the older JSEP one).
  alias: { 'onnxruntime-web': 'onnxruntime-web/webgpu' },
  logLevel: 'warning',
});

// The WebGPU backend runs inside this ("asyncify") WebAssembly build, which
// also runs the few ops WebGPU doesn't.
mkdirSync(join(vendor, 'ort'), { recursive: true });
for (const file of ['ort-wasm-simd-threaded.asyncify.wasm', 'ort-wasm-simd-threaded.asyncify.mjs']) {
  copyFileSync(join(ort, file), join(vendor, 'ort', file));
}

let total = 0;
for (const file of [
  join(vendor, 'engine.js'),
  join(vendor, 'ort', 'ort-wasm-simd-threaded.asyncify.wasm'),
  join(vendor, 'ort', 'ort-wasm-simd-threaded.asyncify.mjs'),
  ...MODELS.map((f) => join(ocrDir, 'models', f)),
]) {
  const size = statSync(file).size;
  total += size;
  console.log(`${(size / 1048576).toFixed(1).padStart(6)} MB  ${file.slice(root.length + 1).replaceAll('\\', '/')}`);
}
console.log(`${(total / 1048576).toFixed(1).padStart(6)} MB  on-device OCR in all`);

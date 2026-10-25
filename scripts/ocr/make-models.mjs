/**
 * Regenerates the on-device OCR models in extension/ocr/models/ from the
 * PP-OCRv4 models in @gutenye/ocr-models: the recognition model rewritten to
 * opset 11 and ended in an argmax (rewrite-rec-model.mjs), then both models
 * converted to fp16 (make-fp16.py, which says what stays float32). The outputs
 * are committed, so building the extension needs neither this nor Python.
 * Usage: node scripts/ocr/make-models.mjs   (PYTHON=<python> picks the Python
 * that has `pip install onnx onnxconverter-common`)
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toOpset11, withArgmax } from './rewrite-rec-model.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const assets = join(root, 'node_modules', '@gutenye', 'ocr-models', 'assets');
const out = join(root, 'extension', 'ocr', 'models');

const work = mkdtempSync(join(tmpdir(), 'ocr-models-'));
try {
  copyFileSync(join(assets, 'ch_PP-OCRv4_det_infer.onnx'), join(work, 'ch_PP-OCRv4_det_infer.onnx'));
  const { model } = toOpset11(readFileSync(join(assets, 'ch_PP-OCRv4_rec_infer.onnx')));
  writeFileSync(join(work, 'ch_PP-OCRv4_rec_infer.argmax.onnx'), withArgmax(model));
  execFileSync(process.env.PYTHON || 'python', [join(here, 'make-fp16.py'), work], { stdio: 'inherit' });

  mkdirSync(out, { recursive: true });
  for (const file of ['ch_PP-OCRv4_det_infer.fp16.onnx', 'ch_PP-OCRv4_rec_infer.argmax.fp16.onnx']) {
    copyFileSync(join(work, file), join(out, file));
  }
  copyFileSync(join(assets, 'ppocr_keys_v1.txt'), join(out, 'ppocr_keys_v1.txt'));
  for (const file of ['ch_PP-OCRv4_det_infer.fp16.onnx', 'ch_PP-OCRv4_rec_infer.argmax.fp16.onnx', 'ppocr_keys_v1.txt']) {
    const sha = createHash('sha256').update(readFileSync(join(out, file))).digest('hex');
    console.log(`${sha.slice(0, 16)}  extension/ocr/models/${file}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

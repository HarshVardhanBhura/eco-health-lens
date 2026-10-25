// Source patch for @gutenye/ocr-common 1.4.9 and @gutenye/ocr-browser 1.4.9,
// applied while build-ocr.mjs bundles the on-device OCR engine, so
// node_modules stays untouched. Every anchor must match exactly once, or the
// build stops: a new library version needs this patch checked against it.
//
// It sets the engine up as it was measured (40 of 42 known values on 10 label photos):
//   - Recognition reads text lines 8 to a model call, sorted by width and padded
//     to the widest of the batch by repeating each line's right edge. (Batches
//     over 8 rows hit ONNX Runtime's fp16 GlobalAveragePool bug unless
//     make-fp16.py keeps those pools in float32, which it does; 8 is also the
//     fastest on slow GPUs, where padding costs more than calls.)
//   - The recognition model ends in an argmax (rewrite-rec-model.mjs), so
//     Recognition decodes each time step's best character and score.
//   - Text lines are cut out at 48 px high in OpenCV, in one call instead of
//     two canvases per line.
// plus speed-ups that leave the result byte for byte unchanged:
//   - imageToInput fills one Float32Array through per-channel lookup tables;
//     ModelBase sends it without another copy, and detection reuses one buffer.
//   - The detection map is one gray channel instead of an RGBA image.
//   - splitIntoLineImages reads the photo into OpenCV once per photo, not once
//     per text box, and frees the OpenCV objects it used to leak.
//   - Recognition writes each line's pixels straight into a reused batch input.
//   - ImageRaw builds its canvas only when something draws from it, and keeps a
//     fresh pixel array instead of copying it.
// Model time per model goes to globalThis.__ocrModelMs.
import { ARGMAX_OUTPUTS } from './rewrite-rec-model.mjs';

const BATCHED_RUN = `async run(lineImages, { onnxOptions = {} } = {}) {
        const batchSize = 8;
        const images = await Promise.all(lineImages.map(async (lineImage) => {
            // splitIntoLineImages cut the line at 48 px high already.
            if (lineImage.image.height === 48) return lineImage.image;
            return lineImage.image.resize({ height: 48 });
        }));
        // imageToInput's values, written straight into the batch input below.
        const [tableR, tableG, tableB] = this.inputTables({});
        // Narrow lines with narrow lines, so a batch pads little.
        const order = images.map((_, i) => i).sort((a, b) => images[a].width - images[b].width);
        const texts = new Array(images.length);
        for (let start = 0; start < order.length; start += batchSize) {
            const members = order.slice(start, start + batchSize);
            const height = 48;
            const width = Math.max(...members.map((i) => images[i].width));
            const rows = members.length;
            const plane = height * width;
            const data = this.scratchFloats(rows * 3 * plane);
            members.forEach((index, j) => {
                // The B, G and R planes, each row padded by repeating its last pixel.
                const pixels = images[index].data;
                const w = images[index].width;
                for (let y = 0; y < height; y++) {
                    const rowB = j * 3 * plane + y * width;
                    const rowG = rowB + plane;
                    const rowR = rowG + plane;
                    for (let x = 0, i = y * w * 4; x < w; x++, i += 4) {
                        data[rowB + x] = tableB[pixels[i + 2]];
                        data[rowG + x] = tableG[pixels[i + 1]];
                        data[rowR + x] = tableR[pixels[i]];
                    }
                    if (width > w) {
                        data.fill(data[rowB + w - 1], rowB + w, rowB + width);
                        data.fill(data[rowG + w - 1], rowG + w, rowG + width);
                        data.fill(data[rowR + w - 1], rowR + w, rowR + width);
                    }
                }
            });
            const output = await this.runModel({ modelData: { data, width, height, batch: rows }, onnxOptions });
            // Both decoders fill their result from the last batch row to the first.
            const decoded = output.dims ? this.decodeText(output) : this.decodeArgmax(output);
            members.forEach((index, j) => {
                texts[index] = decoded[rows - 1 - j];
            });
        }
        // The library's own order: the last line first (calculateBox maps it back).
        return calculateBox({ lines: texts.slice().reverse(), lineImages });
    }
    async __unbatchedRun(lineImages, { onnxOptions = {} } = {}) {`;

// Each batch row's best characters and scores, as decodeText gives them from
// the full scores (the characters come as int64, so as BigInts).
const DECODE_ARGMAX = `    decodeArgmax(outputs) {
        const chars = outputs['${ARGMAX_OUTPUTS.chars}'];
        const scores = outputs['${ARGMAX_OUTPUTS.scores}'];
        const [rows, steps] = chars.dims;
        const line = [];
        for (let r = 0; r < rows; r++) {
            const predsIdx = Array.from(chars.data.subarray(r * steps, (r + 1) * steps), Number);
            const predsProb = Array.from(scores.data.subarray(r * steps, (r + 1) * steps));
            line[rows - 1 - r] = decode(this.#dictionary, predsIdx, predsProb, true);
        }
        return line;
    }
    decodeText(output) {`;

/** @type {Array<{ file: RegExp, edits: Array<[string, string]> }>} */
const PATCHES = [
  {
    file: /ocr-common[\\/]build[\\/]models[\\/]ModelBase\.js$/,
    edits: [
      [
        'const input = Float32Array.from(modelData.data);\n        return new Tensor(\'float32\', input, [1, 3, modelData.height, modelData.width]);',
        'const input = modelData.data instanceof Float32Array ? modelData.data : Float32Array.from(modelData.data);\n        return new Tensor(\'float32\', input, [modelData.batch || 1, 3, modelData.height, modelData.width]);',
      ],
      ['const outputs = await this.#model.run({', 'const started = performance.now();\n        const outputs = await this.#model.run({'],
      [
        'const output = outputs[this.#model.outputNames[0]];',
        `const output = this.#model.outputNames.length > 1 ? outputs : outputs[this.#model.outputNames[0]];
        const ms = (globalThis.__ocrModelMs ||= {});
        ms[this.constructor.name] = (ms[this.constructor.name] || 0) + performance.now() - started;`,
      ],
      [
        `        const R = [];
        const G = [];
        const B = [];
        for (let i = 0; i < image.data.length; i += 4) {
            R.push((image.data[i] / 255 - mean[0]) / std[0]);
            G.push((image.data[i + 1] / 255 - mean[1]) / std[1]);
            B.push((image.data[i + 2] / 255 - mean[2]) / std[2]);
        }
        const newData = [...B, ...G, ...R];
        return {
            data: newData,`,
        `        // The B, G and R planes the original built with push and spread.
        const pixels = image.data;
        const plane = pixels.length / 4;
        const newData = reuse ? this.scratchFloats(plane * 3) : new Float32Array(plane * 3);
        const [r, g, b] = this.inputTables({ mean, std });
        for (let p = 0, i = 0; p < plane; p++, i += 4) {
            newData[p] = b[pixels[i + 2]];
            newData[plane + p] = g[pixels[i + 1]];
            newData[2 * plane + p] = r[pixels[i]];
        }
        return {
            data: newData,`,
      ],
      [
        '    imageToInput(image, { mean = [0, 0, 0], std = [1, 1, 1] }) {',
        `    // Per channel, (v / 255 - mean) / std for each byte v, as the float32
    // the original stored: a lookup instead of a division per value.
    inputTables({ mean = [0, 0, 0], std = [1, 1, 1] } = {}) {
        return [0, 1, 2].map((c) => Float32Array.from({ length: 256 }, (_, v) => (v / 255 - mean[c]) / std[c]));
    }
    // One Float32Array kept per model and lent out as a view, so each photo or
    // batch doesn't allocate (and later collect) tens of MB of model input.
    // The caller writes every value and is done with it once the model has run.
    scratchFloats(length) {
        if (!this.__scratch || this.__scratch.length < length) this.__scratch = new Float32Array(length);
        return this.__scratch.subarray(0, length);
    }
    imageToInput(image, { mean = [0, 0, 0], std = [1, 1, 1], reuse = false }) {`,
      ],
    ],
  },
  {
    file: /ocr-common[\\/]build[\\/]models[\\/]Detection\.js$/,
    edits: [
      [
        `    const data = new Uint8Array(width * height * 4);
    for (const [outIndex, outValue] of output.data.entries()) {
        const n = outIndex * 4;
        const value = outValue > threshold ? 255 : 0;
        data[n] = value; // R
        data[n + 1] = value; // G
        data[n + 2] = value; // B
        data[n + 3] = 255; // A
    }
    return new ImageRaw({ data, width, height });`,
        `    // One gray channel: what splitIntoLineImages's RGBA-to-gray conversion
    // made of the four (255 stays 255, 0 stays 0), without three full-size copies.
    // The map's buffer is reused from photo to photo (OpenCV copies it in).
    const values = output.data;
    if (!(outputToImage.scratch?.length >= width * height)) outputToImage.scratch = new Uint8Array(width * height);
    const gray = outputToImage.scratch.subarray(0, width * height);
    for (let i = 0; i < gray.length; i++) gray[i] = values[i] > threshold ? 255 : 0;
    return { width, height, gray };`,
      ],
      ['const modelData = this.imageToInput(inputImage, {', 'const modelData = this.imageToInput(inputImage, { reuse: true,'],
    ],
  },
  {
    file: /ocr-common[\\/]build[\\/]backend[\\/]splitIntoLineImages\.js$/,
    edits: [
      [
        '    const src = cvImread(image);\n    cv.cvtColor(src, src, cv.COLOR_RGBA2GRAY, 0);',
        '    const src = image.gray ? cv.matFromArray(h, w, cv.CV_8UC1, image.gray) : cvImread(image);\n    if (!image.gray) cv.cvtColor(src, src, cv.COLOR_RGBA2GRAY, 0);',
      ],
      // The photo goes into OpenCV once, not once per text box.
      ['const contours = new cv.MatVector();', 'const srcMat = cvImread(srcData);\n    const contours = new cv.MatVector();'],
      [
        '    return cvImshow(dst_rot || dst);',
        `    const out = dst_rot || dst;
    // The line at 48 px high, as recognition reads it, in one OpenCV call
    // instead of two new canvases per line.
    const resized = new cv.Mat();
    cv.resize(out, resized, new cv.Size(Math.round((out.cols / out.rows) * 48), 48), 0, 0, cv.INTER_LINEAR);
    out.delete();
    return cvImshow(resized);`,
      ],
      ['const { points, sside } = getMiniBoxes(cnt);', 'const { points, sside } = getMiniBoxes(cnt);\n        cnt.delete();'],
      ['const resultObj = getMiniBoxes(boxMap);', 'const resultObj = getMiniBoxes(boxMap);\n        boxMap.delete();'],
      ['const c = getRotateCropImage(srcData, box);', 'const c = getRotateCropImage(srcMat, box);'],
      ['    src.delete();\n    contours.delete();', '    src.delete();\n    srcMat.delete();\n    contours.delete();'],
      ['function getRotateCropImage(imageRaw, points) {', 'function getRotateCropImage(src, points) {'],
      ['    const src = cvImread(imageRaw);\n    const dst = new cv.Mat();', '    const dst = new cv.Mat();'],
      [
        'cv.warpPerspective(src, dst, M, dsize, cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());',
        'cv.warpPerspective(src, dst, M, dsize, cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());\n    M.delete();',
      ],
      [
        'cv.warpAffine(dst, dst_rot, M, dsize_rot, cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());',
        'cv.warpAffine(dst, dst_rot, M, dsize_rot, cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());\n        M.delete();',
      ],
      ['    src.delete();\n    srcTri.delete();', '    srcTri.delete();'],
      // The crop is copied out of OpenCV's memory, then freed.
      [
        'return new ImageRaw({ data: mat.data, width: mat.cols, height: mat.rows });',
        'const image = new ImageRaw({ data: new Uint8ClampedArray(mat.data), width: mat.cols, height: mat.rows });\n    mat.delete();\n    return image;',
      ],
    ],
  },
  {
    file: /ocr-common[\\/]build[\\/]models[\\/]Recognition\.js$/,
    edits: [
      ['async run(lineImages, { onnxOptions = {} } = {}) {', BATCHED_RUN],
      ['    decodeText(output) {', DECODE_ARGMAX],
    ],
  },
  {
    // Build the canvas when something first draws from it, and keep a fresh
    // Uint8ClampedArray (getImageData's, or a crop's own copy) instead of
    // copying it again, since nothing writes into an image's pixels.
    file: /ocr-browser[\\/]build[\\/]ImageRaw\.js$/,
    edits: [
      [
        'const newData = Uint8ClampedArray.from(data);',
        'const newData = data instanceof Uint8ClampedArray ? data : Uint8ClampedArray.from(data);',
      ],
      ['    #canvas;\n', '    #canvasStore = null;\n    get #canvas() {\n        if (!this.#canvasStore) {\n            this.#canvasStore = document.createElement(\'canvas\');\n            canvasPutImageData(this.#canvasStore, this.#imageData);\n        }\n        return this.#canvasStore;\n    }\n    set #canvas(canvas) {\n        this.#canvasStore = canvas;\n    }\n'],
      [
        `        const canvas = document.createElement('canvas');
        const imageData = new ImageData(newData, width, height);
        canvasPutImageData(canvas, imageData);
        this.#canvas = canvas;
        this.#imageData = imageData;`,
        `        this.#imageData = new ImageData(newData, width, height);`,
      ],
      [
        `        const newImageData = canvasGetImageData(newCanvas);
        return this.#apply(newImageData);`,
        `        const newImageData = canvasGetImageData(newCanvas);
        // newCanvas already holds the resized pixels: keep it instead of copying them back.
        this.#canvasStore = newCanvas;
        this.#imageData = newImageData;
        this.data = newImageData.data;
        this.width = newImageData.width;
        this.height = newImageData.height;
        return this;`,
      ],
    ],
  },
];

/**
 * @param {string} path
 * @param {string} source
 */
export function patchSource(path, source) {
  const patch = PATCHES.find((p) => p.file.test(path));
  if (!patch) return source;
  for (const [find, replace] of patch.edits) {
    const i = source.indexOf(find);
    if (i < 0 || source.indexOf(find, i + 1) >= 0) {
      throw new Error(`ocr patch: anchor not found exactly once in ${path}: ${find.slice(0, 70)}`);
    }
    source = source.slice(0, i) + replace + source.slice(i + find.length);
  }
  return source;
}

/** esbuild plugin applying the patch while bundling. */
export const ocrCommonPatchPlugin = {
  name: 'ocr-common-patch',
  /** @param {import('esbuild').PluginBuild} build */
  setup(build) {
    build.onLoad({ filter: /@gutenye[\\/]ocr-(common|browser)[\\/]build[\\/].*\.js$/ }, async (args) => {
      if (!PATCHES.some((p) => p.file.test(args.path))) return undefined;
      const { readFile } = await import('fs/promises');
      return { contents: patchSource(args.path, await readFile(args.path, 'utf8')), loader: 'js' };
    });
  },
};

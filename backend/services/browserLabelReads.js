/**
 * Pack-label reads made on the user's device by the extension (PaddleOCR on
 * WebGPU, extension/ocr/): each photo's text lines with their boxes, sent as
 * payload.browserLabelReads instead of having the server OCR the uploads.
 *
 * Trust: they are client input, so they only ever shape the requesting user's
 * own result. They never become shared label reads (sharedLabels.js derives
 * those only from images the server fetches from Amazon itself), and results
 * are cached by the whole request (cache.js), so one client's text can't
 * change what another user is served. The nutrition parsed from them gets the
 * same checks as the server's own reads, and the engine is recorded.
 */
export const BROWSER_OCR_ENGINE = 'paddle-browser';

const MAX_PHOTOS = 8;
const MAX_LINES_PER_PHOTO = 600;
const MAX_LINE_CHARS = 300;
const MAX_COORDINATE = 20_000;
const AMAZON_IMAGE_ID = /^[A-Za-z0-9+_-]{6,40}$/;
const LABEL_ROLES = new Set(['nutrition_table', 'back_of_pack']);

/** @param {unknown} point */
const isPoint = (point) =>
  Array.isArray(point) && point.length === 2 && point.every((v) => Number.isFinite(v) && Math.abs(v) <= MAX_COORDINATE);

/** @param {unknown} value */
const shortText = (value) => (typeof value === 'string' ? value.slice(0, 80) : '');

/**
 * @typedef {{
 *   engine: { name: string, model: string, runtime: string, gpu: { vendor: string, architecture: string } },
 *   photos: Array<{
 *     imageId: string,
 *     imageRole: 'nutrition_table' | 'back_of_pack' | null,
 *     labelImage: boolean,
 *     preferInvert: boolean,
 *     triageScore: number,
 *     lines: Array<{ text: string, box: number[][] }>,
 *   }>,
 * }} BrowserLabelReads
 */

/**
 * The reads in a request, checked and trimmed to what the parser uses; null
 * when there are none or they aren't the extension's (the server then reads
 * the uploaded photos itself).
 * @param {unknown} raw payload.browserLabelReads
 * @returns {BrowserLabelReads | null}
 */
export function parseBrowserLabelReads(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.photos)) return null;
  const engine = raw.engine && typeof raw.engine === 'object' ? raw.engine : {};
  if (engine.name !== BROWSER_OCR_ENGINE) return null;
  const seen = new Set();
  /** @type {BrowserLabelReads['photos']} */
  const photos = [];
  for (const photo of raw.photos.slice(0, MAX_PHOTOS)) {
    if (!photo || typeof photo.imageId !== 'string' || !AMAZON_IMAGE_ID.test(photo.imageId)) continue;
    if (seen.has(photo.imageId) || !Array.isArray(photo.lines)) continue;
    seen.add(photo.imageId);
    const lines = [];
    for (const line of photo.lines.slice(0, MAX_LINES_PER_PHOTO)) {
      if (typeof line?.text !== 'string' || !Array.isArray(line.box) || line.box.length !== 4 || !line.box.every(isPoint)) continue;
      lines.push({ text: line.text.slice(0, MAX_LINE_CHARS), box: line.box.map(([x, y]) => [x, y]) });
    }
    photos.push({
      imageId: photo.imageId,
      imageRole: LABEL_ROLES.has(photo.imageRole) ? photo.imageRole : null,
      labelImage: photo.labelImage === true,
      preferInvert: photo.preferInvert === true,
      triageScore: Number.isFinite(photo.triageScore) ? photo.triageScore : 0,
      lines,
    });
  }
  if (!photos.length) return null;
  return {
    engine: {
      name: BROWSER_OCR_ENGINE,
      model: shortText(engine.model),
      runtime: shortText(engine.runtime),
      gpu: { vendor: shortText(engine.gpu?.vendor), architecture: shortText(engine.gpu?.architecture) },
    },
    photos,
  };
}

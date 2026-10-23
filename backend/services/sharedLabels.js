/**
 * Shared pack-label reads: label data established by any user's product-page
 * visit, reused for every user's listing scores.
 *
 * Trust: entries are only ever derived by the server from the product's own
 * gallery images, which it fetches from Amazon's CDN by image ID — never from
 * images or text a client uploaded (the product page uploads preprocessed
 * crops the server cannot check against Amazon's originals). Entries are keyed
 * by the ordered gallery image IDs, and Amazon image IDs are content-addressed,
 * so an entry is a pure function of public images: a client can only cause
 * reads under the key it names, never change what another gallery's key holds.
 */
import { createHash } from 'crypto';
import { getCached, setCached } from './cache.js';
import { decodeTrustedBarcodes, offHasUsableNutrition } from './barcodeScan.js';
import { extractFromProductImages, fetchImageBuffer } from './imageOcr.js';
import { ocrLimiter } from './ocrLimiter.js';
import { OCR_TIME_SCALE } from './ocrTiming.js';
import { fetchFirstByBarcodes } from './openFoodFacts.js';
import { paddleOcrWanted } from './paddleOcr.js';
import { hasCoreNutritionForScore, sanitizeNutritionPer100g } from '../scoring/nutritionParse.js';

const MAX_GALLERY_IMAGES = 10;
const AMAZON_IMAGE_ID = /^[A-Za-z0-9+_-]{6,40}$/;
const READ_TTL_SECONDS = 30 * 24 * 60 * 60;
/** "No label found" is re-checked sooner — the gallery may gain a label photo. */
const EMPTY_TTL_SECONDS = 3 * 24 * 60 * 60;
const READ_BUDGET_MS = Math.min(240_000, 60_000 * OCR_TIME_SCALE);
const MAX_QUEUED_READS = 50;
const BUSY_RETRY_MS = 5_000;

/**
 * @typedef {{
 *   source: 'open_food_facts' | 'label_ocr' | 'none',
 *   offCode?: string,
 *   nutrition?: Record<string, number | string>,
 *   engine?: 'paddle' | 'tesseract' | 'mixed',
 *   ingredientsText?: string,
 *   imageId?: string | null,
 *   imageCount?: number,
 *   readAt: number,
 * }} SharedLabel
 */

/**
 * The product's gallery as Amazon lists it (validated image IDs, in order).
 * @param {{ galleryImageIds?: unknown }} payload
 */
export function galleryImageIds(payload) {
  const ids = Array.isArray(payload?.galleryImageIds) ? payload.galleryImageIds : [];
  return ids.filter((id) => typeof id === 'string' && AMAZON_IMAGE_ID.test(id)).slice(0, MAX_GALLERY_IMAGES);
}

/**
 * Bump when label reading changes, so reads made by the old parser are redone
 * (v2: per-100g values printed like "12.0" were taken for % RDA; v3: fibre rows
 * were dropped, and ghee / sugar / honey tables were squeezed into snack ranges;
 * v4: PaddleOCR reads tables Tesseract could not; v5: a PaddleOCR read outranks
 * the pack barcode's Open Food Facts record, so it is made even when there is one;
 * v6: a gram unit read as a 9 on every row, and "Sodum", are repaired).
 */
const LABEL_READ_VERSION = 'v6';

/**
 * @param {string[]} ids
 * @returns {string | null}
 */
export function sharedLabelKey(ids) {
  // A gallery of one could be a placeholder image shared by many listings.
  if (ids.length < 2) return null;
  return `label:${LABEL_READ_VERSION}:${createHash('sha256').update(ids.join(',')).digest('hex')}`;
}

/**
 * @param {{ galleryImageIds?: unknown }} payload
 * @returns {SharedLabel | null} a read with data, or null
 */
export function getSharedLabel(payload) {
  const key = sharedLabelKey(galleryImageIds(payload));
  const entry = key ? getCached(key) : null;
  return entry && entry.source !== 'none' ? entry : null;
}

/**
 * Read a gallery's pack label from Amazon's own images: a pack barcode that
 * Open Food Facts knows gives the whole table; otherwise OCR reads the
 * nutrition table, starting with the photos that carry a barcode (the back of
 * the pack).
 * @param {string[]} ids gallery image IDs, in gallery order
 * @param {{
 *   fetchImage?: typeof fetchImageBuffer,
 *   decodeBarcodes?: typeof decodeTrustedBarcodes,
 *   lookupBarcode?: typeof fetchFirstByBarcodes,
 *   readLabel?: typeof extractFromProductImages,
 *   labelOutranksOff?: boolean,
 * }} [deps]
 * @returns {Promise<SharedLabel>}
 */
export async function readGalleryLabel(ids, deps = {}) {
  const fetchImage = deps.fetchImage || fetchImageBuffer;
  const decodeBarcodes = deps.decodeBarcodes || decodeTrustedBarcodes;
  const lookupBarcode = deps.lookupBarcode || fetchFirstByBarcodes;
  const readLabel = deps.readLabel || extractFromProductImages;
  const readAt = Date.now();

  const fetched = await Promise.all(
    ids.map(async (id) => {
      const url = `https://m.media-amazon.com/images/I/${id}._UX1500_.jpg`;
      const image = await fetchImage(url);
      return image?.buffer ? { id, url, ...image, hasBarcode: false } : null;
    })
  );
  const images = fetched.filter(Boolean);
  if (!images.length) return { source: 'none', readAt };

  // Where PaddleOCR reads labels, the label is read even when a barcode's
  // record has the table: the read outranks the record (merge.js), which only
  // fills the gaps.
  const labelOutranksOff = deps.labelOutranksOff ?? paddleOcrWanted();
  /** @type {{ offCode: string, imageId: string } | null} */
  let packOff = null;
  for (const image of images) {
    const codes = await decodeBarcodes(image.buffer);
    image.hasBarcode = codes.length > 0;
    for (const code of codes) {
      if (packOff) break;
      const hit = await lookupBarcode([code]);
      if (hit && offHasUsableNutrition(hit.product)) {
        if (!labelOutranksOff) {
          return { source: 'open_food_facts', offCode: hit.barcode, imageId: image.id, readAt };
        }
        packOff = { offCode: hit.barcode, imageId: image.id };
      }
    }
  }

  const read = await readLabel([], {
    imageBuffers: images.map((image) => ({
      base64: image.buffer.toString('base64'),
      mimeType: image.contentType || 'image/jpeg',
      url: image.url,
      alt: '',
      imageRole: image.hasBarcode ? 'back_of_pack' : undefined,
    })),
    ocrBudgetMs: READ_BUDGET_MS,
  });
  const nutrition = sanitizeNutritionPer100g(read?.nutrition);
  if (read?.nutritionConfident && hasCoreNutritionForScore(nutrition)) {
    return {
      source: 'label_ocr',
      nutrition,
      engine: read.nutritionEngine || 'tesseract',
      ...(packOff ? { offCode: packOff.offCode } : {}),
      ingredientsText: String(read.ingredientsText || '').slice(0, 2000),
      imageId: read.bestNutritionImageId ?? null,
      imageCount: read.ocrImageCount ?? images.length,
      readAt,
    };
  }
  if (packOff) return { source: 'open_food_facts', ...packOff, readAt };
  return { source: 'none', readAt };
}

/** @type {Array<{ key: string, ids: string[] }>} */
const queue = [];
/** @type {Set<string>} */
const queuedKeys = new Set();
let draining = false;

/**
 * Queue a background read of this product's gallery, if it has none yet.
 * Reads only take an idle OCR slot, so users' own label reads always go first.
 * @param {{ galleryImageIds?: unknown }} payload
 */
export function scheduleSharedLabelRead(payload) {
  const ids = galleryImageIds(payload);
  const key = sharedLabelKey(ids);
  if (!key || queuedKeys.has(key) || getCached(key) || queue.length >= MAX_QUEUED_READS) return;
  queuedKeys.add(key);
  queue.push({ key, ids });
  drainQueue();
}

async function drainQueue() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      const item = queue[0];
      try {
        // maxQueue 0: run only if a slot is free right now, else retry later.
        const entry = await ocrLimiter.run(() => readGalleryLabel(item.ids), { maxQueue: 0 });
        setCached(item.key, entry, entry.source === 'none' ? EMPTY_TTL_SECONDS : READ_TTL_SECONDS);
        console.info(`[EcoHealth] shared label read (${item.ids.length} images): ${entry.source}`);
      } catch (e) {
        if (e?.code === 'OCR_BUSY') {
          await new Promise((r) => setTimeout(r, BUSY_RETRY_MS).unref?.());
          continue;
        }
        console.warn('[EcoHealth] shared label read failed:', e?.message || e);
      }
      queue.shift();
      queuedKeys.delete(item.key);
    }
  } finally {
    draining = false;
  }
}

/** For tests and diagnostics. */
export function sharedLabelQueueStats() {
  return { queued: queue.length, draining };
}

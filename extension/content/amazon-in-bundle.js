/**
 * Amazon IN content script (single file — no ES modules).
 * EcoHealth Lens bundle v1.0.9
 */
console.info('[EcoHealth] script injected on', location.href);

function isProductPage() {
  return /\/(?:dp\/|gp\/product\/)/i.test(location.pathname);
}

// --- extractors/amazon-in.js ---
// Extractors read the live page by default; listing mode passes a product page
// fetched in the background (a DOMParser document) as `doc`.
const ASIN_REGEX = /(?:\/dp\/|\/gp\/product\/)([A-Z0-9]{10})/i;

function queryFirst(selectors, doc = document) {
  for (const sel of selectors) {
    const el = doc.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function normalizeText(text) {
  return (text || '').replace(/\s+/g, ' ').trim();
}

function extractAsin(doc = document, href = window.location.href) {
  const match = new URL(href, location.origin).pathname.match(ASIN_REGEX);
  if (match) return match[1].toUpperCase();
  const meta = doc.querySelector('input[name="ASIN"], #ASIN');
  if (meta && 'value' in meta) return String(meta.value).toUpperCase();
  return '';
}

function findTitleElement(selectors, doc = document) {
  return queryFirst(
    selectors.title || [
      '#productTitle',
      '#title',
      '#productTitle_feature_div h1',
      '#titleSection h1',
      '#centerCol h1',
      'h1.a-size-large',
    ],
    doc
  );
}

function extractTitle(selectors, doc = document) {
  const el = findTitleElement(selectors, doc);
  return el ? normalizeText(el.textContent) : '';
}

function extractCategory(selectors, doc = document) {
  const root = queryFirst(selectors.breadcrumbs || ['#wayfinding-breadcrumbs_feature_div'], doc);
  if (!root) return '';
  // Prefer the linked crumb trail Amazon shows (Grocery > Snacks > …) — that's
  // the strongest food vs non-food signal on the page.
  const links = [...root.querySelectorAll('a')]
    .map((a) => normalizeText(a.textContent))
    .filter((t) => t && t.length < 80 && !/^back to/i.test(t));
  if (links.length) return links.join(' > ');
  return normalizeText(root.textContent);
}

function findLabeledValue(haystack, labels) {
  const lower = haystack.toLowerCase();
  for (const label of labels) {
    const idx = lower.indexOf(label.toLowerCase());
    if (idx === -1) continue;
    const slice = haystack.slice(idx + label.length);
    const cleaned = slice.replace(/^[\s:：\-–]+/, '').split('\n')[0].trim();
    if (cleaned.length > 2 && cleaned.length < 200) return cleaned;
  }
  return '';
}

function isValidEan13(code) {
  if (!/^\d{13}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(code[i]) * (i % 2 === 0 ? 1 : 3);
  }
  return (10 - (sum % 10)) % 10 === Number(code[12]);
}

function extractBarcode(selectors, doc = document) {
  const containers = [
    ...(selectors.detailBullets || []),
    ...(selectors.techSpec || []),
    ...(selectors.productDetails || []),
  ];
  let blob = '';
  for (const sel of containers) {
    doc.querySelectorAll(sel).forEach((el) => {
      blob += '\n' + (el.textContent || '');
    });
  }
  /** @type {string[]} */
  const candidates = [];
  const labels = selectors.barcodeLabels || ['ean', 'upc', 'barcode', 'gtin'];
  for (const label of labels) {
    const re = new RegExp(`${label}[^\\d]*(\\d{8,14})`, 'i');
    const m = blob.match(re);
    if (m) candidates.push(m[1]);
  }
  for (const raw of blob.match(/\b890[\d\s]{10,11}\d\b/g) || []) {
    const digits = raw.replace(/\s/g, '');
    if (digits.length === 13) candidates.push(digits);
  }
  for (const m of blob.match(/890\d{10}/g) || []) {
    candidates.push(m);
  }

  const unique = [...new Set(candidates)];
  const validIndia = unique.filter((c) => c.length === 13 && c.startsWith('890') && isValidEan13(c));
  if (validIndia.length) return validIndia[0];

  const validEan = unique.filter((c) => c.length === 13 && isValidEan13(c));
  if (validEan.length) return validEan[0];

  // Amazon product details often list a 12-digit UPC (Urban Platter etc.).
  // Accept labeled UPCs even when checksum is imperfect — house codes still
  // beat random pack-OCR digit noise for OFF lookup order.
  const labeledUpc = unique.find((c) => c.length === 12 && /^[1-9]\d{11}$/.test(c));
  if (labeledUpc) return labeledUpc;

  // Avoid random 13-digit Amazon page noise (model numbers, etc.).
  return '';
}

function sanitizePageIngredients(text) {
  if (!text) return '';
  let t = text.replace(/\s+/g, ' ').trim();
  const stops = [
    /legal\s+disclaimer/i,
    /actual\s+product\s+packaging/i,
    /we recommend that you do not rely/i,
    /\bwarnings?\b/i,
    /\bdirections?\s+before\s+(using|consuming)/i,
    /nutrition\s*information/i,
    /customer\s*care/i,
  ];
  for (const re of stops) {
    const m = t.search(re);
    if (m > 15) t = t.slice(0, m).trim();
  }
  return t;
}

function extractIngredientsFromText(text) {
  const lower = text.toLowerCase();
  const markers = ['ingredients:', 'ingredients', 'contains:'];
  for (const m of markers) {
    const idx = lower.indexOf(m);
    if (idx === -1) continue;
    let rest = text.slice(idx + m.length).trim();
    const stop = rest.search(
      /\n\s*(allergen|nutrition|storage|directions|manufactured)|legal\s+disclaimer|warnings?\b|directions?\s+before/i
    );
    if (stop > 0) rest = rest.slice(0, stop);
    return sanitizePageIngredients(normalizeText(rest));
  }
  return '';
}

function extractIngredients(selectors, doc = document) {
  const parts = [];
  const info = queryFirst(selectors.importantInfo || ['#important-information'], doc);
  if (info) parts.push(info.textContent || '');

  doc
    .querySelectorAll(
      '#feature-bullets li, #productFactsDesktopExpander, #productDescription, #aplus_feature_div'
    )
    .forEach((el) => {
      const t = (el.textContent || '').toLowerCase();
      if (/ingredient|composition|contains|made from|hing|asafoetida/.test(t)) {
        parts.push(el.textContent || '');
      }
    });

  for (const sel of selectors.productDetails || []) {
    doc.querySelectorAll(sel).forEach((el) => {
      parts.push(el.textContent || '');
    });
  }

  const blob = parts.join('\n');
  return extractIngredientsFromText(blob) || findLabeledValue(blob, selectors.ingredientKeywords || ['ingredients']);
}

function parseNutritionTable(text) {
  const nutrition = { per: '100g' };
  const patterns = [
    [/energy[:\s]*(?:\([^)]*\))?[:\s]*([\d.]+)\s*kcal/i, 'energy_kcal'],
    [/protein[:\s]*(?:\([^)]*\))?[:\s]*([\d.]+)\s*g/i, 'protein_g'],
    [/carbohydrate[s]?[:\s]*(?:\([^)]*\))?[:\s]*([\d.]+)\s*g/i, 'carbs_g'],
    [/total\s+sugars?[:\s]*([\d.]+)\s*g/i, 'sugar_g'],
    [/total\s+fat[:\s]*([\d.]+)\s*g/i, 'fat_g'],
    [/saturat(?:ed|es)?\s*fat[:\s]*([\d.]+)\s*g/i, 'saturated_fat_g'],
    [/fibre|fiber[:\s]*([\d.]+)\s*g/i, 'fiber_g'],
    [/sodium[:\s]*([\d.]+)\s*mg/i, 'sodium_mg'],
    [/energy[:\s]+([\d.]+)\s*kcal/i, 'energy_kcal'],
  ];
  for (const [re, key] of patterns) {
    const m = text.match(re);
    if (m && nutrition[key] == null) nutrition[key] = parseFloat(m[1]);
  }
  if (text.match(/per\s+serving/i)) nutrition.per = 'serving';
  return nutrition;
}

function scoreGalleryImage(alt, url) {
  let s = 0;
  const a = (alt || '').toLowerCase();
  const u = (url || '').toLowerCase();
  if (/nutrition|ingredient|label|facts|back|barcode|composition|allergen|per\s*100/i.test(a)) s += 10;
  if (/nutrition(?:al)?\s*information|per\s*100\s*g|net\s*quantity|fssai|masala/i.test(a))
    s += 12;
  if (/instant\s+noodles|back\s*of|barcode/i.test(a)) s += 6;
  if (/mega\s*pack|front\s*(?:of\s*)?pack|hero\s*image|lifestyle/i.test(a)) s -= 12;
  if (/cranberr|fruit\s*(?:&|and)\s*nut|intense|70\s*%?\s*dark|bournville/i.test(a)) s += 8;
  const flavourHits = [
    /cranberr/,
    /fruit\s*(?:&|and)\s*nut/,
    /intense|70\s*%?\s*dark/,
  ].filter((re) => re.test(a)).length;
  if (flavourHits >= 2) s += 14;
  if (a.length > 25) s += 2;
  if (/\.jpg|\.png|\.webp/.test(u)) s += 1;
  return s;
}

/** EAN-13 check digit validation (mirrors backend nutritionParse). */
function isValidEan13Client(code) {
  if (!/^\d{13}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(code[i]) * (i % 2 === 0 ? 1 : 3);
  }
  return (10 - (sum % 10)) % 10 === Number(code[12]);
}

/**
 * Cheap canvas stats for gallery thumb triage (table vs barcode vs back-of-pack).
 * @param {Blob} blob
 */
async function getImageAnalysisStats(blob) {
  const bmp = await createImageBitmap(blob);
  const w = Math.min(bmp.width, 320);
  const h = Math.min(bmp.height, 320);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    bmp.close();
    return null;
  }
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const { data } = ctx.getImageData(0, 0, w, h);

  let dark = 0;
  let light = 0;
  let edgeSum = 0;
  let satSum = 0;
  const lum = new Float32Array(w * h);

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const gray = (r + g + b) / 3;
    lum[p] = gray;
    if (gray < 60) dark++;
    if (gray > 200) light++;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    satSum += max > 0 ? (max - min) / max : 0;
  }

  const y0 = Math.floor(h * 0.35);
  const y1 = Math.floor(h * 0.85);
  for (let y = y0; y < y1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = Math.abs(lum[i + 1] - lum[i - 1]);
      const gy = Math.abs(lum[i + w] - lum[i - w]);
      if (gx + gy > 80) edgeSum++;
    }
  }

  // Barcode slides place the code anywhere (Amazon IN EAN slides centre it),
  // so track the densest row band across the whole image, not just the bottom.
  let barTransitions = 0;
  let maxRowTransitions = 0;
  for (let y = Math.floor(h * 0.2); y < h; y += 2) {
    let transitions = 0;
    let prevDark = lum[y * w] < 100;
    for (let x = 1; x < w; x++) {
      const darkPx = lum[y * w + x] < 100;
      if (darkPx !== prevDark) transitions++;
      prevDark = darkPx;
    }
    if (y >= Math.floor(h * 0.6)) barTransitions += transitions;
    if (transitions > maxRowTransitions) maxRowTransitions = transitions;
  }

  const pixels = w * h;
  return {
    width: w,
    height: h,
    darkRatio: dark / pixels,
    lightRatio: light / pixels,
    edgeDensity: edgeSum / pixels,
    avgSaturation: satSum / pixels,
    barTransitions,
    maxRowTransitions,
  };
}

/**
 * @param {Blob} blob
 * @param {{ alt?: string, url?: string, galleryIndex?: number }} meta
 */
async function scoreGalleryThumb(blob, meta = {}) {
  const alt = meta.alt || '';
  const galleryIndex = meta.galleryIndex ?? -1;
  const altScore = scoreGalleryImage(alt, meta.url || '');
  const stats = await getImageAnalysisStats(blob).catch(() => null);

  let tableScore = altScore;
  let barcodeScore = 0;
  let backOfPackScore = 0;
  let heroPenalty = 0;
  let saturatedTableSlide = false;
  let textHeavyInfographic = false;

  if (stats) {
    const bw = stats.darkRatio + stats.lightRatio;
    tableScore += bw * 40 + stats.edgeDensity * 120;
    if (stats.avgSaturation < 0.35) tableScore += 15;
    // Dedicated nutrition/ingredients infographic slides (Bingo-style red star on yellow)
    // have high saturation but dense text edges — still nutrition tables.
    // Low-sat cream pattern bags also have high edges — do NOT treat those as tables.
    textHeavyInfographic =
      stats.edgeDensity > 0.07 &&
      bw > 0.3 &&
      stats.edgeDensity * bw > 0.025 &&
      stats.avgSaturation >= 0.35;
    if (textHeavyInfographic) tableScore += 35;
    // Branded table slides with light text on a saturated background (e.g.
    // white-on-red WickedGud / white-on-magenta NUTRITION slides). Low b/w
    // ratio + dense row transitions used to miss these and then the edge
    // penalty below knocked them out of the nutrition slot entirely.
    const rowTx = stats.maxRowTransitions || 0;
    // True brand nutrition panels have visible light text/callouts on a coloured
    // field. Near-black lifestyle food shots (Paper Boat juice splash) match the
    // old sat/edge band and stole OCR slots from the real table composite.
    saturatedTableSlide =
      !textHeavyInfographic &&
      stats.avgSaturation >= 0.5 &&
      stats.lightRatio >= 0.12 &&
      stats.edgeDensity >= 0.04 &&
      stats.edgeDensity <= 0.16 &&
      (bw < 0.35 || (rowTx >= 25 && rowTx <= 140));
    if (saturatedTableSlide) tableScore += 30;
    // Dense horizontal row flips (nutrition grids / callout panels) beat plain
    // white manufacturer address pages that otherwise win on lightRatio alone.
    if (rowTx >= 45 && rowTx <= 140 && stats.edgeDensity >= 0.04) {
      tableScore += 28;
    }
    // Dark lifestyle / product-splash shots — not pack labels.
    if (
      stats.avgSaturation >= 0.4 &&
      stats.lightRatio < 0.08 &&
      stats.edgeDensity < 0.07 &&
      !textHeavyInfographic
    ) {
      tableScore -= 35;
      heroPenalty += 20;
    }
    barcodeScore += Math.min(40, stats.barTransitions / 8);
    // A single row with dozens of dark/light flips is the bar pattern itself.
    if (rowTx >= 30) barcodeScore += 25;
    backOfPackScore += stats.edgeDensity * 80;
    if (stats.avgSaturation < 0.45) backOfPackScore += 10;
    // Busy lifestyle / decorated-bag fronts produce huge edge density from
    // scenery or line-art patterns and steal the nutrition slot from quieter
    // white-label BOP photos (Urban Platter wheat gluten, etc.).
    // Do NOT penalize high-saturation brand nutrition slides.
    if (
      stats.edgeDensity > 0.1 &&
      !textHeavyInfographic &&
      !saturatedTableSlide &&
      stats.avgSaturation < 0.5
    ) {
      tableScore -= 45;
      heroPenalty += 15;
    }
    // Cream/white pack backs with a centered label: high light, low sat, mid gallery.
    // Require real edge structure so plain manufacturer/FSSAI-address slides
    // (Paper Boat) do not outrank pack+nutrition composites.
    if (
      stats.lightRatio > 0.35 &&
      stats.avgSaturation < 0.3 &&
      stats.edgeDensity >= 0.04 &&
      galleryIndex >= 1 &&
      galleryIndex <= 4
    ) {
      tableScore += 28;
      backOfPackScore += 24;
    }
    // Near-blank white documents (manufacturer address, legal text) — demote.
    if (
      stats.lightRatio > 0.65 &&
      stats.edgeDensity < 0.035 &&
      stats.avgSaturation < 0.25
    ) {
      tableScore -= 45;
      backOfPackScore -= 15;
    }
  }

  if (galleryIndex === 0) heroPenalty += 25;
  // Early non-hero thumbs often carry pack+nutrition composites (Paper Boat,
  // soft-drink callout slides). Prefer ones that already look table-like.
  if (galleryIndex >= 1 && galleryIndex <= 2) {
    backOfPackScore += 22;
    if ((stats?.maxRowTransitions || 0) >= 40 || (stats?.edgeDensity || 0) >= 0.05) {
      tableScore += 22;
    } else {
      tableScore += 8;
    }
  }
  if (galleryIndex >= 3 && galleryIndex <= 8) tableScore += 22;
  const totalThumbs = meta.totalThumbs ?? 6;
  // Late thumbs are only a soft barcode hint — never enough alone to steal
  // OCR budget from a nutrition/back-of-pack candidate.
  if (galleryIndex >= totalThumbs - 2) barcodeScore += 12;

  if (/mega\s*pack|front\s*(?:of\s*)?pack|hero|lifestyle|perfect\s+snack/i.test(alt)) {
    heroPenalty += 20;
  }
  if (/nutrition|ingredient|label|facts|per\s*100|fssai/i.test(alt)) tableScore += 25;
  if (/barcode|back\s*of|ean|gtin/i.test(alt)) {
    barcodeScore += 20;
    backOfPackScore += 15;
  }

  /** @type {string[]} */
  const roles = [];
  if (heroPenalty >= 20 && tableScore < 30) roles.push('hero_lifestyle');
  if (tableScore >= 35) roles.push('nutrition_table_candidate');
  if (backOfPackScore >= 28 && tableScore < 55) roles.push('back_of_pack_candidate');
  const strongBarcodeSignal =
    barcodeScore >= 35 || /barcode|ean|gtin/i.test(alt) || (stats?.maxRowTransitions || 0) >= 40;
  if (strongBarcodeSignal && tableScore < 50) roles.push('barcode_candidate');
  if (!roles.length) roles.push('unknown');

  return {
    tableScore: Math.round(tableScore * 10) / 10,
    barcodeScore: Math.round(barcodeScore * 10) / 10,
    backOfPackScore: Math.round(backOfPackScore * 10) / 10,
    heroPenalty,
    roles,
    saturatedTableSlide,
    textHeavyInfographic,
    maxRowTransitions: stats?.maxRowTransitions || 0,
    lightRatio: stats?.lightRatio || 0,
    edgeDensity: stats?.edgeDensity || 0,
  };
}

/**
 * Fetch and score all gallery thumbs for client-side routing.
 * @param {Array<{ url: string, alt?: string, galleryIndex?: number }>} images
 */
async function triageGalleryImages(images) {
  const list = images || [];
  const totalThumbs = list.length;
  /** @type {Array<object>} */
  const scored = [];

  for (const img of list.slice(0, 18)) {
    const url = toFullResAmazonImageUrl(img.url);
    if (!url) continue;
    try {
      const res = await fetch(url, { credentials: 'same-origin', mode: 'cors' });
      if (!res.ok) continue;
      let blob = await res.blob();
      if (blob.size < 400 || blob.size > MAX_OCR_BYTES) continue;
      blob = await ensureJpegBlob(blob);
      const type = blob.type || '';
      // Prefer JPEG, but still score WebP — Chrome can decode it for triage.
      // Skipping here emptied triage entirely when Amazon served WebP bodies.
      if (/webp/i.test(type)) {
        console.info('[EcoHealth] triage using WebP (JPEG convert skipped)', amazonImageId(url));
      }
      const scores = await scoreGalleryThumb(blob, {
        alt: img.alt,
        url,
        galleryIndex: img.galleryIndex,
        totalThumbs,
      });
      scored.push({
        url,
        alt: img.alt || '',
        galleryIndex: img.galleryIndex,
        id: amazonImageId(url),
        ...scores,
      });
    } catch (e) {
      console.warn(
        '[EcoHealth] triage skip',
        amazonImageId(url) || url?.slice(-40),
        e?.message || e
      );
    }
  }

  scored.sort(
    (a, b) =>
      b.tableScore +
      b.barcodeScore +
      b.backOfPackScore -
      (a.tableScore + a.barcodeScore + a.backOfPackScore)
  );

  console.info(
    '[EcoHealth] triage:',
    scored.map((s) => ({
      id: s.id,
      idx: s.galleryIndex,
      table: s.tableScore,
      barcode: s.barcodeScore,
      back: s.backOfPackScore,
      roles: s.roles.join(','),
    }))
  );

  return scored;
}

/**
 * @param {string} url
 */
function amazonImageId(url) {
  if (!url) return null;
  const m = url.match(/\/images\/I\/([A-Za-z0-9+_-]+)/i);
  if (!m) return null;
  return m[1].replace(/\._.*$/, '');
}

/**
 * Upgrade thumb URLs (_SX30_, etc.) to full gallery resolution for OCR.
 * @param {string} url
 */
function toFullResAmazonImageUrl(url) {
  if (!url || !url.startsWith('http')) return url;
  const id = amazonImageId(url);
  if (!id) return url;

  // Prefer _UX1500_: Amazon often serves _SL1500_ as a tiny 500×500 for
  // pack/label slides while _UX1500_ is the true 1500×1500 (Bingo BOP/EAN).
  if (/_UX1[0-9]{3,4}/i.test(url) && !/_SX[1-9]\d?_|_SX\d+_SY/i.test(url)) {
    return url.replace(/\.webp(\?.*)?$/i, '.jpg$1');
  }
  if (/_SL1[0-9]{3,4}|_AC_SL1[0-9]{3}/i.test(url) && !/_SX[1-9]\d?_|_SX\d+_SY/i.test(url)) {
    const host = url.includes('media-amazon.com')
      ? url.match(/^https?:\/\/[^/]+/)?.[0] || 'https://m.media-amazon.com'
      : 'https://m.media-amazon.com';
    return `${host}/images/I/${id}._UX1500_.jpg`;
  }

  const host = url.includes('media-amazon.com')
    ? url.match(/^https?:\/\/[^/]+/)?.[0] || 'https://m.media-amazon.com'
    : 'https://m.media-amazon.com';

  return `${host}/images/I/${id}._UX1500_.jpg`;
}

/**
 * True when the URL already points at a large Amazon product image (not SX30 thumbs).
 * @param {string} url
 */
function isAmazonHiResUrl(url) {
  return /_UX1[0-9]{3,4}|_SL1[0-9]{3,4}|_AC_(?:UX|SL)1[0-9]{3}/i.test(url || '');
}

/**
 * Convert WebP (or other) blobs to JPEG — Amazon often serves WebP body for .jpg URLs.
 * @param {Blob} blob
 * @returns {Promise<Blob>}
 */
async function ensureJpegBlob(blob) {
  const type = (blob.type || '').toLowerCase();
  if (/^image\/(jpeg|jpg|png|gif)$/i.test(type)) return blob;
  try {
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return blob;
    }
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    return out || blob;
  } catch {
    return blob;
  }
}

/**
 * URL of the gallery thumb the user selected (not stale #landingImage).
 * @param {HTMLImageElement} [clickedImg]
 */
function getActiveGalleryImageUrl(clickedImg) {
  if (clickedImg?.tagName === 'IMG') {
    const direct = resolveAmazonImageUrl(clickedImg);
    if (direct) return direct;
  }

  // Prefer selected gallery URL from lightbox (#iv…) over stale landing hero.
  const thumbSelectors = [
    '#ivThumbs .ivThumb.selected img',
    '#ivThumbs .ivThumb.ivThumbSelected img',
    '#ivThumbs .ivSelected img',
    '#ivLargeImage img',
    '#ivImages .ivLargeImage img',
    '.ivLargeImage img',
    '#altImages li.selected img',
    '#altImages li.a-button-selected img',
    '#altImages li.imageSelected img',
    '#altImages .item.selected img',
    '.imageThumbnail.selected img',
    '#ivImageBlock img',
  ];
  for (const sel of thumbSelectors) {
    const img = document.querySelector(sel);
    if (!img) continue;
    const url = resolveAmazonImageUrl(img);
    if (url) return url;
  }

  const landing = document.querySelector('#landingImage, #imgBlkFront');
  return landing ? resolveAmazonImageUrl(landing) : '';
}

function resolveAmazonImageUrl(img) {
  let url = img.getAttribute('data-old-hires') || img.src || '';
  const dynamic = img.getAttribute('data-a-dynamic-image');
  if (dynamic) {
    try {
      const obj = JSON.parse(dynamic);
      const keys = Object.keys(obj).filter((k) => k.startsWith('http'));
      if (keys.length) {
        const jpgKeys = keys.filter((k) => /\.jpe?g(\?|$)/i.test(k));
        const pool = jpgKeys.length ? jpgKeys : keys.filter((k) => !/\.webp(\?|$)/i.test(k));
        const sorted = (pool.length ? pool : keys).sort((a, b) => b.length - a.length);
        url = sorted[0];
      }
    } catch {
      /* ignore */
    }
  }
  if (url && /\.webp(\?|$)/i.test(url)) {
    url = url.replace(/\.webp(\?.*)?$/i, '.jpg$1');
  }
  url = toFullResAmazonImageUrl(url);
  return url && url.startsWith('http') ? url : '';
}

function extractProductImages(doc = document) {
  /** @type {Map<string, { url: string, alt: string, priority?: number, score: number, galleryIndex?: number }>} */
  const byImageId = new Map();

  const addImage = (url, alt, extraPriority = 0, galleryIndex = undefined) => {
    if (!url || url.includes('sprite') || url.includes('gif') || url.includes('.svg')) return;
    const full = toFullResAmazonImageUrl(url);
    const id = amazonImageId(full) || full;
    // Customer review photos (R1…) pollute hiRes scrapes — not product gallery.
    if (/^R1/i.test(id)) return;
    const score = scoreGalleryImage(alt, full) + extraPriority;
    const prev = byImageId.get(id);
    if (!prev || score > prev.score || full.length > prev.url.length) {
      byImageId.set(id, {
        url: full,
        alt: alt || prev?.alt || '',
        priority: Math.max(prev?.priority || 0, extraPriority),
        score,
        galleryIndex:
          galleryIndex != null
            ? galleryIndex
            : prev?.galleryIndex,
      });
    }
  };

  // Amazon IN often hides nutrition/EAN slides behind "+N" until the lightbox
  // opens. colorImages / hiRes in page scripts still list the full gallery.
  let colorIdx = 0;
  try {
    const html = doc.documentElement?.innerHTML || '';
    const hiResRe = /"hiRes"\s*:\s*"(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/g;
    let m;
    while ((m = hiResRe.exec(html)) && colorIdx < 40) {
      addImage(m[1].replace(/\\u002F/g, '/'), '', 5, colorIdx);
      colorIdx += 1;
    }
    const largeRe = /"large"\s*:\s*"(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/g;
    while ((m = largeRe.exec(html)) && colorIdx < 40) {
      addImage(m[1].replace(/\\u002F/g, '/'), '', 3, colorIdx);
      colorIdx += 1;
    }
  } catch {
    /* DOM scrape below is the fallback */
  }

  let thumbIndex = 0;
  doc.querySelectorAll('#altImages li').forEach((li) => {
    const img = li.querySelector('img');
    if (!img) return;
    const url = resolveAmazonImageUrl(img);
    const alt = (img.alt || img.getAttribute('title') || '').trim();
    addImage(url, alt, 0, thumbIndex);
    thumbIndex += 1;
  });

  doc
    .querySelectorAll(
      '#imageBlock img, #imgBlkFront, #imgTagWrapperId img, #ivImagesTab img, .imageThumbnail img'
    )
    .forEach((img) => {
      if (img.closest('#altImages')) return;
      const url = resolveAmazonImageUrl(img);
      const alt = (img.alt || img.getAttribute('title') || '').trim();
      addImage(url, alt, 0);
    });

  // A+ / below-fold marketing blocks often carry the only nutrition infographic.
  doc
    .querySelectorAll('#aplus_feature_div img, #productDescription img')
    .forEach((img) => {
      const url = resolveAmazonImageUrl(img);
      const alt = (img.alt || img.getAttribute('title') || '').trim();
      if (/nutrition|ingredient|label|per\s*100|barcode|fssai/i.test(alt)) {
        addImage(url, alt, 8);
      }
    });

  const landing = doc.querySelector('#landingImage, #imgBlkFront');
  const landingUrl = landing ? resolveAmazonImageUrl(landing) : '';
  if (landingUrl) {
    const landingAlt = (landing?.alt || '').trim() || 'Main product image';
    let landingPriority = 200;
    if (/nutrition|ingredient|label|facts|back|barcode|per\s*100|nutritional/i.test(landingAlt)) {
      landingPriority = 500;
    }
    if (/_SL1[0-9]{3}|_UX1[0-9]{3}/i.test(landingUrl)) landingPriority += 100;
    addImage(landingUrl, landingAlt, landingPriority);
  }

  const sorted = [...byImageId.values()].sort((a, b) => {
    if (a.galleryIndex != null && b.galleryIndex != null) {
      return a.galleryIndex - b.galleryIndex;
    }
    return (b.priority || 0) + b.score - ((a.priority || 0) + a.score);
  });


  return sorted.slice(0, 28).map(({ url, alt, priority, galleryIndex }) => ({
    url,
    alt,
    priority,
    galleryIndex,
  }));
}

function extractNutritionPageText(selectors, doc = document) {
  const keywords = selectors.nutritionKeywords || ['nutrition'];
  let blob = '';

  const addIfNutrition = (text) => {
    const t = (text || '').toLowerCase();
    if (
      keywords.some((k) => t.includes(k.toLowerCase())) ||
      (/energy|kcal/i.test(t) && /protein|carbohydrate|sodium/i.test(t))
    ) {
      blob += '\n' + text;
    }
  };

  doc.querySelectorAll('table').forEach((table) => addIfNutrition(table.textContent || ''));
  doc
    .querySelectorAll(
      '#important-information, #productDetails_feature_div, #aplus_feature_div, #productDescription, #productFactsDesktopExpander'
    )
    .forEach((el) => addIfNutrition(el.textContent || ''));

  doc.querySelectorAll('h1, h2, h3, h4, h5, strong, b, span').forEach((el) => {
    if (!/nutrition|nutritional/i.test(el.textContent || '')) return;
    const block = el.closest('div, section, table, li') || el.parentElement;
    if (block) addIfNutrition(block.textContent || '');
  });

  return blob.trim().slice(0, 12000);
}

function extractNutrition(selectors, doc = document) {
  const blob = extractNutritionPageText(selectors, doc);
  const parsed = parseNutritionTable(blob);
  return Object.keys(parsed).filter((k) => k !== 'per' && parsed[k] != null).length > 0
    ? parsed
    : null;
}

function extractMaterials(selectors, doc = document) {
  const parts = [];
  const titleEl = findTitleElement(selectors, doc);
  if (titleEl) parts.push(titleEl.textContent || '');

  const containers = [
    ...(selectors.detailBullets || []),
    ...(selectors.techSpec || []),
    ...(selectors.productDetails || []),
  ];
  for (const sel of containers) {
    doc.querySelectorAll(sel).forEach((el) => {
      parts.push(el.textContent || '');
    });
  }

  doc
    .querySelectorAll(
      '#feature-bullets li, #productOverview_feature_div, #productFactsDesktopExpander, #productDescription, #aplus_feature_div'
    )
    .forEach((el) => {
      const t = (el.textContent || '').toLowerCase();
      if (
        /material|fabric|composition|cotton|polyester|leather|wood|metal|plastic|nylon|wool|linen|hemp|acrylic|spandex|silicone|steel|glass|rubber|battery|lithium|aluminium|aluminum|stainless/.test(
          t
        )
      ) {
        parts.push(el.textContent || '');
      }
    });

  const blob = parts.join('\n');
  const labeled = findLabeledValue(blob, [
    'material',
    'materials',
    'material composition',
    'fabric type',
    'fabric',
    'composition',
    'outer material',
    'shell material',
    'sole material',
    'fill material',
  ]);

  return normalizeText(labeled || blob).slice(0, 4000);
}

function extractPackWeight(selectors, doc = document) {
  const title = extractTitle(selectors, doc);
  const fromTitle = title.match(/\b(\d+(?:\.\d+)?)\s*(?:g|gm|gram|grams|kg|ml|l)\b/i);
  if (fromTitle) {
    let n = parseFloat(fromTitle[1]);
    const unit = fromTitle[0].toLowerCase();
    if (unit.includes('kg')) n *= 1000;
    if (n > 0 && n < 50000) return Math.round(n);
  }

  let blob = '';
  for (const sel of [
    ...(selectors.detailBullets || []),
    ...(selectors.productDetails || []),
    '#productOverview_feature_div',
  ]) {
    doc.querySelectorAll(sel).forEach((el) => {
      blob += '\n' + (el.textContent || '');
    });
  }

  const labeled = findLabeledValue(blob, [
    'net quantity',
    'item weight',
    'package weight',
    'net weight',
    'weight',
  ]);
  const m = (labeled || blob).match(/(\d+(?:\.\d+)?)\s*(?:g|gm|gram|grams|kg)\b/i);
  if (m) {
    let n = parseFloat(m[1]);
    if (m[0].toLowerCase().includes('kg')) n *= 1000;
    if (n > 0 && n < 50000) return Math.round(n);
  }
  return undefined;
}

/**
 * Brand from the product overview table or the byline ("Visit the MAGGI
 * Store") — the backend matches Open Food Facts products by brand + name.
 * @param {Document} [doc]
 */
function extractBrand(doc = document) {
  const overview = normalizeText(doc.querySelector('#productOverview_feature_div tr.po-brand td:last-child')?.textContent);
  if (overview) return overview.slice(0, 80);
  return normalizeText(doc.querySelector('#bylineInfo')?.textContent)
    .replace(/^visit the\s+/i, '')
    .replace(/\s+store$/i, '')
    .replace(/^brand:\s*/i, '')
    .slice(0, 80);
}

/**
 * The gallery's image IDs in Amazon's own order (from the page's image data,
 * identical on the live page and a fetched copy). The backend shares pack-label
 * reads under this key.
 * @param {Document} [doc]
 */
function extractGalleryImageIds(doc = document) {
  const html = doc.documentElement?.innerHTML || '';
  /** @type {string[]} */
  const ids = [];
  for (const m of html.matchAll(/"hiRes"\s*:\s*"https:\/\/m\.media-amazon\.com\/images\/I\/([A-Za-z0-9+_-]+)\./g)) {
    if (!ids.includes(m[1])) ids.push(m[1]);
    if (ids.length >= 10) break;
  }
  return ids;
}

function extractRawHints(ingredientsText, nutrition, materialsText) {
  return {
    hasNutrition: Boolean(nutrition && Object.keys(nutrition).length > 1),
    hasIngredients: ingredientsText.length > 10,
    hasMaterials: materialsText.length > 8,
  };
}

const MAX_OCR_FETCH = 8;
const MAX_OCR_BYTES = 2_500_000;

/**
 * @param {Blob} blob
 */
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      resolve({ base64, mimeType: blob.type || 'image/jpeg' });
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

/**
 * Upscale + contrast for small label text (Tesseract reads tables better).
 * @param {Blob} blob
 */
/**
 * @param {Blob} blob
 * @param {string} [url]
 */
async function measureImageBlob(blob, url = '') {
  try {
    const bmp = await createImageBitmap(blob);
    const width = bmp.width;
    const height = bmp.height;
    bmp.close();
    const bytes = blob.size;
    const fullRes = isAmazonHiResUrl(url) || (width >= 1000 && height >= 1000);
    const thumb = /_SX\d+_|_SY\d+_|_AC_US\d+/i.test(url);
    let rating = 'good';
    if (width < 600 || height < 600 || thumb) rating = 'low';
    else if (width < 1000 || height < 1000) rating = 'ok';
    return {
      width,
      height,
      bytes,
      fullRes,
      thumb,
      rating,
      megapixels: Math.round((width * height) / 10000) / 100,
    };
  } catch {
    return { width: 0, height: 0, bytes: blob.size, fullRes: false, rating: 'unknown' };
  }
}

/**
 * Side-by-side pack + nutrition composites are usually landscape (pack left, table right).
 * Dedicated nutrition / ingredient slides are portrait or square — never side-crop those.
 * @param {number} width
 * @param {number} height
 */
function isWideCompositeImage(width, height) {
  if (!width || !height) return false;
  return width / height >= 1.25;
}

/**
 * Side-by-side pack + nutrition table composites (common on Amazon IN).
 * @param {Blob} blob
 */
async function cropWideImageLabelHalf(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    if (bmp.width < 320 || bmp.height < 320) {
      bmp.close();
      return null;
    }
    if (!isWideCompositeImage(bmp.width, bmp.height)) {
      bmp.close();
      return null;
    }
    const x = Math.floor(bmp.width * 0.38);
    const w = bmp.width - x;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return null;
    }
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, bmp.height);
    ctx.drawImage(bmp, x, 0, w, bmp.height, 0, 0, w, bmp.height);
    bmp.close();
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.94));
    return out || null;
  } catch {
    return null;
  }
}

/** Bottom 45% — nutrition tables often sit low on square back-of-pack photos. */
async function cropBottomHalf(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    if (bmp.width < 200 || bmp.height < 200) {
      bmp.close();
      return null;
    }
    const top = Math.floor(bmp.height * 0.55);
    const h = bmp.height - top;
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return null;
    }
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, bmp.width, h);
    ctx.drawImage(bmp, 0, top, bmp.width, h, 0, 0, bmp.width, h);
    bmp.close();
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.94));
    return out || null;
  } catch {
    return null;
  }
}

/** Bottom-right quadrant — common on IN chip pack backs. */
async function cropBottomRightQuadrant(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    if (bmp.width < 200 || bmp.height < 200) {
      bmp.close();
      return null;
    }
    const left = Math.floor(bmp.width * 0.5);
    const top = Math.floor(bmp.height * 0.5);
    const w = bmp.width - left;
    const h = bmp.height - top;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return null;
    }
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, left, top, w, h, 0, 0, w, h);
    bmp.close();
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.94));
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Mid-right label band on square back-of-pack photos — nutrition tables sit in
 * the right column of the centered white label (not only the bottom-right corner).
 * @param {Blob} blob
 */
async function cropMidRightLabelBand(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    if (bmp.width < 400 || bmp.height < 400) {
      bmp.close();
      return null;
    }
    const left = Math.floor(bmp.width * 0.48);
    const top = Math.floor(bmp.height * 0.28);
    const w = bmp.width - left;
    const h = Math.min(bmp.height - top, Math.floor(bmp.height * 0.55));
    if (w < 240 || h < 280) {
      bmp.close();
      return null;
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return null;
    }
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, left, top, w, h, 0, 0, w, h);
    bmp.close();
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.94));
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Left ~58% band for brand nutrition panels (table left, ingredients right).
 * @param {Blob} blob
 */
async function cropLeftNutritionBand(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    if (bmp.width < 400 || bmp.height < 400) {
      bmp.close();
      return null;
    }
    const w = Math.floor(bmp.width * 0.58);
    const h = bmp.height;
    if (w < 240) {
      bmp.close();
      return null;
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return null;
    }
    ctx.drawImage(bmp, 0, 0, w, h, 0, 0, w, h);
    bmp.close();
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.94));
    return out || null;
  } catch {
    return null;
  }
}

/** Bottom 40% strip for barcode detection. */
async function cropBottomStripForBarcode(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const top = Math.floor(bmp.height * 0.6);
    const h = bmp.height - top;
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bmp.close();
      return null;
    }
    ctx.drawImage(bmp, 0, top, bmp.width, h, 0, 0, bmp.width, h);
    bmp.close();
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.94));
    return out || null;
  } catch {
    return null;
  }
}

/**
 * @param {Blob} blob
 * @param {{ minScale?: number }} [opts]
 */
async function preprocessImageForOcr(blob, opts = {}) {
  try {
    const bmp = await createImageBitmap(blob);
    const minSide = Math.min(bmp.width, bmp.height);
    let scale =
      minSide < 700 ? 2.5 : minSide < 1000 ? 2 : minSide < 1400 ? 1.35 : 1;
    if (opts.minScale && scale < opts.minScale) scale = opts.minScale;
    const w = Math.min(Math.round(bmp.width * scale), 2800);
    const h = Math.min(Math.round(bmp.height * scale), 3600);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return blob;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.filter = 'contrast(1.35) saturate(0.2)';
    ctx.drawImage(bmp, 0, 0, w, h);
    const imageData = ctx.getImageData(0, 0, w, h);
    const d = imageData.data;
    for (let i = 0; i < d.length; i += 4) {
      const avg = (d[i] + d[i + 1] + d[i + 2]) / 3;
      const v = avg > 175 ? 255 : avg < 88 ? 0 : avg;
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    ctx.putImageData(imageData, 0, 0);
    bmp.close();
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.94));
    return out || blob;
  } catch {
    return blob;
  }
}

/** Aggressive upscale on a small region crop before OCR upload. */
async function cropThenUpscaleForOcr(blob) {
  const bmp = await createImageBitmap(blob);
  const minSide = Math.min(bmp.width, bmp.height);
  bmp.close();
  const minScale = minSide < 400 ? 4 : minSide < 600 ? 3.5 : 3;
  return preprocessImageForOcr(blob, { minScale });
}

/**
 * Client-side EAN scan via BarcodeDetector (Chromium).
 * @param {Blob} blob
 * @returns {Promise<string | null>}
 */
async function detectBarcodeFromImageBlob(blob) {
  const Detector = globalThis.BarcodeDetector;
  if (!Detector) return null;

  const formats = ['ean_13', 'ean_8', 'upc_a'];
  let detector;
  try {
    // Chrome on Windows/Linux exposes BarcodeDetector but supports no formats —
    // detect() silently returns nothing. Bail out so the server fallback runs.
    if (typeof Detector.getSupportedFormats === 'function') {
      const supported = await Detector.getSupportedFormats();
      if (!supported?.length || !supported.includes('ean_13')) return null;
    }
    detector = new Detector({ formats });
  } catch {
    return null;
  }

  const tryDetect = async (imageBlob) => {
    try {
      const bmp = await createImageBitmap(imageBlob);
      const codes = await detector.detect(bmp);
      bmp.close();
      for (const c of codes || []) {
        const raw = String(c.rawValue || '').replace(/\D/g, '');
        if (raw.length === 13 && isValidEan13Client(raw)) return raw;
        if (raw.length === 8 || raw.length === 12) return raw.padStart(13, '0').slice(-13);
      }
    } catch {
      /* next attempt */
    }
    return null;
  };

  const full = await tryDetect(blob);
  if (full) return full;
  const strip = await cropBottomStripForBarcode(blob);
  if (strip) return tryDetect(strip);
  return null;
}

/**
 * @param {Array<object>} triage
 * @returns {Promise<string | null>}
 */
async function detectClientBarcodeFromTriage(triage) {
  const Detector = globalThis.BarcodeDetector;
  if (!Detector) {
    console.info('[EcoHealth] client barcode: BarcodeDetector unavailable — server OCR fallback');
    return null;
  }
  if (typeof Detector.getSupportedFormats === 'function') {
    const supported = await Detector.getSupportedFormats().catch(() => []);
    if (!supported?.includes('ean_13')) {
      console.info(
        '[EcoHealth] client barcode: EAN-13 not supported on this platform — server OCR fallback'
      );
      return null;
    }
  }
  const candidates = (triage || [])
    .filter(
      (t) =>
        t.roles?.includes('barcode_candidate') || t.roles?.includes('back_of_pack_candidate')
    )
    .sort((a, b) => b.barcodeScore - a.barcodeScore)
    .slice(0, 2);

  for (const cand of candidates) {
    try {
      const res = await fetch(cand.url, { credentials: 'same-origin', mode: 'cors' });
      if (!res.ok) continue;
      const blob = await res.blob();
      const code = await detectBarcodeFromImageBlob(blob);
      if (code) {
        console.info('[EcoHealth] client barcode:', code, 'from', cand.id);
        return code;
      }
    } catch {
      /* try next */
    }
  }
  return null;
}

/**
 * Guarantee barcode slides reach the server even when canvas triage only
 * scores a couple of thumbs (lazy gallery / fetch failures).
 * Prefers triage barcodeScore winners, then alt-text EAN hits, then gallery tail.
 * @param {Array<object>} buffers
 * @param {Array<{ url: string, alt?: string, galleryIndex?: number }>} images
 * @param {{ triage?: Array<object>, maxTotal?: number }} [opts]
 */
async function supplementBarcodeBuffers(buffers, images, opts = {}) {
  const maxTotal = opts.maxTotal ?? 6;
  const triage = opts.triage || [];
  if (buffers.some((b) => b.imageRole === 'barcode')) return buffers;

  /** @type {Array<{ url: string, alt?: string, galleryIndex?: number, barcodeScore?: number }>} */
  const candidates = [];
  const seen = new Set(buffers.map((b) => amazonImageId(b.url)).filter(Boolean));

  for (const t of [...triage].sort((a, b) => (b.barcodeScore || 0) - (a.barcodeScore || 0))) {
    const id = t.id || amazonImageId(t.url || '');
    if (!id || seen.has(id)) continue;
    if (
      !opts.weakGallery &&
      (t.barcodeScore || 0) < 25 &&
      !t.roles?.includes('barcode_candidate')
    ) {
      continue;
    }
    candidates.push(t);
  }

  for (const img of images || []) {
    const id = amazonImageId(img.url || '');
    if (!id || seen.has(id)) continue;
    if (/barcode|ean\s*code|gtin|upc/i.test(img.alt || '')) {
      candidates.push({ ...img, barcodeScore: 90 });
    }
  }

  // Mid-gallery + tail: dedicated EAN slides are often neither hero nor last.
  const sorted = [...(images || [])].sort(
    (a, b) => (a.galleryIndex ?? 0) - (b.galleryIndex ?? 0)
  );
  const midStart = Math.max(0, Math.floor(sorted.length * 0.35));
  const midEnd = Math.min(sorted.length, Math.ceil(sorted.length * 0.85));
  for (const img of [...sorted.slice(midStart, midEnd), ...sorted.slice(-3)].reverse()) {
    const id = amazonImageId(img.url || '');
    if (!id || seen.has(id)) continue;
    candidates.push({ ...img, barcodeScore: 40 });
  }

  // Listings with only hero/lifestyle thumbs (64g SKU) — sweep mid-gallery anyway.
  if (opts.weakGallery) {
    for (const img of sorted.slice(2, 12)) {
      const id = amazonImageId(img.url || '');
      if (!id || seen.has(id)) continue;
      candidates.push({ ...img, barcodeScore: 35 });
    }
  }

  for (const cand of candidates) {
    if (buffers.length >= maxTotal) break;
    const id = amazonImageId(cand.url || '');
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    try {
      const buf = await buildOcrBufferFromCandidate(
        {
          url: toFullResAmazonImageUrl(cand.url),
          alt: cand.alt || '',
          tableScore: cand.tableScore || 0,
          barcodeScore: cand.barcodeScore || 80,
          backOfPackScore: cand.backOfPackScore || 0,
          galleryIndex: cand.galleryIndex,
        },
        'barcode'
      );
      if (buf) {
        buffers.push(buf);
        // One clean dedicated EAN slide is enough for zxing.
        if (cand.barcodeScore >= 60) break;
      }
    } catch {
      /* try next */
    }
  }
  return buffers;
}

/**
 * @param {object} candidate
 * @param {'nutrition_table' | 'back_of_pack' | 'barcode'} imageRole
 * @returns {Promise<object[]>} full frame (+ label crop when useful)
 */
async function buildOcrBuffersFromCandidate(candidate, imageRole) {
  const res = await fetch(candidate.url, { credentials: 'same-origin', mode: 'cors' });
  if (!res.ok) return [];
  let blob = await res.blob();
  if (blob.size < 400 || blob.size > MAX_OCR_BYTES) return [];
  const type0 = blob.type || 'image/jpeg';
  if (/\.webp/i.test(candidate.url || '') && !type0) return [];
  blob = await ensureJpegBlob(blob);
  let type = blob.type || 'image/jpeg';
  // Last resort: canvas-decode WebP even if type sticks as webp.
  if (/webp/i.test(type)) {
    try {
      const bmp = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        bmp.close();
        return [];
      }
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
      if (!jpeg) return [];
      blob = jpeg;
      type = 'image/jpeg';
    } catch {
      return [];
    }
  }
  if (!/^image\/(jpeg|jpg|png|gif)/i.test(type)) return [];

  const clarityBefore = await measureImageBlob(blob, candidate.url);
  const triageScore =
    imageRole === 'nutrition_table'
      ? candidate.tableScore
      : Math.max(candidate.barcodeScore || 0, candidate.backOfPackScore || 0);

  /** @type {object[]} */
  const out = [];

  const pushBuf = async (imgBlob, url, role, extra = {}) => {
    const clarity = await measureImageBlob(imgBlob, url);
    const { base64, mimeType } = await blobToBase64(imgBlob);
    out.push({
      base64,
      mimeType,
      alt: candidate.alt || '',
      url,
      nutritionImage: role !== 'barcode',
      barcodeImage: role === 'barcode' || role === 'back_of_pack',
      imageRole: role,
      triageScore,
      preferInvert: Boolean(candidate.saturatedTableSlide),
      galleryIndex: candidate.galleryIndex,
      clarity,
      ...extra,
    });
  };

  // Always keep the full frame for label roles — crops alone often miss macros
  // (Urban Platter BOP: local OCR succeeds on full 71dDdI6gIwL, not tiny crops).
  if (imageRole === 'barcode') {
    await pushBuf(blob, candidate.url, 'barcode');
    return out;
  }

  await pushBuf(blob, candidate.url, imageRole);

  // For saturated brand nutrition panels only, also send a left-band crop —
  // the table sits on the left and full-frame OCR bleeds ingredient text.
  if (
    imageRole === 'nutrition_table' &&
    candidate.saturatedTableSlide &&
    blob.size > 0
  ) {
    try {
      const left = await cropLeftNutritionBand(blob);
      if (left) {
        await pushBuf(left, `${candidate.url}#label-crop-left`, 'nutrition_table');
      }
    } catch {
      /* full frame still queued */
    }
  }

  return out;
}

/** @deprecated single-buffer helper — prefer buildOcrBuffersFromCandidate */
async function buildOcrBufferFromCandidate(candidate, imageRole) {
  const list = await buildOcrBuffersFromCandidate(candidate, imageRole);
  return list[0] || null;
}

/**
 * Pick up to 2 gallery slots from triage scores.
 * @param {Array<object>} triage
 * @param {string} [landingImageUrl]
 */
function pickTriageOcrSlots(triage, landingImageUrl) {
  const list = triage || [];
  const selectedId = amazonImageId(landingImageUrl || '');

  const bestTable = [...list]
    .filter((t) => !t.roles?.includes('hero_lifestyle'))
    .sort((a, b) => b.tableScore - a.tableScore)[0];

  let nutritionPick = selectedId
    ? list.find((t) => t.id === selectedId)
    : null;
  // At page load the "selected" image is just the hero front-of-pack shot —
  // don't let it steal the nutrition slot from a real label/infographic slide.
  if (
    nutritionPick &&
    bestTable &&
    bestTable.id !== nutritionPick.id &&
    (nutritionPick.roles?.includes('hero_lifestyle') ||
      (nutritionPick.galleryIndex === 0 &&
        bestTable.tableScore > nutritionPick.tableScore))
  ) {
    nutritionPick = bestTable;
  }
  if (!nutritionPick && landingImageUrl && !list.length) {
    nutritionPick = {
      url: toFullResAmazonImageUrl(landingImageUrl),
      alt: 'Selected gallery image',
      galleryIndex: -1,
      tableScore: 999,
      barcodeScore: 0,
      backOfPackScore: 0,
      roles: ['nutrition_table_candidate'],
      id: selectedId,
    };
  }
  if (!nutritionPick) {
    nutritionPick = bestTable;
  }

  const nutritionId = nutritionPick?.id || amazonImageId(nutritionPick?.url || '');
  let nutritionRole = 'nutrition_table';
  if (
    nutritionPick &&
    !nutritionPick.roles?.includes('nutrition_table_candidate') &&
    nutritionPick.roles?.includes('back_of_pack_candidate')
  ) {
    nutritionRole = 'back_of_pack';
  }

  const secondPick = [...list]
    .filter((t) => (t.id || amazonImageId(t.url)) !== nutritionId)
    .filter((t) => !t.roles?.includes('hero_lifestyle'))
    .sort(
      (a, b) =>
        Math.max(b.barcodeScore, b.backOfPackScore) -
        Math.max(a.barcodeScore, a.backOfPackScore)
    )[0];

  let secondRole = null;
  if (secondPick) {
    const barcodeFirst =
      secondPick.roles?.includes('barcode_candidate') &&
      secondPick.barcodeScore >= secondPick.backOfPackScore;
    if (barcodeFirst) secondRole = 'barcode';
    else if (secondPick.roles?.includes('back_of_pack_candidate')) secondRole = 'back_of_pack';
    else if (secondPick.roles?.includes('barcode_candidate')) secondRole = 'barcode';
    else if (secondPick.backOfPackScore >= secondPick.tableScore) secondRole = 'back_of_pack';
    else secondRole = 'barcode';
  }

  // Third slot: a runner-up nutrition-table slide. Listings often carry BOTH a
  // back-of-pack photo (wins the table slot on b/w+edge stats) and a cleaner
  // dedicated nutrition infographic — OCR both, the label pipeline keeps the
  // fuller parse.
  const secondId = secondPick ? secondPick.id || amazonImageId(secondPick.url) : null;
  const thirdPick =
    [...list]
      .filter((t) => {
        const id = t.id || amazonImageId(t.url);
        return id !== nutritionId && id !== secondId;
      })
      .filter(
        (t) =>
          !t.roles?.includes('hero_lifestyle') &&
          t.roles?.includes('nutrition_table_candidate')
      )
      .sort((a, b) => b.tableScore - a.tableScore)[0] || null;

  // Visual triage alone can't reliably tell a real nutrition infographic from a
  // busy lifestyle/food shot, and the dedicated barcode slide often out-scores
  // on neither table nor barcode heuristics. So instead of betting on one pick,
  // send a small COVERING SET and let the backend (OCR scoring + zxing) decide:
  //   - the top few nutrition-table candidates by tableScore
  //   - the top barcode candidates by barcodeScore
  // The backend skips OCR escalation on non-label images and zxing-scans every
  // uploaded buffer, so extra candidates are cheap insurance, not wasted work.
  const idOf = (t) => t.id || amazonImageId(t.url || '');
  /** @type {Array<{ pick: object, role: string }>} */
  const ocrCandidates = [];
  const usedIds = new Set();
  const addCandidate = (pick, role) => {
    if (!pick) return;
    const id = idOf(pick);
    if (id && usedIds.has(id)) return;
    if (id) usedIds.add(id);
    ocrCandidates.push({ pick, role });
  };

  // Nutrition / brand panels FIRST — users need a real pack rating. Barcodes
  // still get a slot, but must not consume the first OCR buffers on grocery
  // listings where the red nutrition slide is the only usable label.
  //
  // Force early gallery thumbs (idx 1–2) before saturated-lifestyle scoring.
  // Paper Boat / soft-drink listings put the pack+nutrition composite there;
  // dark splash shots further down used to fill every OCR buffer first.
  const earlyGallery = [...list]
    .filter((t) => {
      const idx = t.galleryIndex ?? -1;
      return idx >= 1 && idx <= 2 && !t.roles?.includes('hero_lifestyle');
    })
    .sort((a, b) => b.tableScore - a.tableScore);
  for (const t of earlyGallery) {
    addCandidate(t, 'nutrition_table');
  }

  const nutritionByScore = [...list]
    .filter((t) => !t.roles?.includes('hero_lifestyle'))
    .filter(
      (t) =>
        t.roles?.includes('nutrition_table_candidate') ||
        t.saturatedTableSlide ||
        t.textHeavyInfographic
    )
    .sort((a, b) => {
      const rank = (t) =>
        (t.textHeavyInfographic ? 30 : 0) +
        (t.saturatedTableSlide ? 20 : 0) +
        // Prefer dense table-row structure over colour alone.
        Math.min(30, (t.maxRowTransitions || 0) / 3) +
        (t.tableScore || 0);
      return rank(b) - rank(a);
    });
  for (const t of nutritionByScore.slice(0, 3)) {
    addCandidate(t, 'nutrition_table');
  }

  addCandidate(nutritionPick, nutritionRole);

  // Always cover early non-hero gallery slots. Quiet white-label BOP photos
  // (wheat gluten, flour bags) often lose pure visual triage to busier
  // lifestyle/pattern fronts — without a forced slot they never reach OCR.
  const midGallery = [...list]
    .filter((t) => {
      const idx = t.galleryIndex ?? -1;
      return idx >= 1 && idx <= 5 && !t.roles?.includes('hero_lifestyle');
    })
    .sort(
      (a, b) =>
        b.tableScore +
        b.backOfPackScore -
        (a.tableScore + a.backOfPackScore)
    );
  for (const t of midGallery.slice(0, 3)) {
    // Mid gallery often holds the real nutrition infographic (red/magenta
    // brand panels). Forcing back_of_pack used to lock the image id before
    // the nutrition slot ran — and preferInvert never got set.
    const role =
      t.saturatedTableSlide ||
      t.textHeavyInfographic ||
      t.roles?.includes('nutrition_table_candidate')
        ? 'nutrition_table'
        : 'back_of_pack';
    addCandidate(t, role);
  }

  const barcodeByScore = [...list]
    .filter((t) => t.roles?.includes('barcode_candidate'))
    .sort((a, b) => b.barcodeScore - a.barcodeScore);
  for (const t of barcodeByScore.slice(0, 1)) addCandidate(t, 'barcode');

  return { nutritionPick, nutritionRole, secondPick, secondRole, thirdPick, ocrCandidates };
}

function isNutritionGalleryImage(alt, url) {
  const a = (alt || '').toLowerCase();
  const u = (url || '').toLowerCase();
  return (
    /nutrition|nutritional|per\s*100|ingredient|label|facts|back\s*of|barcode|fssai/i.test(a) ||
    /nutrition|ingredient|label|back/.test(u)
  );
}

function isIngredientsGalleryImage(alt) {
  const a = (alt || '').toLowerCase();
  return /ingredient|composition|back\s*of|barcode|allergen/i.test(a);
}

/**
 * Reserve slots for barcode scans — nutrition images used to crowd them out.
 * @param {Array<{ url: string, barcodeImage?: boolean, nutritionImage?: boolean }>} ranked
 * @param {number} limit
 */
function pickBalancedOcrQueue(ranked, limit) {
  const barcodeOnly = ranked.filter(
    (q) => q.imageRole === 'barcode' || (q.barcodeImage && !q.nutritionImage)
  );
  const nutritionOnly = ranked.filter(
    (q) =>
      q.imageRole === 'nutrition_table' ||
      q.imageRole === 'back_of_pack' ||
      (q.nutritionImage && !q.barcodeImage)
  );
  const dual = ranked.filter(
    (q) =>
      !barcodeOnly.includes(q) &&
      !nutritionOnly.includes(q) &&
      (q.barcodeImage || q.nutritionImage)
  );
  const rest = ranked.filter(
    (q) => !barcodeOnly.includes(q) && !nutritionOnly.includes(q) && !dual.includes(q)
  );

  /** @type {typeof ranked} */
  const picked = [];
  const seen = new Set();
  const bufferKey = (item) =>
    item.url?.includes('#label-crop')
      ? `${amazonImageId(item.url) || item.url}:crop`
      : amazonImageId(item.url) || item.url;

  const push = (items) => {
    for (const item of items) {
      if (picked.length >= limit) return;
      const id = bufferKey(item);
      if (seen.has(id)) continue;
      seen.add(id);
      picked.push(item);
    }
  };

  // Nutrition / back-of-pack first — incomplete OFF records need a pack table,
  // and barcode-only slots used to exhaust the buffer budget before OCR ran.
  push(nutritionOnly.slice(0, 4));
  push(dual.slice(0, 2));
  push(barcodeOnly.slice(0, 1));
  push(rest.slice(0, 1));
  push(ranked);
  return picked.slice(0, limit);
}

/**
 * Rank gallery images for automatic nutrition-table OCR (no user click).
 * @param {Array<{ url: string, alt?: string, priority?: number }>} images
 * @param {string} [landingImageUrl]
 */
/**
 * Queue every non-landing gallery thumb for OCR — label/barcode position varies by listing.
 * @param {ReturnType<typeof rankImagesForAutoNutritionOcr>['gallerySweep']} gallerySweep
 * @param {Array<{ url: string, alt: string, priority: number, nutritionImage?: boolean, barcodeImage?: boolean }>} queue
 */
function queueNonLandingGalleryForOcr(gallerySweep, queue) {
  // Prefer likely nutrition / label thumbs first. Position alone never forces
  // barcode-only — that used to starve the real nutrition slide of OCR budget.
  const sorted = [...gallerySweep].sort((a, b) => {
    if (b.nutritionScore !== a.nutritionScore) return b.nutritionScore - a.nutritionScore;
    return (a.galleryIndex ?? 0) - (b.galleryIndex ?? 0);
  });
  const nonLanding = sorted.filter((i) => !i.isLanding);
  for (const img of nonLanding) {
    const id = amazonImageId(img.url);
    if (queue.some((q) => amazonImageId(q.url) === id)) continue;
    const idx = img.galleryIndex ?? 0;
    const isBarcodeHint = /barcode|ean|gtin/i.test(img.alt || '');
    const looksLikeLabel =
      img.isNutrition ||
      img.nutritionScore >= 18 ||
      /nutrition|ingredient|label|facts|per\s*100|fssai|back\s*of/i.test(img.alt || '');
    if (isBarcodeHint && !looksLikeLabel) {
      queue.push({
        url: img.url,
        alt: img.alt || '',
        priority: 5200 + Math.min(idx, 6) * 10,
        nutritionImage: false,
        barcodeImage: true,
        imageRole: 'barcode',
      });
    } else {
      queue.push({
        url: img.url,
        alt: img.alt || '',
        priority: 5600 + img.nutritionScore + Math.min(idx, 8) * 40,
        nutritionImage: true,
        barcodeImage: false,
        imageRole: looksLikeLabel ? 'nutrition_table' : 'back_of_pack',
      });
    }
  }
}

function rankImagesForAutoNutritionOcr(images, landingImageUrl) {
  const landingId = amazonImageId(landingImageUrl || '');
  const scored = (images || []).map((img) => {
    const url = toFullResAmazonImageUrl(img.url);
    const nutritionScore = scoreGalleryImage(img.alt, url);
    const isNutrition =
      isNutritionGalleryImage(img.alt, url) || nutritionScore >= 18;
    return {
      url,
      alt: img.alt || '',
      priority: img.priority || 0,
      galleryIndex: img.galleryIndex,
      nutritionScore,
      isNutrition,
      isLanding: amazonImageId(url) === landingId,
    };
  });

  let nutrition = scored
    .filter((i) => i.isNutrition)
    .sort((a, b) => b.nutritionScore - a.nutritionScore);

  if (!nutrition.length) {
    nutrition = scored
      .filter((i) => !i.isLanding)
      .sort((a, b) => b.nutritionScore - a.nutritionScore);
  }

  const ingredients = scored
    .filter((i) => !i.isLanding && isIngredientsGalleryImage(i.alt))
    .sort((a, b) => b.nutritionScore - a.nutritionScore);

  const gallerySweep = scored
    .filter((i) => !i.isLanding)
    .sort((a, b) => b.nutritionScore - a.nutritionScore);

  return { nutrition, ingredients, landingId, gallerySweep };
}

/**
 * Fetch gallery images in-browser (Amazon often blocks server-side image fetch).
 * @param {Array<{ url: string, alt?: string }>} images
 */
/**
 * @param {Array<{ url: string, alt?: string, priority?: number }>} images
 * @param {string} [landingImageUrl]
 */
async function fetchImagesForOcr(images, landingImageUrl, options = {}) {
  const selectedOnly = options.selectedOnly === true;
  const autoNutrition = options.autoNutrition === true;
  /** @type {Array<{ url: string, alt: string, priority: number, nutritionImage?: boolean }>} */
  const queue = [];

  if (selectedOnly && landingImageUrl) {
    const fullUrl = toFullResAmazonImageUrl(landingImageUrl);
    /** @type {Array<{ base64: string, mimeType: string, alt: string, url: string, nutritionImage: boolean, barcodeImage: boolean, clarity: object }>} */
    const selectedBuffers = [];
    try {
      const res = await fetch(fullUrl, { credentials: 'same-origin', mode: 'cors' });
      if (res.ok) {
        let blob = await res.blob();
        if (blob.size >= 400 && blob.size <= MAX_OCR_BYTES) {
          blob = await ensureJpegBlob(blob);
          const clarityBefore = await measureImageBlob(blob, fullUrl);
          const wideComposite = isWideCompositeImage(clarityBefore.width, clarityBefore.height);
          // Keep the full frame for the server region OCR pipeline — client
          // thresholding can destroy light nutrition tables on busy packs.
          const clarity = clarityBefore;
          const { base64, mimeType } = await blobToBase64(blob);
          const id = amazonImageId(fullUrl) || 'selected';
          console.info('[EcoHealth] selected gallery image for OCR:', id, clarity, {
            wideComposite,
          });
          selectedBuffers.push({
            base64,
            mimeType,
            alt: 'selected gallery image',
            url: fullUrl,
            nutritionImage: true,
            barcodeImage: true,
            imageRole: 'nutrition_table',
            clarity,
          });

          const pushCrop = async (cropBlob, suffix, role, barcodeImage) => {
            if (!cropBlob) return;
            const cropClarity = await measureImageBlob(cropBlob, fullUrl);
            const encoded = await blobToBase64(cropBlob);
            selectedBuffers.push({
              base64: encoded.base64,
              mimeType: encoded.mimeType,
              alt: 'selected label crop',
              url: `${fullUrl}${suffix}`,
              nutritionImage: role !== 'barcode',
              barcodeImage,
              imageRole: role,
              clarity: cropClarity,
            });
          };

          // Wide pack+table composites: classic right-half crop.
          if (wideComposite) {
            await pushCrop(await cropWideImageLabelHalf(blob), '#label-crop', 'nutrition_table', false);
          } else if (clarityBefore.width >= 800 && clarityBefore.height >= 800) {
            // Square back-of-pack shots (Urban Platter etc.): table lives in the
            // right / bottom-right of the white label — full-frame OCR reads
            // marketing copy and misses macros.
            const br = await cropBottomRightQuadrant(blob);
            if (br) await pushCrop(await cropThenUpscaleForOcr(br), '#back-crop-br', 'back_of_pack', true);
            const midRight = await cropMidRightLabelBand(blob);
            if (midRight) {
              await pushCrop(midRight, '#label-crop-midright', 'nutrition_table', false);
            }
          }

          const strip = await cropBottomStripForBarcode(blob);
          if (strip) await pushCrop(strip, '#barcode-strip', 'barcode', true);
        }
      }
    } catch (e) {
      console.warn('[EcoHealth] selected image fetch failed', e);
    }
    if (selectedBuffers.length) return selectedBuffers;
    queue.push({
      url: fullUrl,
      alt: 'Main viewer (selected)',
      priority: 5000,
      nutritionImage: true,
      barcodeImage: true,
    });
  } else if (autoNutrition) {
    const triage =
      options.triageResults || (await triageGalleryImages(images || []));
    if (triage.length) {
      const hasNutritionCandidate = triage.some((t) =>
        t.roles?.includes('nutrition_table_candidate')
      );
      const hasBackCandidate = triage.some((t) =>
        t.roles?.includes('back_of_pack_candidate')
      );
      if (!hasNutritionCandidate && hasBackCandidate) {
        console.info(
          '[EcoHealth] No dedicated nutrition thumb — back-of-pack region OCR selected'
        );
      }
      const { ocrCandidates } = pickTriageOcrSlots(triage, landingImageUrl);
      const clientBc = options.clientBarcodeFound === true;
      const weakGallery = !triage.some(
        (t) =>
          t.roles?.includes('nutrition_table_candidate') ||
          t.roles?.includes('barcode_candidate')
      );
      if (weakGallery) {
        console.info(
          '[EcoHealth] Weak gallery — no nutrition/barcode thumbs; sweeping mid-gallery'
        );
      }
      /** @type {Array<object>} */
      const triageBuffers = [];
      const MAX_TRIAGE_BUFFERS = weakGallery ? 8 : 6;
      const MAX_UNIQUE_OCR_IMAGES = weakGallery ? 5 : 4;
      const uniqueOcrIds = () =>
        new Set(
          triageBuffers
            .filter((b) => b.imageRole !== 'barcode')
            .map((b) => amazonImageId(b.url))
            .filter(Boolean)
        );
      // Full frames first (all candidates), then optional left-crops. Lifestyle
      // #label-crop-left pairs used to exhaust the 6-buffer cap before the real
      // nutrition composite was uploaded.
      const orderedCandidates = [
        ...ocrCandidates.filter((c) => c.role !== 'barcode'),
        ...ocrCandidates.filter((c) => c.role === 'barcode'),
      ];
      for (const { pick, role } of orderedCandidates) {
        if (triageBuffers.length >= MAX_TRIAGE_BUFFERS) break;
        if (clientBc && role === 'barcode') continue;
        if (role !== 'barcode' && uniqueOcrIds().size >= MAX_UNIQUE_OCR_IMAGES) break;
        try {
          // First pass: full frame only (skip saturated left-crop).
          const pickNoCrop = { ...pick, saturatedTableSlide: false };
          const bufs = await buildOcrBuffersFromCandidate(pickNoCrop, role);
          for (const buf of bufs) {
            if (triageBuffers.length >= MAX_TRIAGE_BUFFERS) break;
            if (triageBuffers.some((b) => b.url === buf.url)) continue;
            triageBuffers.push(buf);
          }
        } catch (e) {
          console.warn('[EcoHealth] triage buffer failed', role, e);
        }
      }
      // Second pass: left-crop only for true saturated brand panels still in set.
      for (const { pick, role } of orderedCandidates) {
        if (triageBuffers.length >= MAX_TRIAGE_BUFFERS) break;
        if (role !== 'nutrition_table' || !pick.saturatedTableSlide) continue;
        const id = amazonImageId(pick.url || '');
        if (!id || !uniqueOcrIds().has(id)) continue;
        try {
          const bufs = await buildOcrBuffersFromCandidate(pick, role);
          for (const buf of bufs) {
            if (!/#label-crop-left/i.test(buf.url || '')) continue;
            if (triageBuffers.length >= MAX_TRIAGE_BUFFERS) break;
            if (triageBuffers.some((b) => b.url === buf.url)) continue;
            triageBuffers.push(buf);
          }
        } catch {
          /* full frame already queued */
        }
      }
      await supplementBarcodeBuffers(triageBuffers, images, {
        triage,
        maxTotal: MAX_TRIAGE_BUFFERS,
        weakGallery,
      });
      if (
        weakGallery &&
        !triageBuffers.some(
          (b) => b.imageRole === 'nutrition_table' || b.imageRole === 'back_of_pack'
        )
      ) {
        const sweep = [...(images || [])]
          .filter((img) => {
            const idx = img.galleryIndex ?? -1;
            return idx >= 2 && idx <= 11;
          })
          .slice(0, 3);
        for (const img of sweep) {
          if (triageBuffers.length >= MAX_TRIAGE_BUFFERS) break;
          const id = amazonImageId(img.url || '');
          if (!id || triageBuffers.some((b) => amazonImageId(b.url) === id)) continue;
          try {
            const buf = await buildOcrBufferFromCandidate(
              {
                url: toFullResAmazonImageUrl(img.url),
                alt: img.alt || '',
                tableScore: 30,
                barcodeScore: 20,
                backOfPackScore: 45,
                galleryIndex: img.galleryIndex,
              },
              'back_of_pack'
            );
            if (buf) triageBuffers.push(buf);
          } catch {
            /* next */
          }
        }
      }
      // Weak gallery: scan every non-hero product image on THIS listing (no sibling borrow).
      if (weakGallery) {
        for (const img of images || []) {
          if (triageBuffers.length >= MAX_TRIAGE_BUFFERS) break;
          const idx = img.galleryIndex ?? 0;
          if (idx === 0) continue;
          const id = amazonImageId(img.url || '');
          if (!id || triageBuffers.some((b) => amazonImageId(b.url) === id)) continue;
          // Prefer back-of-pack / nutrition over barcode-only for late gallery
          // slots unless the alt text explicitly points at a barcode slide.
          const isBarcodeHint = /barcode|ean|gtin/i.test(img.alt || '');
          const role = isBarcodeHint ? 'barcode' : 'back_of_pack';
          try {
            const buf = await buildOcrBufferFromCandidate(
              {
                url: toFullResAmazonImageUrl(img.url),
                alt: img.alt || '',
                tableScore: 25,
                barcodeScore: role === 'barcode' ? 50 : 20,
                backOfPackScore: role === 'back_of_pack' ? 40 : 15,
                galleryIndex: img.galleryIndex,
              },
              role
            );
            if (buf) triageBuffers.push(buf);
          } catch {
            /* next */
          }
        }
      }
      if (triageBuffers.length) {
        console.info(
          '[EcoHealth] Auto nutrition OCR — triage targets:',
          triageBuffers
            .map((b) => `${amazonImageId(b.url) || '—'}:${b.imageRole}`)
            .join(', ')
        );
        console.table(
          triageBuffers.map((b) => ({
            image: amazonImageId(b.url) || '—',
            role: b.imageRole,
            px: `${b.clarity?.width || '?'}×${b.clarity?.height || '?'}`,
            kb: Math.round((b.clarity?.bytes || 0) / 1024),
            rating: b.clarity?.rating || '?',
          }))
        );
        return triageBuffers;
      }
    }

    // Fallback when triage failed (empty) or returned no buffers: cover early
    // gallery slots as back_of_pack so white-label BOP photos still get crops.
    if (!triage.length) {
      console.info('[EcoHealth] Empty triage — forcing mid-gallery back-of-pack OCR');
    }
    const fallbackGallery = [...(images || [])]
      .filter((img) => {
        const idx = img.galleryIndex ?? -1;
        return idx >= 1 && idx <= 5;
      })
      .slice(0, 4);
    /** @type {Array<object>} */
    const forcedBuffers = [];
    for (const img of fallbackGallery) {
      if (forcedBuffers.length >= 6) break;
      try {
        const buf = await buildOcrBufferFromCandidate(
          {
            url: toFullResAmazonImageUrl(img.url),
            alt: img.alt || '',
            tableScore: 40,
            barcodeScore: 25,
            backOfPackScore: 50,
            galleryIndex: img.galleryIndex,
          },
          'back_of_pack'
        );
        if (buf) forcedBuffers.push(buf);
      } catch {
        /* next */
      }
    }
    if (forcedBuffers.length) {
      console.info(
        '[EcoHealth] Auto nutrition OCR — forced mid-gallery targets:',
        forcedBuffers.map((b) => `${amazonImageId(b.url) || '—'}:${b.imageRole}`).join(', ')
      );
      return forcedBuffers;
    }

    // Fallback: still prioritize mid-gallery product photos as back-of-pack /
    // nutrition candidates so label OCR can run when triage returned nothing.
    const gallery = [...(images || [])].sort(
      (a, b) => (a.galleryIndex ?? 0) - (b.galleryIndex ?? 0)
    );
    const midStart = Math.max(0, Math.floor(gallery.length * 0.2));
    const midEnd = Math.min(gallery.length, Math.ceil(gallery.length * 0.95));
    for (const img of [...gallery.slice(midStart, midEnd), ...gallery.slice(1)]) {
      const id = amazonImageId(img.url);
      if (!id || queue.some((q) => amazonImageId(q.url) === id)) continue;
      const isBarcodeHint = /barcode|ean|gtin/i.test(img.alt || '');
      queue.push({
        url: toFullResAmazonImageUrl(img.url),
        alt: img.alt || '',
        priority: isBarcodeHint ? 7000 : 6500,
        nutritionImage: !isBarcodeHint,
        barcodeImage: isBarcodeHint,
        imageRole: isBarcodeHint ? 'barcode' : 'back_of_pack',
        galleryIndex: img.galleryIndex,
      });
    }

    const { nutrition, ingredients, landingId, gallerySweep } = rankImagesForAutoNutritionOcr(
      images,
      landingImageUrl
    );

    // User-selected gallery thumb (e.g. nutrition table slide) — try first.
    if (landingImageUrl) {
      const selId = amazonImageId(landingImageUrl);
      if (selId && !queue.some((q) => amazonImageId(q.url) === selId)) {
        queue.push({
          url: toFullResAmazonImageUrl(landingImageUrl),
          alt: 'Selected gallery image',
          priority: 6000,
          nutritionImage: true,
          barcodeImage: false,
          imageRole: 'nutrition_table',
        });
      }
    }

    // Alt-text hits first when Amazon provides them (higher priority).
    for (const img of nutrition.slice(0, 3)) {
      queue.push({
        url: img.url,
        alt: img.alt,
        priority: 5000 + img.nutritionScore,
        nutritionImage: true,
        barcodeImage: false,
        imageRole: 'nutrition_table',
      });
    }

    for (const img of gallerySweep
      .filter((i) => /barcode|back\s*of|ean|gtin/i.test(i.alt || ''))
      .slice(0, 2)) {
      const id = amazonImageId(img.url);
      if (queue.some((q) => amazonImageId(q.url) === id)) continue;
      queue.push({
        url: img.url,
        alt: img.alt,
        priority: 7200,
        nutritionImage: false,
        barcodeImage: true,
        imageRole: 'barcode',
      });
    }

    // Position varies by listing — try all non-landing gallery thumbs; OCR picks the label.
    queueNonLandingGalleryForOcr(gallerySweep, queue);

    for (const img of ingredients.slice(0, 1)) {
      const id = amazonImageId(img.url);
      if (queue.some((q) => amazonImageId(q.url) === id)) continue;
      queue.push({
        url: img.url,
        alt: img.alt,
        priority: 2500,
        nutritionImage: false,
      });
    }

    const landingIsNutrition =
      landingImageUrl &&
      isNutritionGalleryImage('', landingImageUrl) &&
      scoreGalleryImage('', landingImageUrl) >= 18;

    if (landingImageUrl && (landingIsNutrition || !nutrition.length)) {
      const lid = amazonImageId(landingImageUrl);
      if (!queue.some((q) => amazonImageId(q.url) === lid)) {
        queue.push({
          url: toFullResAmazonImageUrl(landingImageUrl),
          alt: 'Main viewer',
          priority: landingIsNutrition ? 4500 : 800,
          nutritionImage: Boolean(landingIsNutrition),
          barcodeImage: false,
          imageRole: landingIsNutrition ? 'nutrition_table' : undefined,
        });
      }
    }

    if (queue.length) {
      const targetIds = queue
        .filter((q) => q.nutritionImage || q.imageRole === 'barcode')
        .map((q) => amazonImageId(q.url))
        .filter(Boolean);
      console.info(
        '[EcoHealth] Auto nutrition OCR — gallery targets:',
        targetIds.join(', ') || '(non-landing gallery sweep)'
      );
    }
  } else {
    if (landingImageUrl) {
      queue.push({
        url: toFullResAmazonImageUrl(landingImageUrl),
        alt: 'Main viewer (selected)',
        priority: 2000,
      });
    }

    for (const img of images || []) {
      queue.push({
        url: toFullResAmazonImageUrl(img.url),
        alt: img.alt || '',
        priority: img.priority || scoreGalleryImage(img.alt, img.url),
      });
    }
  }

  const seen = new Set();
  const ranked = queue
    .filter((item) => {
      const id = amazonImageId(item.url) || item.url;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .sort((a, b) => b.priority - a.priority);

  if (autoNutrition && ranked.length) {
    console.info(
      '[EcoHealth] OCR queue:',
      ranked.map((q) => ({
        id: amazonImageId(q.url) || '—',
        nutrition: Boolean(q.nutritionImage),
        barcode: Boolean(q.barcodeImage),
      }))
    );
  }

  /** @type {Array<{ base64: string, mimeType: string, alt: string, url: string }>} */
  const buffers = [];

  const maxBuffers = selectedOnly ? 2 : autoNutrition ? 7 : 3;
  const toFetch = selectedOnly
    ? ranked.slice(0, 1)
    : pickBalancedOcrQueue(ranked, maxBuffers);

  for (const img of toFetch) {
    if (buffers.length >= maxBuffers) break;
    try {
      const res = await fetch(img.url, { credentials: 'same-origin', mode: 'cors' });
      if (!res.ok) continue;
      let blob = await res.blob();
      if (blob.size < 400 || blob.size > MAX_OCR_BYTES) continue;
      blob = await ensureJpegBlob(blob);
      const type = blob.type || 'image/jpeg';
      if (/webp/i.test(type)) continue;
      if (!/^image\/(jpeg|jpg|png|gif)/i.test(type)) continue;

      const imageRole =
        img.imageRole ||
        (img.barcodeImage && !img.nutritionImage
          ? 'barcode'
          : img.nutritionImage
            ? 'nutrition_table'
            : 'unknown');
      const nutritionImage = imageRole !== 'barcode';
      const barcodeImage = imageRole === 'barcode' || imageRole === 'back_of_pack';

      const clarityBefore = await measureImageBlob(blob, img.url);
      // Never preprocess barcode or nutrition slides in the fallback path —
      // that destroys EAN bars and light-on-dark tables.
      const needsLabelBoost =
        imageRole === 'back_of_pack' &&
        (clarityBefore.rating === 'low' ||
          clarityBefore.rating === 'ok' ||
          clarityBefore.width < 1200);
      if (needsLabelBoost) {
        blob = await preprocessImageForOcr(blob);
      }
      const clarity = needsLabelBoost ? await measureImageBlob(blob, img.url) : clarityBefore;
      const { base64, mimeType } = await blobToBase64(blob);
      const id = amazonImageId(img.url) || img.url.slice(-24);
      console.info('[EcoHealth] image clarity:', id, {
        ...clarity,
        role: imageRole,
        preprocessed: needsLabelBoost,
      });
      if (clarity.rating === 'low' || !clarity.fullRes) {
        console.warn(
          '[EcoHealth] Low-resolution image for OCR — expect poor label reads:',
          img.url.slice(-72)
        );
      }
      buffers.push({
        base64,
        mimeType,
        alt: img.alt || '',
        url: img.url,
        nutritionImage,
        barcodeImage,
        imageRole,
        clarity,
      });

      if (nutritionImage || selectedOnly) {
        const clarityForCrop = clarityBefore || clarity;
        if (isWideCompositeImage(clarityForCrop.width, clarityForCrop.height)) {
          const crop = await cropWideImageLabelHalf(blob);
          if (crop && buffers.length < maxBuffers) {
            const cropClarity = await measureImageBlob(crop, img.url);
            const cropBoosted =
              cropClarity.rating === 'low' || cropClarity.width < 1200
                ? await preprocessImageForOcr(crop)
                : crop;
            const { base64: cropB64, mimeType: cropMime } = await blobToBase64(cropBoosted);
            buffers.push({
              base64: cropB64,
              mimeType: cropMime,
              alt: `${img.alt || ''} (label crop)`.trim(),
              url: `${img.url}#label-crop`,
              nutritionImage: true,
              barcodeImage: false,
              imageRole: 'nutrition_table',
              clarity: cropClarity,
            });
            console.info('[EcoHealth] added wide-image label crop for OCR:', id);
          }
        }
      }
    } catch (e) {
      console.warn('[EcoHealth] gallery image fetch failed', img.url?.slice(0, 80), e);
    }
  }
  if (buffers.length) {
    console.table(
      buffers.map((b) => ({
        image: amazonImageId(b.url) || '—',
        px: `${b.clarity?.width || '?'}×${b.clarity?.height || '?'}`,
        kb: Math.round((b.clarity?.bytes || 0) / 1024),
        fullRes: b.clarity?.fullRes ? 'yes' : 'no',
        rating: b.clarity?.rating || '?',
      }))
    );
  }
  return buffers.length ? buffers : undefined;
}

/**
 * @param {object} selectorRegistry
 * @param {Document} [doc] page to read — listing mode passes a fetched product page
 * @param {string} [href] that page's URL
 */
function buildPayload(selectorRegistry, doc = document, href = window.location.href) {
  const asin = extractAsin(doc, href);
  if (!asin) return null;

  const title = extractTitle(selectorRegistry, doc);
  const category = extractCategory(selectorRegistry, doc);
  const ingredientsText = extractIngredients(selectorRegistry, doc);
  const nutrition = extractNutrition(selectorRegistry, doc);
  const nutritionPageText = extractNutritionPageText(selectorRegistry, doc) || undefined;
  const barcode = extractBarcode(selectorRegistry, doc);
  const materialsText = extractMaterials(selectorRegistry, doc);
  const packWeightG = extractPackWeight(selectorRegistry, doc);
  // Pack images only feed OCR, which runs for the open product page; a page
  // fetched for a listing card is scored from its text alone.
  const live = doc === document;
  const productImages = live ? extractProductImages(doc) : [];
  const selectedImageUrl = live ? getActiveGalleryImageUrl() : '';
  const rawHints = extractRawHints(ingredientsText, nutrition, materialsText);
  const brand = extractBrand(doc);
  const galleryImageIds = extractGalleryImageIds(doc);

  return {
    retailer: 'amazon_in',
    asin,
    url: href,
    title,
    brand: brand || undefined,
    category,
    galleryImageIds: galleryImageIds.length ? galleryImageIds : undefined,
    barcode: barcode || undefined,
    ingredientsText: ingredientsText || undefined,
    materialsText: materialsText || undefined,
    packWeightG: packWeightG || undefined,
    productImages: productImages.length ? productImages : undefined,
    selectedImageUrl: selectedImageUrl || undefined,
    nutrition: nutrition || undefined,
    nutritionPageText,
    rawHints,
  };
}

// --- ui/badge.js ---
function scoreBand(score) {
  if (score == null || Number.isNaN(score)) return 'loading';
  if (score < 40) return 'band-low';
  if (score < 70) return 'band-mid';
  return 'band-high';
}

function shouldFetchImagesForOcr(payload) {
  if (!payload) return false;
  if (payload.nutrition || (payload.ingredientsText || '').length > 10) return true;
  if (payload.rawHints?.hasNutrition || payload.rawHints?.hasIngredients) return true;
  const title = (payload.title || '').toLowerCase();
  const category = (payload.category || '').toLowerCase();
  // Prefer Amazon breadcrumbs (red-circled path) — same idea as backend detectProductType.
  const categoryFood =
    /grocery|gourmet foods|snack foods|beverages?|pantry|breakfast foods|cooking.*?ingredients|baby foods?|dairy|produce|meat|seafood|bakery|confectionery/.test(
      category
    );
  const categoryNonFood =
    /home & kitchen|home storage|waste & recycling|dustbins?|furniture|clothing|shoes|electronics|computers|mobiles|beauty|tools|garden|pet supplies|industrial|office products|musical instruments|video games|toys & games/.test(
      category
    );
  if (categoryFood && !categoryNonFood) return true;
  if (categoryNonFood && !categoryFood) return false;
  const nonFood =
    /\b(hat|cap|shirt|pant|jeans|dress|shoe|sandal|bag|wallet|watch|toy|book|furniture|pillow|towel|cable|charger|dustbin|trash|recycle)\b/i;
  const food =
    /\b(biscuit|cookie|snack|cereal|juice|milk|chocolate|tea|coffee|rice|dal|atta|flour|oil|ghee|namkeen|chips|noodles|sauce|jam|honey|spice|masala|pickle|powder)\b/i;
  if (nonFood.test(title) && !food.test(title)) return false;
  if (food.test(title)) return true;
  return true;
}

function hasReliableScoreData(result) {
  if (!result?.health || result.health.insufficientData) return false;
  // A clearly-labelled ingredient estimate is still a usable score to show.
  if (result.health.estimated || result.estimated) return true;
  const en = result.enrichment;
  if (en?.offMatched) return true;
  if (en?.nutritionSource === 'label_ocr' || en?.nutritionSource === 'pack_label_partial') return true;
  if ((result.health.components?.macros?.items?.length || 0) >= 2) return true;
  if (result.confidence === 'high') return true;
  if (result.confidence === 'medium' && (result.health.components?.macros?.items?.length || 0) >= 1) {
    return true;
  }
  return false;
}

function displayScore(result, phase = 'done') {
  if (!result) {
    if (phase === 'waking') {
      return { score: '…', band: 'loading', label: 'Waking up server…', icon: '⏳' };
    }
    if (phase === 'loading' || phase === 'refining') {
      return {
        score: '…',
        band: 'loading',
        label: phase === 'refining' ? 'Reading label…' : 'Analyzing…',
        icon: phase === 'refining' ? '📋' : '…',
      };
    }
    return { score: '↻', band: 'band-mid', label: 'Tap to retry', icon: '⚠' };
  }
  const isFood = result.productType === 'food' || result.productType === 'ambiguous';
  if (isFood && result.health) {
    if (phase === 'refining' && !hasReliableScoreData(result)) {
      return { score: '…', band: 'loading', label: 'Reading label…', icon: '📋' };
    }
    if (!hasReliableScoreData(result)) {
      return { score: '?', band: 'band-mid', label: 'Limited data', icon: '?' };
    }
    if (result.health.estimated || result.estimated) {
      return {
        score: String(result.health.total),
        band: scoreBand(result.health.total),
        label: 'Estimated',
        icon: '≈',
      };
    }
    if (result.health.isFreshProduce) {
      return {
        score: String(result.health.total),
        band: scoreBand(result.health.total),
        label: 'Fresh',
        icon: '🥗',
      };
    }
    return {
      score: String(result.health.total),
      band: scoreBand(result.health.total),
      label: 'Health',
      icon: '🍎',
    };
  }
  if (result.eco) {
    if (result.eco.insufficientData || result.eco.total == null) {
      return { score: 'N/A', band: 'band-mid', label: 'No eco data', icon: '?' };
    }
    if (result.eco.estimated || result.estimated) {
      return {
        score: String(result.eco.total),
        band: scoreBand(result.eco.total),
        label: 'Estimated',
        icon: '≈',
      };
    }
    return {
      score: String(result.eco.total),
      band: scoreBand(result.eco.total),
      label: 'Eco',
      icon: '🌿',
    };
  }
  return { score: '?', band: 'loading', label: 'Limited data', icon: '?' };
}

let badgeEl = null;
/** @type {{ result: object | null, payload: object | null }} */
let lastAnalysis = { result: null, payload: null };
/** True when the badge is in a terminal failure state (tap re-runs analysis). */
let badgeFailed = false;
/** Guards against overlapping analysis runs. */
let analysisRunning = false;

function ensureBadge() {
  if (badgeEl && document.body.contains(badgeEl)) return badgeEl;

  const title = findTitleElement({ title: ['#productTitle', '#title', 'h1.a-size-large'] });
  if (!title) return null;

  badgeEl = document.createElement('div');
  badgeEl.id = 'ecohealth-badge';
  badgeEl.setAttribute('role', 'button');
  badgeEl.setAttribute('aria-label', 'Open EcoHealth analysis');
  badgeEl.innerHTML = `
    <span class="ecohealth-score-circle loading" data-score>…</span>
    <span class="ecohealth-label">Analyzing…</span>
  `;

  badgeEl.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();

    // In a failed/limited state the badge acts as a manual retry (helps after a
    // backend cold start), instead of opening an empty panel.
    if (badgeFailed) {
      console.info('[EcoHealth] retrying analysis (badge tap)');
      updateBadge(null, 'loading');
      run({ forceRefresh: true });
      return;
    }

    openPanelFromPage({
      asin: lastAnalysis.payload?.asin,
      result: lastAnalysis.result,
      payload: lastAnalysis.payload,
      view: 'detail',
    });
  });

  if (title.parentElement) {
    title.parentElement.insertBefore(badgeEl, title.nextSibling);
  }
  return badgeEl;
}

function updateBadge(result, phase = 'done') {
  badgeFailed =
    !result && phase !== 'loading' && phase !== 'refining' && phase !== 'waking';
  const badge = ensureBadge();
  if (!badge) return;

  const { score, band, label, icon } = displayScore(result, phase);
  const circle = badge.querySelector('.ecohealth-score-circle');
  const labelEl = badge.querySelector('.ecohealth-label');
  if (circle) {
    circle.textContent = score;
    circle.className = `ecohealth-score-circle ${band}`;
  }
  if (labelEl) labelEl.textContent = `${icon} ${label}`;
}

function setBadgeLoading() {
  updateBadge(null, 'loading');
}

// --- content-script.js ---
let selectorRegistry = null;

async function loadSelectors() {
  if (selectorRegistry) return selectorRegistry;
  const url = chrome.runtime.getURL('content/selectors/amazon-in.json');
  const res = await fetch(url);
  selectorRegistry = await res.json();
  return selectorRegistry;
}

function requestAnalysis(payload, forceRefresh = false, publish = true) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: 'ANALYZE_PRODUCT', payload, forceRefresh, publish },
      (response) => {
        if (chrome.runtime.lastError) {
          console.warn('[EcoHealth]', chrome.runtime.lastError.message);
          resolve(null);
          return;
        }
        if (!response?.ok) {
          console.warn('[EcoHealth]', response?.error);
          resolve(null);
          return;
        }
        resolve(response?.result ?? null);
      }
    );
  });
}

function stripImagesForQuickAnalyze(payload) {
  return {
    ...payload,
    productImages: undefined,
    productImageBuffers: undefined,
    productImageClarity: undefined,
    skipImageOcr: true,
    autoNutritionOcr: false,
  };
}

function isGoodEnoughResult(result) {
  if (!result) return false;
  if (result.health?.insufficientData) return false;
  if (result.enrichment?.nutritionSource === 'label_ocr') return true;
  // Sparse OFF matches must still run pack-image OCR — do not treat offMatched alone as done.
  // Neither is a match by name: no barcode vouches for it, so the pack's own
  // label is read too (the server keeps the match when the read falls short).
  if (
    (result.enrichment?.nutritionSource === 'open_food_facts' || result.enrichment?.offMatched) &&
    result.enrichment?.nutritionComplete &&
    result.enrichment?.offMatchedBy !== 'name'
  ) {
    return true;
  }
  return false;
}

/** Higher = more trustworthy nutrition source. */
function resultNutritionQuality(result) {
  if (!result) return 0;
  if (!hasReliableScoreData(result)) return 0;
  const src = result.enrichment?.nutritionSource;
  if (src === 'label_ocr') return 4 + Math.min(3, result.enrichment?.parsedNutrition?.fieldCount || 0);
  if (src === 'open_food_facts') return 4;
  if (src === 'pack_label_partial') return 3;
  if (src === 'produce_db' || src === 'usda') return 3;
  if (result.enrichment?.nutritionInferred || result.health?.estimated) return 1;
  return 0;
}

/** True when gallery re-analysis should replace the current badge result. */
function shouldAcceptGalleryReanalysis(prev, next) {
  if (!next) return false;
  if (!prev) return true;

  const prevReliable = hasReliableScoreData(prev);
  const nextReliable = hasReliableScoreData(next);
  if (prevReliable && !nextReliable) return false;
  // Limited-data / empty scores: always take the fresh selected-image attempt.
  if (!prevReliable) return true;

  const prevQ = resultNutritionQuality(prev);
  const nextQ = resultNutritionQuality(next);
  if (nextQ > prevQ) return true;
  if (nextQ < prevQ) return false;

  const prevFields = prev.enrichment?.parsedNutrition?.fieldCount || 0;
  const nextFields = next.enrichment?.parsedNutrition?.fieldCount || 0;
  if (nextFields > prevFields) return true;
  if (nextFields < prevFields) return false;

  const prevScore = prev.health?.total ?? 0;
  const nextScore = next.health?.total ?? 0;
  return nextReliable && nextScore > prevScore;
}

/** Skip gallery re-OCR when the selected thumb is clearly not a label slide. */
function isGalleryImageWorthReocr(url, alt) {
  if (isNutritionGalleryImage(alt, url)) return true;
  if (scoreGalleryImage(alt, url) >= 18) return true;
  const id = amazonImageId(url || '');
  if (!id) return false;
  const idx = (lastAnalysis.payload?.productImages || []).find(
    (img) => amazonImageId(img.url) === id
  )?.galleryIndex;
  // Later gallery thumbs (nutrition infographic, barcode) — not hero front/lifestyle.
  return idx != null && idx >= 3;
}

async function requestAnalysisWithRetry(payload, forceRefresh = false) {
  let result = await requestAnalysis(payload, forceRefresh);
  if (!result) {
    await new Promise((r) => setTimeout(r, 2500));
    result = await requestAnalysis(payload, true);
  }
  return result;
}

/**
 * Read the pack photos on this device (the service worker's on-device OCR:
 * PaddleOCR on WebGPU), so the server parses their text instead of reading the
 * uploads itself. Null where this device can't (no WebGPU with fp16 shaders)
 * or the read fails: the server then reads the label from the uploads, as before.
 * @param {Array<{ base64?: string, mimeType?: string, url?: string, imageRole?: string }> | undefined} buffers
 */
async function readLabelsOnDevice(buffers) {
  // Full frames only: the crops and barcode slides are for the server's
  // Tesseract and barcode passes.
  /** @type {Map<string, object>} what the server orders and weighs the photos by */
  const hints = new Map();
  const photos = [];
  for (const b of buffers || []) {
    if (!b?.base64 || b.imageRole === 'barcode' || (b.url || '').includes('#')) continue;
    const id = amazonImageId(b.url || '');
    if (!id || hints.has(id)) continue;
    hints.set(id, {
      imageRole: b.imageRole || null,
      labelImage: Boolean(b.nutritionImage || b.barcodeImage),
      preferInvert: Boolean(b.preferInvert),
      triageScore: b.triageScore || 0,
    });
    photos.push({ id, base64: b.base64, mimeType: b.mimeType || 'image/jpeg' });
  }
  if (!photos.length) return null;
  const started = Date.now();
  const answer = await sendRuntimeMessage({ type: 'READ_LABELS_ON_DEVICE', photos });
  if (!answer?.ok) {
    console.info('[EcoHealth] label not read on this device:', answer?.reason || 'no answer', '— the server reads it');
    return null;
  }
  const read = answer.photos.filter((p) => !p.error);
  console.info('[EcoHealth] label photos read on this device:', read.length, `in ${Date.now() - started} ms`);
  if (!read.length) return null;
  return {
    engine: answer.engine,
    photos: read.map((p) => ({ imageId: p.id, ...hints.get(p.id), width: p.width, height: p.height, lines: p.lines })),
  };
}

/** Longest a product page waits for its pack-label read. */
const DEEP_ANALYSIS_MAX_MS = 6 * 60_000;

/**
 * Pack-image OCR runs as a server job that is polled, so a slow host finishes
 * reading the label instead of being cut off at the request timeout (which
 * left "insufficient data").
 * @param {object} payload
 * @param {{ publish?: boolean }} [opts] publish: false keeps it provisional
 */
async function requestDeepAnalysis(payload, opts = {}) {
  const publish = opts.publish !== false;
  const submitted = await sendRuntimeMessage({ type: 'SUBMIT_DEEP_ANALYSIS', payload, publish });
  if (submitted?.unsupported) {
    // Backend without jobs: one request, within the old time limit.
    return Promise.race([
      requestAnalysis(payload, true, publish),
      new Promise((resolve) => setTimeout(() => resolve(null), 28_000)),
    ]);
  }
  if (submitted?.busy) console.warn('[EcoHealth] server busy reading other labels — keeping page-only result');
  if (!submitted?.ok || !submitted.job) return null;

  const meta = { asin: payload.asin, title: payload.title, url: payload.url };
  const deadline = Date.now() + DEEP_ANALYSIS_MAX_MS;
  let job = submitted.job;
  let delay = 2000;
  while (job.status === 'queued' || job.status === 'running') {
    // Navigated to another product: the badge no longer shows this one.
    if (Date.now() > deadline || extractAsin() !== payload.asin) return null;
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(5000, delay + 500);
    const polled = await sendRuntimeMessage({ type: 'POLL_DEEP_ANALYSIS', jobId: job.jobId, meta, publish });
    if (!polled?.ok || !polled.job) return null;
    job = polled.job;
  }
  if (job.status !== 'done') console.warn('[EcoHealth] label read failed:', job.error);
  return job.status === 'done' ? job.result : null;
}

async function run(options = {}) {
  if (analysisRunning) {
    console.info('[EcoHealth] analysis already running — skipping duplicate run');
    return;
  }
  analysisRunning = true;
  const forceRefresh = options.forceRefresh === true;
  try {
    await runAnalysis(forceRefresh);
  } catch (e) {
    console.warn('[EcoHealth] analysis run failed', e);
    // Never leave the badge spinning — fall back to a tappable retry state.
    updateBadge(lastAnalysis.result || null, lastAnalysis.result ? 'done' : 'failed');
  } finally {
    analysisRunning = false;
  }
}

async function runAnalysis(forceRefresh) {
  setBadgeLoading();
  const initialBadge = ensureBadge();
  if (!initialBadge) {
    // Some Amazon layouts render title late; retry briefly before giving up.
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      const badge = ensureBadge();
      if (badge || attempts >= 40) clearInterval(timer);
    }, 250);
  }

  // Wake the (free-tier) backend once and reflect cold-start in the badge so the
  // user sees "Waking up server…" instead of a stuck "Analyzing…".
  try {
    updateBadge(null, 'waking');
    await chrome.runtime.sendMessage({ type: 'WAKE_BACKEND' });
  } catch {
    /* wake is best-effort */
  }
  updateBadge(null, 'loading');

  let selectors;
  try {
    selectors = await loadSelectors();
  } catch (e) {
    console.warn('[EcoHealth] failed to load selectors', e);
    updateBadge(null, 'failed');
    return;
  }

  const payload = buildPayload(selectors);
  if (!payload) {
    console.warn('[EcoHealth] Could not extract ASIN');
    updateBadge(null, 'failed');
    return;
  }

  console.info('[EcoHealth] images sent:', payload.productImages?.length ?? 0);
  const fetchOcrImages = shouldFetchImagesForOcr(payload);
  if (!fetchOcrImages) {
    console.info('[EcoHealth] skipping gallery OCR for non-food listing');
  }

  // Gallery triage downloads and inspects every gallery image (~10 s); only
  // the label read and the pack-barcode lookup need it, so the page-text score
  // goes first instead of waiting behind it.
  const triagePromise =
    fetchOcrImages && (payload.productImages || []).length
      ? triageGalleryImages(payload.productImages || []).catch((e) => {
          console.warn('[EcoHealth] gallery triage failed', e);
          return undefined;
        })
      : null;

  const richPageData =
    payload.rawHints?.hasNutrition &&
    payload.rawHints?.hasIngredients &&
    payload.nutrition &&
    Object.keys(payload.nutrition).filter((k) => k !== 'per' && payload.nutrition[k] != null).length >= 4;
  if (richPageData) {
    console.info('[EcoHealth] page already has nutrition + ingredients — skipping gallery OCR');
  }
  // Start the on-device label reader while the page-text score and the gallery
  // triage run, so it's ready when the label photos are.
  if (fetchOcrImages && !richPageData) sendRuntimeMessage({ type: 'OCR_WARMUP' });
  // Phase 1: page text + Amazon barcode → Open Food Facts (no image upload).
  let result = await requestAnalysisWithRetry(
    stripImagesForQuickAnalyze(payload),
    forceRefresh
  );
  if (result?._fromExtensionCache) {
    console.info(
      '[EcoHealth] extension cache hit — reusing prior analysis for',
      payload.asin,
      `(${result.enrichment?.nutritionSource || 'unknown'}, score ${result.health?.total ?? '—'}). ` +
        'Reload the extension or clear site data to force a fresh OCR run.'
    );
  }
  if (result?.enrichment?.offMatched) {
    console.info('[EcoHealth] OFF hit (page barcode):', result.enrichment.barcode);
  }
  if (result) {
    lastAnalysis = { result, payload };
    updateBadge(result, fetchOcrImages && !richPageData && !isGoodEnoughResult(result) ? 'refining' : 'done');
  }

  /** @type {Array<object> | undefined} */
  const triageResults = triagePromise ? await triagePromise : undefined;
  const clientBc = triageResults ? await detectClientBarcodeFromTriage(triageResults) : null;
  if (clientBc) {
    payload.clientDetectedBarcode = clientBc;
    if (!payload.barcode) payload.barcode = clientBc;
    // A pack barcode can complete the score from Open Food Facts, without OCR.
    if (!isGoodEnoughResult(result)) {
      result = (await requestAnalysis(stripImagesForQuickAnalyze(payload), false)) || result;
    }
  }

  const phase1Result = result;
  lastAnalysis = { result: phase1Result, payload };

  const needsImagePass =
    fetchOcrImages && !richPageData && !isGoodEnoughResult(result);

  if (!needsImagePass && result && !result._fromExtensionCache) {
    console.info('[EcoHealth] skipping image OCR — phase 1 result already usable');
  }
  if (!needsImagePass && result?._fromExtensionCache) {
    console.info('[EcoHealth] skipping image OCR — cached result already has a usable score');
  }


  if (phase1Result) {
    updateBadge(phase1Result, needsImagePass ? 'refining' : 'done');
  }

  if (needsImagePass) {
    try {
      payload.autoNutritionOcr = true;
      payload.skipImageOcr = false;
      payload.productImageBuffers = await fetchImagesForOcr(
        payload.productImages || [],
        payload.selectedImageUrl,
        {
          autoNutrition: true,
          triageResults,
          clientBarcodeFound: Boolean(payload.clientDetectedBarcode),
        }
      );
      payload.productImageClarity = (payload.productImageBuffers || []).map((b) => ({
        imageId: amazonImageId(b.url),
        url: b.url,
        ...b.clarity,
      }));
      console.info('[EcoHealth] OCR buffers loaded:', payload.productImageBuffers?.length ?? 0);
      if (payload.productImageBuffers?.length) {
        console.info(
          '[EcoHealth] OCR image ids:',
          payload.productImageBuffers.map((b) => amazonImageId(b.url)).filter(Boolean).join(', ')
        );
      }
      const onDevice = await readLabelsOnDevice(payload.productImageBuffers);
      if (onDevice) payload.browserLabelReads = onDevice;
      // A manual retry also makes the server re-read the label.
      if (forceRefresh) payload.forceRefresh = true;
      const phase2Result = await requestDeepAnalysis(payload);
      delete payload.forceRefresh;
      if (phase2Result) {
        result = phase2Result;
        if (result?.enrichment?.offMatched) {
          console.info('[EcoHealth] OFF hit (pack barcode):', result.enrichment.barcode);
        }
        if (
          payload.productImageBuffers?.length &&
          (!result?.enrichment?.nutritionSource || result.enrichment.nutritionSource === 'none')
        ) {
          console.warn(
            '[EcoHealth] OCR ran on',
            payload.productImageBuffers.length,
            'buffers but nutrition still none — check backend OCR / crops'
          );
        }
      } else {
        console.warn('[EcoHealth] label read did not finish — keeping page-only result');
        result = phase1Result;
      }
    } catch (e) {
      console.warn('[EcoHealth] image pass failed', e);
      result = phase1Result;
    }
  }

  lastAnalysis = { result, payload };
  updateBadge(result, result ? 'done' : 'failed');
  if (result?.enrichment) {
    console.info(
      '[EcoHealth] nutrition:',
      result.enrichment.nutritionSource,
      result.enrichment.parsedNutrition || ''
    );
    if (result.enrichment.bestNutritionImageId) {
      console.info('[EcoHealth] best label image:', result.enrichment.bestNutritionImageId);
    }
  }
  if (result?.variants?.length) {
    console.info('[EcoHealth] variants:', result.variants.map((v) => `${v.name}=${v.health?.total}`).join(', '));
  }

  startLandingImageWatcher(selectors);
  galleryWatcherLastImageId = amazonImageId(getActiveGalleryImageUrl()) || galleryWatcherLastImageId;
  galleryWatcherCooldownUntil = Date.now() + 3000;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'ANALYSIS_UPDATED' && msg.asin === lastAnalysis.payload?.asin) {
    lastAnalysis.result = msg.result;
    updateBadge(msg.result);
  }
  if (msg.type === 'FORCE_REFRESH_ANALYSIS' && isProductPage()) {
    console.info('[EcoHealth] panel refresh — re-analyzing from scratch (bypass cache)');
    updateBadge(null, 'loading');
    run({ forceRefresh: true });
    sendResponse?.({ ok: true });
    return true;
  }
});

let landingWatcherStarted = false;
/** @type {string} */
let galleryWatcherLastImageId = '';
/** Ignore landing-image churn right after the main auto-analysis pass. */
let galleryWatcherCooldownUntil = 0;

/**
 * Re-analyze when user selects another gallery image (e.g. nutrition table slide).
 * Uses document-level delegation so Amazon lightbox thumbs (created later) still fire.
 * @param {object} selectors
 */
function startLandingImageWatcher(selectors) {
  if (landingWatcherStarted) return;
  const landing = document.querySelector('#landingImage, #imgBlkFront');
  if (!landing) return;
  landingWatcherStarted = true;

  let debounceTimer = null;
  /** @type {string | null} */
  let pendingThumbUrl = null;

  const scheduleReanalyze = (reason = 'change') => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      if (analysisRunning) {
        console.info('[EcoHealth] gallery change ignored — main analysis still running');
        return;
      }
      if (Date.now() < galleryWatcherCooldownUntil) {
        console.info('[EcoHealth] gallery change ignored — post-analysis cooldown');
        return;
      }
      const rawUrl = pendingThumbUrl || getActiveGalleryImageUrl();
      pendingThumbUrl = null;
      const url = toFullResAmazonImageUrl(rawUrl);
      const id = amazonImageId(url) || '';
      if (!url || !id) {
        console.info('[EcoHealth] gallery change ignored — no image URL resolved', reason);
        return;
      }
      if (id === galleryWatcherLastImageId) {
        // Still re-run when the current result is unusable (Limited data) so the
        // user can force OCR of a label thumb they already have selected.
        if (hasReliableScoreData(lastAnalysis.result)) {
          console.info('[EcoHealth] gallery change ignored — same image already analyzed:', id);
          return;
        }
      }

      const alt =
        document.querySelector('#landingImage, #imgBlkFront, #ivLargeImage img')?.getAttribute('alt') ||
        '';
      if (
        !isGalleryImageWorthReocr(url, alt) &&
        hasReliableScoreData(lastAnalysis.result) &&
        lastAnalysis.result?.enrichment?.nutritionSource === 'label_ocr'
      ) {
        console.info(
          '[EcoHealth] gallery change ignored — keeping label OCR (non-label thumb):',
          id
        );
        galleryWatcherLastImageId = id;
        return;
      }

      galleryWatcherLastImageId = id;
      console.info('[EcoHealth] gallery image selected — re-analyzing:', id, `(${reason})`);

      const freshPayload = buildPayload(selectors);
      if (!freshPayload) return;

      freshPayload.selectedImageUrl = url;

      if (freshPayload.productImages?.length || url) {
        freshPayload.productImageBuffers = await fetchImagesForOcr(
          freshPayload.productImages || [],
          url,
          { selectedOnly: true }
        );
        freshPayload.productImageClarity = (freshPayload.productImageBuffers || []).map(
          (b) => ({
            imageId: amazonImageId(b.url),
            url: b.url,
            ...b.clarity,
          })
        );
        freshPayload.ocrSelectedOnly = true;
        console.info(
          '[EcoHealth] OCR selected image only:',
          id,
          'buffers',
          freshPayload.productImageBuffers?.length ?? 0
        );
        const onDevice = await readLabelsOnDevice(freshPayload.productImageBuffers);
        if (onDevice) freshPayload.browserLabelReads = onDevice;
      }

      // Provisional: don't overwrite the panel until the quality guard accepts it.
      const result = await requestDeepAnalysis(freshPayload, { publish: false });
      if (result) {
        if (!shouldAcceptGalleryReanalysis(lastAnalysis.result, result)) {
          console.info(
            '[EcoHealth] keeping existing result — gallery re-analyze did not improve',
            {
              kept: lastAnalysis.result?.enrichment?.nutritionSource,
              new: result.enrichment?.nutritionSource,
              keptScore: lastAnalysis.result?.health?.total,
              newScore: result.health?.total,
            }
          );
          return;
        }
        lastAnalysis = { result, payload: freshPayload };
        updateBadge(result);
        chrome.runtime
          .sendMessage({
            type: 'PUBLISH_ANALYSIS_RESULT',
            asin: freshPayload.asin,
            result,
            payload: freshPayload,
          })
          .catch(() => {});
        galleryWatcherLastImageId = id;
        if (
          freshPayload.ocrSelectedOnly &&
          result.enrichment?.labelTableDetected === false &&
          result.enrichment?.nutritionSource !== 'label_ocr'
        ) {
          console.warn(
            '[EcoHealth] Could not parse nutrition from image',
            id,
            '— OCR ran but the table was not readable. Try the zoomed nutrition slide if available.'
          );
        }
        if (result.enrichment) {
          console.info(
            '[EcoHealth] nutrition (re-analyze):',
            result.enrichment.nutritionSource,
            result.enrichment.parsedNutrition || '',
            `(images OCR: ${result.enrichment.ocrImageCount ?? 0})`
          );
          if (result.enrichment.bestNutritionImageId) {
            console.info('[EcoHealth] best label image:', result.enrichment.bestNutritionImageId);
          }
        }
      }
    }, 800);
  };

  const observer = new MutationObserver(() => scheduleReanalyze('landing-mutation'));
  observer.observe(landing, {
    attributes: true,
    attributeFilter: ['src', 'data-old-hires', 'data-a-dynamic-image'],
  });

  // Watch for lightbox/immersive viewer appearing later and observe its large image.
  const bodyObserver = new MutationObserver(() => {
    const ivLarge = document.querySelector(
      '#ivLargeImage img, #landingImage, .ivLargeImage img, #main-image'
    );
    if (ivLarge && !ivLarge.dataset.ecohealthObserved) {
      ivLarge.dataset.ecohealthObserved = '1';
      observer.observe(ivLarge, {
        attributes: true,
        attributeFilter: ['src', 'data-old-hires', 'data-a-dynamic-image'],
      });
    }
  });
  if (document.body) {
    bodyObserver.observe(document.body, { childList: true, subtree: true });
  }

  // Event delegation: lightbox thumbs are created after page load.
  document.addEventListener(
    'click',
    (ev) => {
      const t = /** @type {Element | null} */ (ev.target instanceof Element ? ev.target : null);
      if (!t) return;
      const thumbHost = t.closest(
        [
          '#altImages',
          '#altImages li',
          '#altImages .imageThumbnail',
          '#altImages .a-button-thumbnail',
          '.imageThumbnail',
          '#ivThumbs',
          '#ivThumbs .imageThumb',
          '#ivThumbs .ivThumb',
          '.ivThumb',
          '#ivImages li',
          '#imageBlockThumbs li',
          '#imageBlockThumbs',
          '[data-csa-c-action="image-block-thumbnail"]',
          '#imageBlock .imageThumbnail',
          '#main-image-container .item',
        ].join(', ')
      );
      if (!thumbHost) return;

      // Clicks on "+N" / expander still count — landing image updates thereafter.
      const thumbImg =
        t.tagName === 'IMG' ? /** @type {HTMLImageElement} */ (t) : thumbHost.querySelector('img');
      if (thumbImg) {
        pendingThumbUrl = resolveAmazonImageUrl(thumbImg) || null;
      } else {
        pendingThumbUrl = null;
      }
      console.info(
        '[EcoHealth] gallery thumb click:',
        amazonImageId(pendingThumbUrl || '') || pendingThumbUrl?.slice(-40) || 'unknown',
        thumbHost.id || thumbHost.className?.toString?.().slice(0, 40) || ''
      );
      setTimeout(() => scheduleReanalyze('thumb-click'), 400);
    },
    true
  );
}

// --- listing.js ---
/**
 * Listing pages (search results, category grids): every product card on screen
 * gets a score, so products can be compared without opening each one. Cards
 * whose title the backend's Open Food Facts index recognises score from the
 * title alone; for the rest, the product page is fetched in the background and
 * scored from its text (ingredients, category, materials) by the backend's
 * batch route. Pack images are only read (OCR) for a product page the user
 * opens.
 */
const LISTING_CARD_SELECTOR =
  'div[data-component-type="s-search-result"][data-asin], div.s-result-item[data-asin]';
const LISTING_PAGE_PATH = /^\/(?:s|b|gp\/browse|gp\/bestsellers|gp\/new-releases)(?:\/|$)/;
const LISTING_FETCH_CONCURRENCY = 4;
/**
 * Everything the scorer reads (crumbs, title, bullets, important information,
 * product details) sits above the reviews; stopping the download there skips
 * about a third of a 2 MB product page.
 */
const LISTING_PAGE_STOP_MARKER = 'id="customerReviews"';
const LISTING_BATCH_SIZE = 8;
const LISTING_BATCH_DELAY_MS = 300;
/** Card titles matched per request (the batch route's limit). */
const LISTING_MATCH_BATCH_SIZE = 24;
/**
 * Cards wait this long for their title match before their product page loads
 * anyway (a sleeping backend can take a minute to answer); a later answer
 * still spares the pages not loaded yet.
 */
const LISTING_MATCH_WAIT_MS = 3000;
/** Pause background page loads this long after Amazon answers with a robot check. */
const LISTING_THROTTLE_BACKOFF_MS = 5 * 60_000;
// When a whole batch fails (server unreachable), its cards wait and are sent
// again after each of these delays before they show "Tap to retry".
const LISTING_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];

class ListingThrottledError extends Error {}

/**
 * @typedef {{
 *   asin: string,
 *   els: Set<Element>,
 *   title: string,
 *   brand: string,
 *   thumb: string,
 *   url: string,
 *   state: 'new' | 'matching' | 'waiting' | 'queued' | 'paused' | 'scoring' | 'done' | 'failed',
 *   result?: object | null,
 *   failure?: 'server' | 'product',
 *   payload?: object,
 * }} ListingCard
 */

const listing = {
  /** @type {Map<string, ListingCard>} */
  cards: new Map(),
  /** @type {ListingCard[]} cards waiting for their product page */
  fetchQueue: [],
  activeFetches: 0,
  /** @type {object[]} payloads waiting to be sent as a batch */
  pending: [],
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  batchTimer: undefined,
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  summaryTimer: undefined,
  pausedUntil: 0,
  /** @type {IntersectionObserver | null} cards are fetched once near the viewport */
  visibility: null,
  started: false,
  /** Last summary sent to the panel. */
  lastSummary: '',
  /** @type {Promise<boolean> | null} wake ping to the scoring server in flight */
  wake: null,
  /** True while a slow wake is on, so waiting badges say why. */
  waking: false,
  /** @type {object[]} payloads held back while the server can't be reached */
  retryPayloads: [],
  /** Index into LISTING_RETRY_DELAYS_MS for the next retry. */
  retryAttempt: 0,
  /** @type {ReturnType<typeof setTimeout> | undefined} set while a retry waits */
  retryTimer: undefined,
  /**
   * True once the extension was reloaded or updated under this page: this
   * script can't reach it any more, so scoring stops until the page reloads.
   */
  disconnected: false,
};

const LISTING_WAKE_NOTICE_MS = 1500;

/**
 * Make sure the scoring server is up before sending it cards. The free server
 * sleeps when idle and takes up to a minute to start; requests sent meanwhile
 * fail. The service worker skips the ping when the server answered in the
 * last minute, so this is cheap to call before every request.
 * @returns {Promise<boolean | null>} true when the server answered, false when
 *   it kept not answering until the wake gave up, null when the service worker
 *   didn't answer at all
 */
function wakeListingServer() {
  if (listing.wake) return listing.wake;
  // A warm server answers at once: only say "waking" when it doesn't.
  const notice = setTimeout(() => setListingWaking(true), LISTING_WAKE_NOTICE_MS);
  listing.wake = sendRuntimeMessage({ type: 'WAKE_BACKEND' }).then((response) => {
    clearTimeout(notice);
    listing.wake = null;
    setListingWaking(false);
    return response ? response.ok === true : null;
  });
  return listing.wake;
}

/** @param {boolean} waking */
function setListingWaking(waking) {
  if (listing.waking === waking) return;
  listing.waking = waking;
  rerenderListingCards('matching', 'scoring');
}

/** @param {...ListingCard['state']} states */
function rerenderListingCards(...states) {
  for (const card of listing.cards.values()) {
    if (states.includes(card.state)) renderListingCard(card);
  }
}

/**
 * Resolves null when there's no answer. Notices when the extension was
 * reloaded or updated under this page.
 * @param {object} message
 */
function sendRuntimeMessage(message) {
  return new Promise((resolve) => {
    if (listingDisconnected()) {
      resolve(null);
      return;
    }
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error && (isContextInvalidated(error) || !extensionConnected())) onExtensionDisconnected();
        resolve(error ? null : response ?? null);
      });
    } catch (err) {
      if (isContextInvalidated(err) || !extensionConnected()) onExtensionDisconnected();
      resolve(null);
    }
  });
}

/**
 * False once the extension was reloaded or updated: this content script is
 * left behind (orphaned) and every chrome.runtime call fails until the page
 * reloads and gets the new one.
 */
function extensionConnected() {
  try {
    return Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

/** @param {unknown} err */
function isContextInvalidated(err) {
  return /context invalidated/i.test(String(/** @type {Error} */ (err)?.message ?? err));
}

/** True once the extension connection is lost; checks for it when not yet seen. */
function listingDisconnected() {
  if (!listing.disconnected && !extensionConnected()) onExtensionDisconnected();
  return listing.disconnected;
}

/** Stop all scoring work and ask for a page reload on every card not yet scored. */
function onExtensionDisconnected() {
  if (listing.disconnected) return;
  listing.disconnected = true;
  console.info('[EcoHealth] the extension was reloaded or updated — reload this page to score products');
  clearTimeout(listing.batchTimer);
  clearTimeout(listing.retryTimer);
  listing.retryTimer = undefined;
  listing.pending.length = 0;
  listing.retryPayloads.length = 0;
  listing.fetchQueue.length = 0;
  for (const card of listing.cards.values()) renderListingCard(card);
}

function startListingMode() {
  if (!document.querySelector(LISTING_CARD_SELECTOR) && !LISTING_PAGE_PATH.test(location.pathname)) {
    console.info('[EcoHealth] skipped — no product listing on', location.pathname);
    return;
  }
  if (!listing.started) {
    listing.started = true;
    console.info('[EcoHealth] listing mode — scoring product cards on screen');
    listing.visibility = new IntersectionObserver(onListingCardsVisible, { rootMargin: '300px 0px' });
    // Results re-render in place (filters, sort, infinite scroll).
    let scanTimer;
    new MutationObserver(() => {
      clearTimeout(scanTimer);
      scanTimer = setTimeout(scanListing, 400);
    }).observe(document.body, { childList: true, subtree: true });
    // A product page opened from here may have read its pack label since:
    // Back restores this page as it was (back-forward cache), another tab
    // leaves it open, so look again when it is shown and when a result lands.
    // Coming back to the tab is also when a reloaded extension is noticed
    // (sendRuntimeMessage checks), so the cards ask for a reload at once.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshListingFromProductPages();
    });
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) refreshListingFromProductPages();
    });
    chrome.storage?.onChanged?.addListener((changes, area) => {
      const productResult = Object.keys(changes).some((k) => k.startsWith('analysis:') && !k.endsWith(':index'));
      if (area === 'local' && productResult) refreshListingFromProductPages();
    });
  }
  scanListing();
}

function scanListing() {
  /** @type {ListingCard[]} */
  const discovered = [];
  for (const card of listing.cards.values()) {
    for (const el of card.els) {
      if (el.isConnected) continue;
      card.els.delete(el);
      listing.visibility?.unobserve(el);
    }
  }
  for (const el of document.querySelectorAll(LISTING_CARD_SELECTOR)) {
    const asin = (el.getAttribute('data-asin') || '').toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(asin)) continue;
    let card = listing.cards.get(asin);
    if (!card) {
      card = {
        asin,
        els: new Set(),
        title: listingCardTitle(el),
        brand: listingCardBrand(el),
        thumb: listingCardThumb(el),
        url: listingCardUrl(el, asin),
        state: 'new',
      };
      listing.cards.set(asin, card);
      discovered.push(card);
    }
    if (card.els.has(el)) continue;
    card.els.add(el);
    if (card.state === 'waiting') listing.visibility?.observe(el);
    renderListingCard(card);
  }
  if (discovered.length) loadStoredListingResults(discovered);
  scheduleListingSummary();
}

/** @param {Element} el */
function listingCardTitle(el) {
  // Grid cards put the brand and the product name in separate headings.
  const headings = [...el.querySelectorAll('h2')].map((h) => normalizeText(h.textContent));
  const title = headings.sort((a, b) => b.length - a.length)[0] || el.querySelector('img.s-image')?.getAttribute('alt') || '';
  return normalizeText(title).slice(0, 200);
}

/**
 * The brand line grid cards show above the product name, if any.
 * @param {Element} el
 */
function listingCardBrand(el) {
  const headings = [...el.querySelectorAll('h2')].map((h) => normalizeText(h.textContent)).filter(Boolean);
  if (headings.length < 2) return '';
  const brand = headings.sort((a, b) => a.length - b.length)[0];
  return brand.length <= 40 ? brand : '';
}

/** @param {Element} el */
function listingCardThumb(el) {
  const img = el.querySelector('img.s-image');
  return img?.currentSrc || img?.getAttribute('src') || '';
}

/**
 * The card's product page, keeping the variant (th/psc) and Amazon Fresh
 * (almBrandId/fpw) parameters the card links with; sponsored cards link
 * through /sspa/click?url=….
 * @param {Element} el
 * @param {string} asin
 */
function listingCardUrl(el, asin) {
  const url = new URL(`/dp/${asin}`, location.origin);
  try {
    const href = new URL(el.querySelector(`a[href*="${asin}"]`)?.getAttribute('href') || '', location.origin);
    const inner = href.searchParams.get('url');
    const target = inner ? new URL(inner, location.origin) : href;
    for (const param of ['th', 'psc', 'almBrandId', 'fpw']) {
      const value = target.searchParams.get(param);
      if (value) url.searchParams.set(param, value);
    }
  } catch {
    /* plain /dp/ URL */
  }
  return url.href;
}

/**
 * Cards scored before (here or on their product page) render at once.
 * @param {ListingCard[]} cards
 */
async function loadStoredListingResults(cards) {
  const response = await sendRuntimeMessage({
    type: 'GET_LISTING_CACHE',
    asins: cards.map((c) => c.asin),
  });
  const stored = response?.results || {};
  /** @type {ListingCard[]} */
  const unscored = [];
  for (const card of cards) {
    if (card.state === 'done') continue;
    if (stored[card.asin]) {
      card.result = stored[card.asin];
      card.state = 'done';
      renderListingCard(card);
    } else {
      unscored.push(card);
    }
  }
  if (unscored.length) matchListingTitles(unscored);
  scheduleListingSummary();
}

/**
 * Score cards from their title alone where the backend's Open Food Facts index
 * recognises it; the others load their product page once near the screen.
 * @param {ListingCard[]} cards
 */
function matchListingTitles(cards) {
  for (const card of cards) {
    card.state = 'matching';
    renderListingCard(card);
  }
  const release = () => {
    for (const card of cards) {
      if (card.state !== 'matching') continue;
      card.state = 'waiting';
      for (const el of card.els) listing.visibility?.observe(el);
    }
  };
  const timer = setTimeout(release, LISTING_MATCH_WAIT_MS);
  const requests = [];
  for (let i = 0; i < cards.length; i += LISTING_MATCH_BATCH_SIZE) {
    const payloads = cards.slice(i, i + LISTING_MATCH_BATCH_SIZE).map((card) => ({
      retailer: 'amazon_in',
      asin: card.asin,
      url: card.url,
      title: card.title,
      brand: card.brand || undefined,
    }));
    // A failed match only costs time: the cards go on to be read from their pages.
    const request = wakeListingServer()
      .then((awake) => (awake ? sendRuntimeMessage({ type: 'ANALYZE_BATCH', payloads, matchOnly: true }) : null))
      .then((response) => {
        for (const { asin, result } of response?.results || []) {
          const card = listing.cards.get(asin);
          if (!result || !card || !['matching', 'waiting', 'queued', 'paused'].includes(card.state)) continue;
          settleListingCard(card, result);
        }
        scheduleListingSummary();
      });
    requests.push(request);
  }
  Promise.all(requests).finally(() => {
    clearTimeout(timer);
    release();
  });
}

/**
 * A card scored from elsewhere (its title, its product page) needs no page
 * load of its own.
 * @param {ListingCard} card
 * @param {object} result
 */
function settleListingCard(card, result) {
  for (const el of card.els) listing.visibility?.unobserve(el);
  const queued = listing.fetchQueue.indexOf(card);
  if (queued !== -1) listing.fetchQueue.splice(queued, 1);
  card.result = result;
  card.state = 'done';
  renderListingCard(card);
}

/**
 * Cards whose product page has been analysed since they scored take that
 * analysis: it may have read the pack label.
 */
async function refreshListingFromProductPages() {
  const cards = [...listing.cards.values()].filter((c) => [...c.els].some((el) => el.isConnected));
  if (!cards.length) return;
  const response = await sendRuntimeMessage({ type: 'GET_LISTING_CACHE', asins: cards.map((c) => c.asin) });
  let updated = false;
  for (const card of cards) {
    const stored = response?.results?.[card.asin];
    if (stored?._source !== 'product' || stored._storedAt === card.result?._storedAt) continue;
    settleListingCard(card, stored);
    updated = true;
  }
  if (updated) scheduleListingSummary();
}

/** @param {IntersectionObserverEntry[]} entries */
function onListingCardsVisible(entries) {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const card = listing.cards.get((entry.target.getAttribute('data-asin') || '').toUpperCase());
    if (!card || card.state !== 'waiting') continue;
    for (const el of card.els) listing.visibility?.unobserve(el);
    queueListingCard(card);
  }
  pumpListingFetches();
}

/** @param {ListingCard} card */
function queueListingCard(card) {
  card.state = Date.now() < listing.pausedUntil ? 'paused' : 'queued';
  listing.fetchQueue.push(card);
  renderListingCard(card);
}

function pumpListingFetches() {
  if (Date.now() < listing.pausedUntil || listingDisconnected()) return;
  while (listing.activeFetches < LISTING_FETCH_CONCURRENCY && listing.fetchQueue.length) {
    const card = /** @type {ListingCard} */ (listing.fetchQueue.shift());
    listing.activeFetches++;
    fetchListingPayload(card)
      .then((payload) => {
        // Matched by its title while the page loaded.
        if (card.state === 'done') return;
        card.state = 'scoring';
        listing.pending.push(payload);
        scheduleListingBatch();
      })
      .catch((e) => {
        if (card.state === 'done') return;
        if (e instanceof ListingThrottledError) {
          pauseListingFetches(card);
          return;
        }
        // Reading the page needs the extension (its selector file); the
        // card already asks for a page reload.
        if (listingDisconnected()) return;
        console.warn('[EcoHealth] listing card failed', card.asin, e?.message || e);
        card.state = 'failed';
        card.failure = 'product';
        renderListingCard(card);
        scheduleListingSummary();
      })
      .finally(() => {
        listing.activeFetches--;
        pumpListingFetches();
      });
  }
}

/**
 * Read a card's product page without opening it: fetched (same origin, so the
 * shopper's region and prices apply) and parsed, never rendered or run.
 * @param {ListingCard} card
 */
async function fetchListingPayload(card) {
  const res = await fetch(card.url, { credentials: 'include' });
  if (res.status === 503 || res.status === 429) throw new ListingThrottledError();
  if (!res.ok) throw new Error(`product page HTTP ${res.status}`);
  const html = await readUntilMarker(res, LISTING_PAGE_STOP_MARKER);
  if (html.length < 100_000 && /validateCaptcha|opfcaptcha|api-services-support@amazon/i.test(html)) {
    throw new ListingThrottledError();
  }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const payload = buildPayload(await loadSelectors(), doc, res.url || card.url);
  if (!payload?.title) throw new Error('no product data on page');
  // Results map back by the card's ASIN, even if Amazon redirected to a variant.
  payload.asin = card.asin;
  return payload;
}

/**
 * Response text up to and including `marker`; the rest of the download is
 * cancelled. The whole body when the marker never appears.
 * @param {Response} res
 * @param {string} marker
 */
async function readUntilMarker(res, marker) {
  if (!res.body?.getReader) return res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let html = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const from = Math.max(0, html.length - marker.length);
    html += decoder.decode(value, { stream: true });
    if (html.indexOf(marker, from) !== -1) {
      reader.cancel().catch(() => {});
      break;
    }
  }
  return html;
}

/** @param {ListingCard} card the card whose page load was refused */
function pauseListingFetches(card) {
  if (Date.now() >= listing.pausedUntil) {
    console.warn('[EcoHealth] Amazon is limiting background page loads — pausing listing scores');
    listing.pausedUntil = Date.now() + LISTING_THROTTLE_BACKOFF_MS;
    setTimeout(() => {
      for (const c of listing.fetchQueue) c.state = 'queued';
      listing.fetchQueue.forEach(renderListingCard);
      pumpListingFetches();
    }, LISTING_THROTTLE_BACKOFF_MS);
  }
  listing.fetchQueue.unshift(card);
  for (const c of listing.fetchQueue) c.state = 'paused';
  listing.fetchQueue.forEach(renderListingCard);
}

function scheduleListingBatch() {
  clearTimeout(listing.batchTimer);
  if (listing.pending.length >= LISTING_BATCH_SIZE) flushListingBatch();
  else listing.batchTimer = setTimeout(flushListingBatch, LISTING_BATCH_DELAY_MS);
}

function flushListingBatch() {
  clearTimeout(listing.batchTimer);
  if (listingDisconnected()) {
    listing.pending.length = 0;
    return;
  }
  // While the server can't be reached, new cards wait for the next retry.
  if (listing.retryTimer) return;
  while (listing.pending.length) {
    sendListingBatch(listing.pending.splice(0, LISTING_BATCH_SIZE));
  }
}

/** @param {object[]} payloads */
async function sendListingBatch(payloads) {
  // The retry round this batch belongs to, read before any waiting: when a
  // round gives up, the count starts over for new cards, not for the rest of
  // that round.
  const attempt = listing.retryAttempt;
  const awake = await wakeListingServer();
  const response = awake ? await sendRuntimeMessage({ type: 'ANALYZE_BATCH', payloads }) : null;
  // No answer at all, or the request as a whole failed: that's the server
  // or the connection, not these products. Hold them and try again — unless
  // waiting won't help: the wake already kept trying for over a minute, or
  // the server read the request and refused it.
  if (!response?.ok) {
    // The extension went away mid-request: the cards already ask for a reload.
    if (listing.disconnected) return;
    if (awake === false || response?.retryable === false) failListingPayloads(payloads, 'server');
    else retryListingBatch(payloads, attempt);
    scheduleListingSummary();
    return;
  }
  listing.retryAttempt = 0;
  const byAsin = new Map((response.results || []).map((r) => [r.asin, r.result]));
  for (const payload of payloads) {
    const card = listing.cards.get(payload.asin);
    // Its product page was analysed while this card's page was being read.
    if (!card || card.result?._source === 'product') continue;
    card.result = byAsin.get(payload.asin) || null;
    card.state = card.result ? 'done' : 'failed';
    card.failure = card.result ? undefined : 'product';
    renderListingCard(card);
  }
  scheduleListingSummary();
}

/**
 * The server couldn't be reached: hold these cards and send them again after
 * a growing delay. After the last delay they show "Tap to retry", and the next
 * cards start the delays over.
 * @param {object[]} payloads
 * @param {number} attempt the retry round the batch was sent in
 */
function retryListingBatch(payloads, attempt) {
  const last = LISTING_RETRY_DELAYS_MS.length;
  // Also give up on a late answer from an earlier round when no delay is left.
  if (attempt >= last || (!listing.retryTimer && listing.retryAttempt >= last)) {
    console.warn('[EcoHealth] scoring server still unreachable — giving up on these cards');
    listing.retryAttempt = 0;
    failListingPayloads(payloads, 'server');
    return;
  }
  listing.retryPayloads.push(...payloads);
  if (listing.retryTimer) return;
  const delay = LISTING_RETRY_DELAYS_MS[listing.retryAttempt++];
  console.warn(`[EcoHealth] scoring server unreachable — retrying in ${delay / 1000}s`);
  listing.retryTimer = setTimeout(() => {
    listing.retryTimer = undefined;
    listing.pending.unshift(...listing.retryPayloads.splice(0));
    rerenderListingCards('scoring');
    flushListingBatch();
  }, delay);
  rerenderListingCards('scoring');
}

/**
 * @param {object[]} payloads
 * @param {'server' | 'product'} failure
 */
function failListingPayloads(payloads, failure) {
  for (const payload of payloads) {
    const card = listing.cards.get(payload.asin);
    if (!card || card.state !== 'scoring') continue;
    card.state = 'failed';
    card.failure = failure;
    // The page was read fine; a retry only needs to reach the server again.
    card.payload = failure === 'server' ? payload : undefined;
    renderListingCard(card);
  }
}

/** @param {object | null | undefined} result */
function isFoodResult(result) {
  return Boolean(result?.health) && (result.productType === 'food' || result.productType === 'ambiguous');
}

/**
 * The comparable number for a result: health for food, eco otherwise; null
 * when the data is too thin to rank.
 * @param {object | null | undefined} result
 * @returns {{ kind: 'health' | 'eco' | null, score: number | null, grade: string | null }}
 */
function comparableScore(result) {
  if (!result) return { kind: null, score: null, grade: null };
  if (isFoodResult(result)) {
    const ok = hasReliableScoreData(result);
    return { kind: 'health', score: ok ? result.health.total : null, grade: ok ? result.health.grade || null : null };
  }
  if (result.eco) {
    const ok = !result.eco.insufficientData && result.eco.total != null;
    return { kind: 'eco', score: ok ? result.eco.total : null, grade: ok ? result.eco.grade || null : null };
  }
  return { kind: null, score: null, grade: null };
}

/**
 * Where a score's nutrition came from, for the compare list.
 * @param {object | null | undefined} result
 * @returns {'label' | 'off' | 'estimate' | null}
 */
function listingDataSource(result) {
  const source = result?.enrichment?.nutritionSource;
  if (source === 'label_ocr' || source === 'pack_label_partial') return 'label';
  if (source === 'open_food_facts') return 'off';
  if (result && (result.estimated || result.health?.estimated || result.eco?.estimated)) return 'estimate';
  return null;
}

/** @param {ListingCard} card */
function listingBadgeView(card) {
  if (card.state === 'done' && card.result) {
    const shown = displayScore(card.result);
    const { grade } = comparableScore(card.result);
    const r = card.result;
    return {
      score: shown.score,
      band: shown.band,
      label: `${shown.icon} ${shown.label}${grade ? ` · ${grade}` : ''}`,
      tooltip: listing.disconnected
        ? 'EcoHealth was updated — tap to reload this page'
        : r.message || r.health?.rationale?.[0]?.text || r.eco?.rationale?.[0]?.text || 'Open for the full breakdown',
    };
  }
  if (listing.disconnected) {
    return {
      score: '↻',
      band: 'band-mid',
      label: 'Reload page to score',
      tooltip: 'EcoHealth was updated — tap to reload this page and score this product',
    };
  }
  if (card.state === 'failed') {
    return {
      score: '↻',
      band: 'band-mid',
      label: '⚠ Tap to retry',
      tooltip:
        card.failure === 'server'
          ? 'Could not reach the scoring server — tap to try again'
          : 'Could not score this product — tap to try again',
    };
  }
  if (card.state === 'paused') {
    return {
      score: '⏸',
      band: 'loading',
      label: 'Paused',
      tooltip: 'Amazon is limiting background page loads — scoring resumes in a few minutes.',
    };
  }
  if (listing.waking && (card.state === 'matching' || card.state === 'scoring')) {
    return {
      score: '…',
      band: 'loading',
      label: 'Waking server…',
      tooltip: 'The scoring server was asleep — it takes up to a minute to start.',
    };
  }
  if (listing.retryTimer && card.state === 'scoring') {
    return {
      score: '…',
      band: 'loading',
      label: 'Retrying…',
      tooltip: 'Could not reach the scoring server — trying again shortly.',
    };
  }
  return { score: '…', band: 'loading', label: 'Scoring…', tooltip: 'Reading this product’s page' };
}

/** @param {ListingCard} card */
function renderListingCard(card) {
  const view = listingBadgeView(card);
  for (const el of card.els) {
    if (!el.isConnected) continue;
    let badge = el.querySelector('.ecohealth-card-badge');
    if (!badge) {
      badge = createListingBadge(card.asin);
      const heading = el.querySelector('h2');
      const anchor = el.querySelector('[data-cy="title-recipe"]') || heading?.closest('a') || heading;
      if (anchor?.parentElement) anchor.insertAdjacentElement('afterend', badge);
      else el.prepend(badge);
    }
    const circle = badge.querySelector('.ecohealth-score-circle');
    const label = badge.querySelector('.ecohealth-card-label');
    if (circle) {
      circle.textContent = view.score;
      circle.className = `ecohealth-score-circle ${view.band}`;
    }
    if (label) label.textContent = view.label;
    badge.title = view.tooltip;
    badge.setAttribute('aria-label', `EcoHealth ${view.label}: ${view.score}. ${view.tooltip}`);
  }
}

/** @param {string} asin */
function createListingBadge(asin) {
  const badge = document.createElement('button');
  badge.type = 'button';
  badge.className = 'ecohealth-card-badge';
  badge.dataset.asin = asin;
  badge.innerHTML =
    '<span class="ecohealth-score-circle loading">…</span><span class="ecohealth-card-label">Scoring…</span>';
  badge.addEventListener('click', onListingBadgeClick);
  return badge;
}

/** @param {MouseEvent} e */
function onListingBadgeClick(e) {
  e.preventDefault();
  e.stopPropagation();
  const card = listing.cards.get(/** @type {HTMLElement} */ (e.currentTarget).dataset.asin || '');
  if (!card) return;
  // Only a fresh page gets the updated extension's script.
  if (listingDisconnected()) {
    location.reload();
    return;
  }
  if (card.state === 'failed') {
    const payload = card.payload;
    card.failure = undefined;
    card.payload = undefined;
    if (payload) {
      card.state = 'scoring';
      renderListingCard(card);
      listing.pending.push(payload);
      scheduleListingBatch();
    } else {
      queueListingCard(card);
      pumpListingFetches();
    }
    return;
  }
  if (card.state !== 'done' || !card.result) {
    openPanelFromPage({ view: 'compare' });
    return;
  }
  openPanelFromPage({
    asin: card.asin,
    result: card.result,
    payload: { asin: card.asin, title: card.title, url: card.url },
    view: 'detail',
  });
}

function scheduleListingSummary() {
  clearTimeout(listing.summaryTimer);
  listing.summaryTimer = setTimeout(publishListingSummary, 500);
}

/** Hand the cards on screen to the side panel's compare list. */
function publishListingSummary() {
  const cards = [...listing.cards.values()].filter((c) => [...c.els].some((el) => el.isConnected));
  const items = cards.map((card) => {
    const { kind, score, grade } = comparableScore(card.result);
    const r = card.result;
    return {
      asin: card.asin,
      title: card.title,
      thumb: card.thumb,
      url: card.url,
      state: card.state,
      kind,
      score,
      grade,
      estimated: Boolean(r && (r.estimated || r.health?.estimated || r.eco?.estimated)),
      source: listingDataSource(r),
    };
  });
  // Scans run after every DOM change — including this pill's own — so only
  // publish (and touch the DOM) when something changed.
  const signature = JSON.stringify([location.href, items]);
  if (signature === listing.lastSummary) return;
  listing.lastSummary = signature;
  sendRuntimeMessage({ type: 'LISTING_UPDATE', url: location.href, items });

  const scored = items.filter((i) => i.score != null).length;
  let pill = document.getElementById('ecohealth-compare-pill');
  if (!scored) {
    pill?.remove();
    return;
  }
  if (!pill) {
    pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'ecohealth-compare-pill';
    pill.addEventListener('click', (e) => {
      e.preventDefault();
      openPanelFromPage({ view: 'compare' });
    });
    document.body.appendChild(pill);
  }
  const text = `🌿 Compare ${scored} scored product${scored === 1 ? '' : 's'}`;
  if (pill.textContent !== text) pill.textContent = text;
}

/**
 * Open the side panel. The port connect keeps this inside the click's user
 * gesture, which chrome.sidePanel.open requires.
 * @param {{ asin?: string, result?: object, payload?: object, view?: 'detail' | 'compare' }} detail
 */
function openPanelFromPage(detail) {
  // The extension was reloaded or updated: the panel can't be reached from
  // this page any more, so load the page again instead of failing quietly.
  if (listingDisconnected()) {
    location.reload();
    return;
  }
  try {
    chrome.runtime.connect({ name: 'ecohealth-open-panel' });
  } catch (err) {
    console.warn('[EcoHealth] panel connect', err);
  }
  chrome.runtime.sendMessage({ type: 'OPEN_PANEL', ...detail }, (response) => {
    if (chrome.runtime.lastError) {
      console.warn('[EcoHealth] open panel:', chrome.runtime.lastError.message);
      return;
    }
    if (response && !response.ok) {
      console.warn('[EcoHealth] open panel failed:', response.error);
    }
  });
}

function startProductMode() {
  console.info('[EcoHealth] analyzing product page');
  // The panel shows this product now, not the listing this tab came from.
  listing.lastSummary = '';
  sendRuntimeMessage({ type: 'LISTING_UPDATE', url: location.href, items: [] });
  run();
}

function startSpaObserver() {
  if (!document.body) return;
  let lastUrl = location.href;
  const observer = new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      setTimeout(() => (isProductPage() ? startProductMode() : startListingMode()), 800);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

function boot() {
  if (isProductPage()) startProductMode();
  else startListingMode();
  startSpaObserver();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

/**
 * Amazon IN content script (single file — no ES modules).
 * EcoHealth Lens bundle v1.0.9
 */
console.info('[EcoHealth] script injected on', location.href);

function isProductPage() {
  return /\/(?:dp\/|gp\/product\/)/i.test(location.pathname);
}

// --- extractors/amazon-in.js ---
const ASIN_REGEX = /(?:\/dp\/|\/gp\/product\/)([A-Z0-9]{10})/i;

function queryFirst(selectors) {
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function normalizeText(text) {
  return (text || '').replace(/\s+/g, ' ').trim();
}

function extractAsin() {
  const match = window.location.pathname.match(ASIN_REGEX);
  if (match) return match[1].toUpperCase();
  const meta = document.querySelector('input[name="ASIN"], #ASIN');
  if (meta && 'value' in meta) return String(meta.value).toUpperCase();
  return '';
}

function findTitleElement(selectors) {
  return queryFirst(
    selectors.title || [
      '#productTitle',
      '#title',
      '#productTitle_feature_div h1',
      '#titleSection h1',
      '#centerCol h1',
      'h1.a-size-large',
    ]
  );
}

function extractTitle(selectors) {
  const el = findTitleElement(selectors);
  return el ? normalizeText(el.textContent) : '';
}

function extractCategory(selectors) {
  const root = queryFirst(selectors.breadcrumbs || ['#wayfinding-breadcrumbs_feature_div']);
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

function extractBarcode(selectors) {
  const containers = [
    ...(selectors.detailBullets || []),
    ...(selectors.techSpec || []),
    ...(selectors.productDetails || []),
  ];
  let blob = '';
  for (const sel of containers) {
    document.querySelectorAll(sel).forEach((el) => {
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

function extractIngredients(selectors) {
  const parts = [];
  const info = queryFirst(selectors.importantInfo || ['#important-information']);
  if (info) parts.push(info.textContent || '');

  document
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
    document.querySelectorAll(sel).forEach((el) => {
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
    // white-on-magenta NUTRITION slides) have low b/w ratio AND moderate edges,
    // so both rules above miss them. Sparse-but-structured + saturated = table.
    saturatedTableSlide =
      !textHeavyInfographic &&
      stats.avgSaturation >= 0.5 &&
      stats.edgeDensity >= 0.04 &&
      stats.edgeDensity <= 0.13 &&
      (stats.maxRowTransitions || 0) >= 30 &&
      (stats.maxRowTransitions || 0) <= 70;
    if (saturatedTableSlide) tableScore += 30;
    barcodeScore += Math.min(40, stats.barTransitions / 8);
    // A single row with dozens of dark/light flips is the bar pattern itself.
    if ((stats.maxRowTransitions || 0) >= 30) barcodeScore += 25;
    backOfPackScore += stats.edgeDensity * 80;
    if (stats.avgSaturation < 0.45) backOfPackScore += 10;
    // Busy lifestyle / decorated-bag fronts produce huge edge density from
    // scenery or line-art patterns and steal the nutrition slot from quieter
    // white-label BOP photos (Urban Platter wheat gluten, etc.).
    if (
      stats.edgeDensity > 0.1 &&
      !textHeavyInfographic &&
      !saturatedTableSlide
    ) {
      tableScore -= 45;
      heroPenalty += 15;
    }
    // Cream/white pack backs with a centered label: high light, low sat, mid gallery.
    if (
      stats.lightRatio > 0.35 &&
      stats.avgSaturation < 0.3 &&
      galleryIndex >= 1 &&
      galleryIndex <= 4
    ) {
      tableScore += 28;
      backOfPackScore += 24;
    }
  }

  if (galleryIndex === 0) heroPenalty += 25;
  if (galleryIndex >= 1 && galleryIndex <= 2) backOfPackScore += 22;
  if (galleryIndex >= 3 && galleryIndex <= 8) tableScore += 22;
  const totalThumbs = meta.totalThumbs ?? 6;
  if (galleryIndex >= totalThumbs - 2) barcodeScore += 35;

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
  if (barcodeScore >= 25 || galleryIndex >= totalThumbs - 2) roles.push('barcode_candidate');
  if (!roles.length) roles.push('unknown');

  return {
    tableScore: Math.round(tableScore * 10) / 10,
    barcodeScore: Math.round(barcodeScore * 10) / 10,
    backOfPackScore: Math.round(backOfPackScore * 10) / 10,
    heroPenalty,
    roles,
    saturatedTableSlide,
    textHeavyInfographic,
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

function extractProductImages() {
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
    const html = document.documentElement?.innerHTML || '';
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
  document.querySelectorAll('#altImages li').forEach((li) => {
    const img = li.querySelector('img');
    if (!img) return;
    const url = resolveAmazonImageUrl(img);
    const alt = (img.alt || img.getAttribute('title') || '').trim();
    addImage(url, alt, 0, thumbIndex);
    thumbIndex += 1;
  });

  document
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
  document
    .querySelectorAll('#aplus_feature_div img, #productDescription img')
    .forEach((img) => {
      const url = resolveAmazonImageUrl(img);
      const alt = (img.alt || img.getAttribute('title') || '').trim();
      if (/nutrition|ingredient|label|per\s*100|barcode|fssai/i.test(alt)) {
        addImage(url, alt, 8);
      }
    });

  const landing = document.querySelector('#landingImage, #imgBlkFront');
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

function extractNutritionPageText(selectors) {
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

  document.querySelectorAll('table').forEach((table) => addIfNutrition(table.textContent || ''));
  document
    .querySelectorAll(
      '#important-information, #productDetails_feature_div, #aplus_feature_div, #productDescription, #productFactsDesktopExpander'
    )
    .forEach((el) => addIfNutrition(el.textContent || ''));

  document.querySelectorAll('h1, h2, h3, h4, h5, strong, b, span').forEach((el) => {
    if (!/nutrition|nutritional/i.test(el.textContent || '')) return;
    const block = el.closest('div, section, table, li') || el.parentElement;
    if (block) addIfNutrition(block.textContent || '');
  });

  return blob.trim().slice(0, 12000);
}

function extractNutrition(selectors) {
  const blob = extractNutritionPageText(selectors);
  const parsed = parseNutritionTable(blob);
  return Object.keys(parsed).filter((k) => k !== 'per' && parsed[k] != null).length > 0
    ? parsed
    : null;
}

function extractMaterials(selectors) {
  const parts = [];
  const titleEl = findTitleElement(selectors);
  if (titleEl) parts.push(titleEl.textContent || '');

  const containers = [
    ...(selectors.detailBullets || []),
    ...(selectors.techSpec || []),
    ...(selectors.productDetails || []),
  ];
  for (const sel of containers) {
    document.querySelectorAll(sel).forEach((el) => {
      parts.push(el.textContent || '');
    });
  }

  document.querySelectorAll('#feature-bullets li').forEach((el) => {
    const t = (el.textContent || '').toLowerCase();
    if (/material|fabric|composition|cotton|polyester|leather|wood|metal|plastic|nylon|wool|linen|hemp|acrylic|spandex|silicone|steel|glass|rubber/.test(t)) {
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

function extractPackWeight(selectors) {
  const title = extractTitle(selectors);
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
    document.querySelectorAll(sel).forEach((el) => {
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

  if (imageRole === 'back_of_pack') {
    const region =
      (await cropMidRightLabelBand(blob)) ||
      (await cropBottomRightQuadrant(blob)) ||
      (await cropBottomHalf(blob));
    if (region) {
      const boosted = await cropThenUpscaleForOcr(region);
      await pushBuf(boosted, `${candidate.url}#back-crop-br`, 'back_of_pack');
    }
  } else if (
    imageRole === 'nutrition_table' ||
    candidate.saturatedTableSlide ||
    candidate.textHeavyInfographic
  ) {
    const squarePack =
      !candidate.saturatedTableSlide &&
      !candidate.textHeavyInfographic &&
      (candidate.galleryIndex ?? -1) >= 1;
    if (squarePack) {
      const midRight = await cropMidRightLabelBand(blob);
      if (midRight) {
        await pushBuf(midRight, `${candidate.url}#label-crop-midright`, 'nutrition_table');
      }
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

  // Barcode first (reserve slots): products like Bingo Chilli only score via
  // dedicated EAN slide → OFF. If nutrition fills the upload cap first, that
  // slide never reaches zxing and we fall back to ingredient estimates.
  const barcodeByScore = [...list]
    .filter((t) => t.roles?.includes('barcode_candidate'))
    .sort((a, b) => b.barcodeScore - a.barcodeScore);
  for (const t of barcodeByScore.slice(0, 2)) addCandidate(t, 'barcode');

  // Always cover early non-hero gallery slots. Quiet white-label BOP photos
  // (wheat gluten, flour bags) often lose pure visual triage to busier
  // lifestyle/pattern fronts — without a forced slot they never reach OCR.
  const midGallery = [...list]
    .filter((t) => {
      const idx = t.galleryIndex ?? -1;
      return idx >= 1 && idx <= 4 && !t.roles?.includes('hero_lifestyle');
    })
    .sort(
      (a, b) =>
        b.tableScore +
        b.backOfPackScore -
        (a.tableScore + a.backOfPackScore)
    );
  for (const t of midGallery.slice(0, 3)) {
    // Always back_of_pack: mid-right/BR crops + barcodeImage for pack EANs.
    addCandidate(t, 'back_of_pack');
  }

  addCandidate(nutritionPick, nutritionRole);

  const nutritionByScore = [...list]
    .filter((t) => !t.roles?.includes('hero_lifestyle'))
    .filter((t) => t.roles?.includes('nutrition_table_candidate'))
    .sort((a, b) => b.tableScore - a.tableScore);
  for (const t of nutritionByScore.slice(0, 4)) {
    const role = t.roles?.includes('back_of_pack_candidate') &&
      !t.roles?.includes('nutrition_table_candidate')
      ? 'back_of_pack'
      : 'nutrition_table';
    addCandidate(t, role);
  }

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

  // Priority 1: dedicated barcode slides (OFF lookup before heavy OCR).
  push(barcodeOnly.slice(0, 2));
  push(nutritionOnly.slice(0, 3));
  push(dual.slice(0, 2));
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
  // Later gallery thumbs (index 2+) are more often nutrition/ingredients/back-of-pack.
  const sorted = [...gallerySweep].sort((a, b) => {
    const ai = a.galleryIndex ?? 0;
    const bi = b.galleryIndex ?? 0;
    if (ai !== bi) return bi - ai;
    return b.nutritionScore - a.nutritionScore;
  });
  const nonLanding = sorted.filter((i) => !i.isLanding);
  const total = nonLanding.length;
  for (let i = 0; i < nonLanding.length; i++) {
    const img = nonLanding[i];
    const id = amazonImageId(img.url);
    if (queue.some((q) => amazonImageId(q.url) === id)) continue;
    const idx = img.galleryIndex ?? 0;
    // Last ~2 non-landing thumbs: treat as barcode-only (priority 1 for OFF).
    const nearEnd = i < 2 || idx >= Math.max(0, (img.galleryIndex ?? total) - 2);
    const isBarcodeHint = /barcode|ean|gtin/i.test(img.alt || '');
    if (nearEnd || isBarcodeHint) {
      queue.push({
        url: img.url,
        alt: img.alt || '',
        priority: 7500 + Math.min(idx, 6) * 10,
        nutritionImage: false,
        barcodeImage: true,
        imageRole: 'barcode',
      });
    } else {
      queue.push({
        url: img.url,
        alt: img.alt || '',
        priority: 4700 + img.nutritionScore + Math.min(idx, 6) * 80,
        nutritionImage: true,
        barcodeImage: false,
        imageRole: 'nutrition_table',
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
      // Priority 1: barcode-role uploads so zxing/OFF runs before nutrition OCR.
      const orderedCandidates = [
        ...ocrCandidates.filter((c) => c.role === 'barcode'),
        ...ocrCandidates.filter((c) => c.role !== 'barcode'),
      ];
      for (const { pick, role } of orderedCandidates) {
        if (triageBuffers.length >= MAX_TRIAGE_BUFFERS) break;
        if (clientBc && role === 'barcode') continue;
        try {
          const bufs = await buildOcrBuffersFromCandidate(pick, role);
          for (const buf of bufs) {
            if (triageBuffers.length >= MAX_TRIAGE_BUFFERS) break;
            if (triageBuffers.some((b) => b.url === buf.url)) continue;
            triageBuffers.push(buf);
          }
        } catch (e) {
          console.warn('[EcoHealth] triage buffer failed', role, e);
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
          const role = idx >= Math.max(2, (images.length || 1) - 3) ? 'barcode' : 'back_of_pack';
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

    // Fallback: still prioritize barcode-only slots from gallery positions.
    const gallery = [...(images || [])].sort(
      (a, b) => (a.galleryIndex ?? 0) - (b.galleryIndex ?? 0)
    );
    const midStart = Math.max(0, Math.floor(gallery.length * 0.35));
    const midEnd = Math.min(gallery.length, Math.ceil(gallery.length * 0.9));
    for (const img of [...gallery.slice(midStart, midEnd), ...gallery.slice(-4)]) {
      const id = amazonImageId(img.url);
      if (!id || queue.some((q) => amazonImageId(q.url) === id)) continue;
      queue.push({
        url: toFullResAmazonImageUrl(img.url),
        alt: img.alt || '',
        priority: 7000,
        nutritionImage: false,
        barcodeImage: true,
        imageRole: 'barcode',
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

  const maxBuffers = selectedOnly ? 2 : autoNutrition ? 6 : 3;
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
      // #region agent log
      fetch('http://127.0.0.1:7309/ingest/672fd286-8449-46a9-ad9f-7c622e7e27c9',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'9ae942'},body:JSON.stringify({sessionId:'9ae942',runId:'ux-url',hypothesisId:'H1',location:'amazon-in-bundle.js:buffer',message:'ocr buffer dims',data:{id,urlSuffix:(img.url||'').slice(-48),w:clarity.width,h:clarity.height,role:imageRole,ux:/_UX/i.test(img.url||''),sl:/_SL/i.test(img.url||''),bytes:blob.size},timestamp:Date.now()})}).catch(()=>{});
      // #endregion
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

function buildPayload(selectorRegistry) {
  const asin = extractAsin();
  if (!asin) return null;

  const title = extractTitle(selectorRegistry);
  const category = extractCategory(selectorRegistry);
  const ingredientsText = extractIngredients(selectorRegistry);
  const nutrition = extractNutrition(selectorRegistry);
  const nutritionPageText = extractNutritionPageText(selectorRegistry) || undefined;
  const barcode = extractBarcode(selectorRegistry);
  const materialsText = extractMaterials(selectorRegistry);
  const packWeightG = extractPackWeight(selectorRegistry);
  const productImages = extractProductImages();
  const selectedImageUrl = getActiveGalleryImageUrl() || undefined;
  const rawHints = extractRawHints(ingredientsText, nutrition, materialsText);

  return {
    retailer: 'amazon_in',
    asin,
    url: window.location.href,
    title,
    category,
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

    // Port connect runs in the same user-gesture turn as the click (reliable panel open).
    try {
      chrome.runtime.connect({ name: 'ecohealth-open-panel' });
    } catch (err) {
      console.warn('[EcoHealth] panel connect', err);
    }

    chrome.runtime.sendMessage(
      {
        type: 'OPEN_PANEL',
        asin: lastAnalysis.payload?.asin,
        result: lastAnalysis.result,
        payload: lastAnalysis.payload,
      },
      (response) => {
        if (chrome.runtime.lastError) {
          console.warn('[EcoHealth] open panel:', chrome.runtime.lastError.message);
          return;
        }
        if (response && !response.ok) {
          console.warn('[EcoHealth] open panel failed:', response.error);
        }
      }
    );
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

function requestAnalysis(payload, forceRefresh = false) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: 'ANALYZE_PRODUCT', payload, forceRefresh },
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
  if (
    (result.enrichment?.nutritionSource === 'open_food_facts' || result.enrichment?.offMatched) &&
    result.enrichment?.nutritionComplete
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

  /** @type {Array<object> | undefined} */
  let triageResults;
  if (fetchOcrImages && (payload.productImages || []).length) {
    triageResults = await triageGalleryImages(payload.productImages || []);
    const clientBc = await detectClientBarcodeFromTriage(triageResults);
    if (clientBc) {
      payload.clientDetectedBarcode = clientBc;
      if (!payload.barcode) payload.barcode = clientBc;
    }
  }

  const richPageData =
    payload.rawHints?.hasNutrition &&
    payload.rawHints?.hasIngredients &&
    payload.nutrition &&
    Object.keys(payload.nutrition).filter((k) => k !== 'per' && payload.nutrition[k] != null).length >= 4;
  if (richPageData) {
    console.info('[EcoHealth] page already has nutrition + ingredients — skipping gallery OCR');
  }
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
      const phase2Result = await Promise.race([
        requestAnalysisWithRetry(payload, true),
        new Promise((resolve) => setTimeout(() => resolve(null), 95_000)),
      ]);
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
        console.warn('[EcoHealth] image pass timed out — keeping page-only result');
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
  if (msg.type === 'FORCE_REFRESH_ANALYSIS') {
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

      // #region agent log
      fetch('http://127.0.0.1:7309/ingest/672fd286-8449-46a9-ad9f-7c622e7e27c9',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'9ae942'},body:JSON.stringify({sessionId:'9ae942',runId:'gallery-click',hypothesisId:'H7',location:'amazon-in-bundle.js:galleryAccept',message:'gallery reanalyze start',data:{id,reason,urlSuffix:(url||'').slice(-60),rawSuffix:(rawUrl||'').slice(-48)},timestamp:Date.now()})}).catch(()=>{});
      // #endregion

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
      }

      const result = await requestAnalysis(freshPayload, true);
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
          if (result.enrichment.ocrTextPreview) {
            console.info('[EcoHealth] OCR text preview:', result.enrichment.ocrTextPreview);
          }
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

function startSpaObserver() {
  if (!document.body) return;
  let lastUrl = location.href;
  const observer = new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      setTimeout(run, 800);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

function boot() {
  if (!isProductPage()) {
    console.info('[EcoHealth] skipped — not a product page:', location.pathname);
    return;
  }
  console.info('[EcoHealth] analyzing product page');
  run();
  startSpaObserver();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

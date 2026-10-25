import sharp from 'sharp';

/**
 * Prepare pack label photos for Tesseract (contrast, size, grayscale).
 * Mirrors extension canvas preprocess; runs again on server buffers for consistency.
 * @param {Buffer} input
 * @returns {Promise<Buffer>}
 */
export async function preprocessLabelBuffer(input) {
  if (!input?.length) return input;

  const meta = await sharp(input).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;

  let pipeline = sharp(input).rotate().grayscale().normalize().sharpen({ sigma: 1.1 });

  const minSide = Math.min(w, h);
  if (minSide > 0 && minSide < 1400) {
    const scale =
      minSide < 400 ? 4 : minSide < 700 ? 2.5 : minSide < 1000 ? 2 : 1.5;
    pipeline = pipeline.resize({
      width: Math.min(Math.round(w * scale), 2800),
      height: Math.min(Math.round(h * scale), 3600),
      fit: 'inside',
      withoutEnlargement: false,
    });
  }

  return pipeline
    .linear(1.25, -(128 * 0.15))
    .threshold(165, { grayscale: true })
    .jpeg({ quality: 94, mozjpeg: true })
    .toBuffer();
}

/**
 * Lighter preprocess for already-cropped label regions (avoid destroying table text).
 * @param {Buffer} input
 */
export async function preprocessLabelBufferSoft(input) {
  if (!input?.length) return input;

  const meta = await sharp(input).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  const minSide = Math.min(w, h);

  // Lanczos upscale FIRST, then grayscale/normalize/median. Upscaling before
  // denoise reads small FSSAI tables far better than sharpen-based pipelines:
  // sharpen amplifies JPEG ringing around thin digits, which is exactly what
  // breaks decimal points.
  let pipeline = sharp(input).rotate();
  if (minSide > 0 && minSide < 1600) {
    const scale =
      minSide < 400 ? 5.5 : minSide < 600 ? 4.5 : minSide < 800 ? 3.2 : 1.5;
    pipeline = pipeline.resize({
      width: Math.min(Math.round(w * scale), 3200),
      height: Math.min(Math.round(h * scale), 3200),
      fit: 'inside',
      kernel: 'lanczos3',
      withoutEnlargement: false,
    });
  }

  return pipeline
    .grayscale()
    .normalize()
    .median(1)
    .jpeg({ quality: 95, mozjpeg: true })
    .toBuffer();
}

/**
 * Boost contrast for pale grey text on white FSSAI / marketing nutrition panels
 * (Lay's "NUTRITIONAL INFORMATION" slides). Soft preprocess alone leaves digits
 * too faint for Tesseract, which then drops the entire Per 100g column.
 * @param {Buffer} input
 */
export async function preprocessLabelBufferBoostedContrast(input) {
  if (!input?.length) return input;

  const meta = await sharp(input).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  const minSide = Math.min(w, h);

  let pipeline = sharp(input).rotate();
  // Mild upscale only — heavy Lanczos+normalize was washing out grey FSSAI digits.
  if (minSide > 0 && minSide < 1200) {
    const scale = minSide < 700 ? 2.2 : 1.6;
    pipeline = pipeline.resize({
      width: Math.min(Math.round(w * scale), 2800),
      height: Math.min(Math.round(h * scale), 2800),
      fit: 'inside',
      kernel: 'lanczos3',
      withoutEnlargement: false,
    });
  }

  return pipeline
    .grayscale()
    .normalize()
    .linear(1.8, -40)
    .sharpen({ sigma: 0.6 })
    .jpeg({ quality: 95, mozjpeg: true })
    .toBuffer();
}

/**
 * Inverted preprocess for light-text-on-dark labels (brand infographic slides
 * like white/yellow text on magenta). Tesseract expects dark text on light.
 * @param {Buffer} input
 */
export async function preprocessLabelBufferInverted(input) {
  if (!input?.length) return input;

  const meta = await sharp(input).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  const minSide = Math.min(w, h);

  let pipeline = sharp(input).rotate().grayscale().negate().normalize();
  if (minSide > 0 && minSide < 1600) {
    const scale = minSide < 400 ? 3.5 : minSide < 800 ? 2 : 1.5;
    pipeline = pipeline.resize({
      width: Math.min(Math.round(w * scale), 3200),
      height: Math.min(Math.round(h * scale), 3200),
      fit: 'inside',
      withoutEnlargement: false,
    });
  }

  return pipeline.jpeg({ quality: 95, mozjpeg: true }).toBuffer();
}

/**
 * True when the image is mostly dark/saturated with light text — the case
 * where an inverted OCR pass tends to succeed and the normal one fails.
 * @param {Buffer} input
 */
export async function looksLightOnDark(input) {
  try {
    const { data, info } = await sharp(input)
      .resize({ width: 64, fit: 'inside' })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    let dark = 0;
    let light = 0;
    for (let i = 0; i < data.length; i++) {
      if (data[i] < 110) dark++;
      else if (data[i] > 190) light++;
    }
    const total = info.width * info.height;
    return dark / total > 0.45 && light / total < 0.35;
  } catch {
    return false;
  }
}

/**
 * Amazon IN gallery images are often square composites (pack + label side by side).
 * OCR the right/bottom crops where the nutrition table usually lives.
 * @param {Buffer} input
 * @returns {Promise<Buffer[]>}
 */
export async function extractLabelRegionBuffers(input, options = {}) {
  if (!input?.length) return [input];

  const meta = await sharp(input).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (w < 320 || h < 320) return [input];

  const urlHint = options.url || '';
  if (urlHint.includes('#back-crop') || urlHint.includes('#label-crop')) {
    return [input];
  }

  /** @type {Buffer[]} */
  const regions = [input];

  // Left column first: some Indian packs (WickedGud noodles, etc.) put the
  // nutrition grid top-left while right-side crops only catch cooking/legal copy.
  const leftW = Math.floor(w * 0.48);
  if (leftW >= 280) {
    regions.push(
      await sharp(input)
        .extract({ left: 0, top: 0, width: leftW, height: h })
        .toBuffer()
    );
  }
  const tlW = Math.floor(w * 0.46);
  const tlH = Math.floor(h * 0.48);
  if (tlW >= 260 && tlH >= 260) {
    regions.push(
      await sharp(input)
        .extract({ left: Math.floor(w * 0.02), top: Math.floor(h * 0.06), width: tlW, height: tlH })
        .toBuffer()
    );
  }

  const rightX = Math.floor(w * 0.38);
  const rightW = w - rightX;
  if (rightW >= 280) {
    regions.push(
      await sharp(input)
        .extract({ left: rightX, top: 0, width: rightW, height: h })
        .toBuffer()
    );
  }

  const bottomY = Math.floor(h * 0.42);
  const bottomH = h - bottomY;
  if (bottomH >= 280) {
    regions.push(
      await sharp(input)
        .extract({ left: 0, top: bottomY, width: w, height: bottomH })
        .toBuffer()
    );
  }

  const brLeft = Math.floor(w * 0.5);
  const brTop = Math.floor(h * 0.5);
  const brW = w - brLeft;
  const brH = h - brTop;
  if (brW >= 200 && brH >= 200) {
    regions.push(
      await sharp(input)
        .extract({ left: brLeft, top: brTop, width: brW, height: brH })
        .toBuffer()
    );
  }

  // FSSAI tables on Indian back-of-pack photos sit in the right column
  // starting just below the mid-line — a band the bottom-right quadrant
  // decapitates (loses Energy/Protein rows) and full-frame OCR reads too small.
  const bandTop = Math.floor(h * 0.4);
  const bandLeft = Math.floor(w * 0.48);
  if (w - bandLeft >= 240 && h - bandTop >= 300) {
    regions.push(
      await sharp(input)
        .extract({
          left: bandLeft,
          top: bandTop,
          width: w - bandLeft,
          height: Math.min(h - bandTop, Math.floor(h * 0.5)),
        })
        .toBuffer()
    );
  }

  // Taller mid-right band: white-label BOP shots (baking/seitan packs) place
  // the whole Nutrition Facts block between ~28–80% height on the right side.
  const tallTop = Math.floor(h * 0.28);
  const tallLeft = Math.floor(w * 0.46);
  if (w - tallLeft >= 240 && h - tallTop >= 360) {
    regions.push(
      await sharp(input)
        .extract({
          left: tallLeft,
          top: tallTop,
          width: w - tallLeft,
          height: Math.min(h - tallTop, Math.floor(h * 0.58)),
        })
        .toBuffer()
    );
  }

  // Focused center-right nutrition grid. On full back-of-pack photos the table
  // is often only a quarter of the frame; broad crops leave digits too small
  // even after upscaling. Keep enough margin for row names and both columns.
  const tableLeft = Math.floor(w * 0.49);
  const tableTop = Math.floor(h * 0.39);
  const tableW = Math.min(w - tableLeft, Math.floor(w * 0.29));
  const tableH = Math.min(h - tableTop, Math.floor(h * 0.31));
  if (tableW >= 260 && tableH >= 260) {
    regions.push(
      await sharp(input)
        .extract({
          left: tableLeft,
          top: tableTop,
          width: tableW,
          height: tableH,
        })
        .toBuffer()
    );
  }

  // Marketing nutrition slides (Lay's etc.): white table on the right half of
  // a lifestyle composite. Full-frame OCR often keeps Energy but drops the
  // Per 100g digit column for carbs/fat. Tuned crop (not flush to the edge)
  // matches the table bounds; broader right halves lose row alignment in PSM4.
  const mktLeft = Math.floor(w * 0.48);
  const mktTop = Math.floor(h * 0.12);
  const mktW = Math.floor(w * 0.48);
  const mktH = Math.floor(h * 0.62);
  if (mktW >= 320 && mktH >= 320) {
    regions.push(
      await sharp(input)
        .extract({ left: mktLeft, top: mktTop, width: mktW, height: mktH })
        .toBuffer()
    );
  }

  // Jar / bottle back labels: Nutrition Facts panel sits mid-frame (peach /
  // white block) while left/right crops catch marketing copy or ingredients.
  const jarLeft = Math.floor(w * 0.28);
  const jarTop = Math.floor(h * 0.18);
  const jarW = Math.floor(w * 0.42);
  const jarH = Math.floor(h * 0.55);
  if (jarW >= 300 && jarH >= 320) {
    regions.push(
      await sharp(input)
        .extract({ left: jarLeft, top: jarTop, width: jarW, height: jarH })
        .toBuffer()
    );
  }

  return regions;
}

/**
 * Top-left FSSAI table crop — some packs (WickedGud noodles) place nutrition
 * here while right-side crops only catch cooking instructions / legal copy.
 * @param {Buffer} input
 * @returns {Promise<Buffer | null>}
 */
export async function extractTopLeftNutritionCrop(input) {
  if (!input?.length) return null;
  try {
    const meta = await sharp(input).metadata();
    const w = meta.width || 0;
    const h = meta.height || 0;
    if (w < 400 || h < 400) return null;
    const left = Math.floor(w * 0.02);
    const top = Math.floor(h * 0.06);
    const width = Math.floor(w * 0.46);
    const height = Math.floor(h * 0.48);
    if (width < 260 || height < 260) return null;
    return sharp(input).extract({ left, top, width, height }).jpeg({ quality: 95 }).toBuffer();
  } catch {
    return null;
  }
}

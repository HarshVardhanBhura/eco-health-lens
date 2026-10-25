/**
 * Side panel — renders AnalysisResult from session storage.
 */

import { getGradeGuide, normalizeGrade, getBandLabel } from './grade-guide.js';

/** @param {string} id */
function $(id) {
  return document.getElementById(id);
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * Escape a value for an innerHTML template. Result text (ingredient and variant
 * names, rationale) comes from the product page and pack OCR, so it must never
 * be interpolated raw.
 * @param {unknown} value
 */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/** Same thresholds as the page badge (content/ui/badge.js). */
function scoreBand(score) {
  if (score == null || Number.isNaN(Number(score))) return null;
  const n = Number(score);
  if (n < 40) return 'band-low';
  if (n < 70) return 'band-mid';
  return 'band-high';
}

/**
 * Apply red/orange/green score coloring to match the injected page badge.
 * @param {HTMLElement | null} el
 * @param {number | null | undefined} score
 * @param {{ na?: boolean }} [opts]
 */
function applyScoreCircleBand(el, score, opts = {}) {
  if (!el) return;
  el.classList.remove('band-low', 'band-mid', 'band-high');
  if (opts.na) return;
  const band = scoreBand(score);
  if (band) el.classList.add(band);
}

/** @type {HTMLElement | null} */
let activeGradePill = null;

/** @type {{ onSeeWhy?: () => void } | null} */
let activeGradeContext = null;

function closeGradePopover() {
  const pop = $('grade-popover');
  pop?.classList.add('hidden');
  pop?.setAttribute('aria-hidden', 'true');
  if (activeGradePill) {
    activeGradePill.setAttribute('aria-expanded', 'false');
    activeGradePill = null;
  }
  activeGradeContext = null;
}

function initGradePopover() {
  $('grade-popover-close')?.addEventListener('click', closeGradePopover);
  $('grade-popover-cta')?.addEventListener('click', () => {
    activeGradeContext?.onSeeWhy?.();
    closeGradePopover();
  });
  document.addEventListener('click', (e) => {
    const pop = $('grade-popover');
    if (!pop || pop.classList.contains('hidden')) return;
    const t = /** @type {HTMLElement} */ (e.target);
    if (pop.contains(t) || t.closest('.grade-pill')) return;
    closeGradePopover();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeGradePopover();
  });
}

/**
 * @param {HTMLElement} pill
 * @param {'health' | 'eco'} type
 * @param {string} grade
 * @param {string} labelPrefix e.g. "Grade" or "Avg grade"
 * @param {Array<{ text: string }>} [productRationale]
 * @param {() => void} [onSeeWhy]
 */
function wireGradePill(pill, type, grade, labelPrefix, productRationale, onSeeWhy) {
  const g = normalizeGrade(grade);
  if (!g || !pill) return;

  pill.textContent = `${labelPrefix} ${g}`;
  pill.classList.remove('hidden');
  pill.className = `grade-pill grade-${g.toLowerCase()}`;
  pill.setAttribute('aria-label', `${labelPrefix} ${g}. Tap for what this band means.`);

  pill.onclick = (e) => {
    e.stopPropagation();
    openGradePopover(pill, type, g, productRationale, onSeeWhy);
  };
}

/**
 * @param {HTMLElement} anchor
 * @param {'health' | 'eco'} type
 * @param {string} grade
 * @param {Array<{ text: string }>} [productRationale]
 * @param {() => void} [onSeeWhy]
 */
function openGradePopover(anchor, type, grade, productRationale, onSeeWhy) {
  const guide = getGradeGuide(type, grade);
  if (!guide) return;

  if (activeGradePill && activeGradePill !== anchor) {
    activeGradePill.setAttribute('aria-expanded', 'false');
  }
  activeGradePill = anchor;
  activeGradeContext = { onSeeWhy };

  const pop = $('grade-popover');
  const title = type === 'eco' ? `Eco grade ${guide.grade}` : `Health grade ${guide.grade}`;
  $('grade-popover-title').textContent = title;
  $('grade-popover-band').textContent = `${getBandLabel(guide.grade, type)} · ${guide.band.label}`;
  $('grade-popover-summary').textContent = guide.summary;

  const oftenEl = $('grade-popover-often');
  oftenEl.innerHTML = '';
  for (const line of guide.often) {
    const li = document.createElement('li');
    li.textContent = line;
    oftenEl.appendChild(li);
  }

  const productLabel = $('grade-popover-product-label');
  const productEl = $('grade-popover-product');
  const bullets = (productRationale || []).filter((r) => r?.text).slice(0, 2);
  if (bullets.length) {
    productLabel?.classList.remove('hidden');
    productEl?.classList.remove('hidden');
    productEl.innerHTML = '';
    for (const r of bullets) {
      const li = document.createElement('li');
      li.textContent = r.text;
      productEl.appendChild(li);
    }
  } else {
    productLabel?.classList.add('hidden');
    productEl?.classList.add('hidden');
  }

  $('grade-popover-disclaimer').textContent = guide.disclaimer;
  const cta = $('grade-popover-cta');
  if (cta) {
    cta.classList.toggle('hidden', !onSeeWhy);
    cta.textContent = type === 'health' ? 'See why this score' : 'See eco rationale';
  }

  pop?.classList.remove('hidden');
  pop?.setAttribute('aria-hidden', 'false');
  anchor.setAttribute('aria-expanded', 'true');
}

function hideAllSections() {
  $('compare-section')?.classList.add('hidden');
  $('loading')?.classList.add('hidden');
  $('error')?.classList.add('hidden');
  $('low-confidence')?.classList.add('hidden');
  $('health-section')?.classList.add('hidden');
  $('eco-section')?.classList.add('hidden');
  $('ingredients-section')?.classList.add('hidden');
  $('variants-toggle')?.classList.add('hidden');
  $('variants-section')?.classList.add('hidden');
}

/**
 * @param {HTMLElement} listEl
 * @param {Array<{ text: string, type?: string }>} items
 */
function renderRationaleList(listEl, items) {
  if (!listEl) return;
  listEl.innerHTML = '';
  for (const r of items || []) {
    const li = document.createElement('li');
    li.textContent = r.text;
    li.className = r.type || 'neutral';
    listEl.appendChild(li);
  }
}

/**
 * @param {string} toggleId
 * @param {string} panelId
 */
function wireBreakdownToggle(toggleId, panelId) {
  const toggle = $(toggleId);
  const panel = $(panelId);
  if (!toggle || !panel) return;

  toggle.onclick = () => {
    const hidden = panel.classList.toggle('hidden');
    toggle.setAttribute('aria-expanded', String(!hidden));
    panel.setAttribute('aria-hidden', String(hidden));
    toggle.textContent = hidden ? 'Full breakdown' : 'Hide breakdown';
  };
}

/**
 * @param {import('../shared/types.js').HealthResult} health
 */
function renderHealthBreakdown(health) {
  const macroEl = $('macro-bars');
  const sub = $('health-components');
  if (!macroEl || !sub) return;

  // Every nutrient the score read: coloured where the Nutri-Score counts it,
  // grey where it does not (carbs, total fat).
  const macros = health.components?.macros?.items || [];
  macroEl.innerHTML = '';

  for (const m of macros) {
    const pct = Math.min(100, m.refPercent ?? 0);
    const row = document.createElement('div');
    row.className = 'macro-row';
    const valueText =
      m.value != null ? `${m.value}${m.unit || 'g'}` : m.value_g != null ? `${m.value_g}g` : '';
    row.innerHTML = `
      <div class="macro-name">
        <span>${escapeHtml(m.name)}</span>
        <span>${escapeHtml(valueText)} ${pct ? `(${pct}% DV)` : ''}</span>
      </div>
      <div class="bar-track">
        <div class="bar-fill ${escapeHtml(m.status || 'neutral')}" style="width:${pct}%"></div>
      </div>
    `;
    macroEl.appendChild(row);
  }

  sub.innerHTML = '';
  const comp = health.components || {};
  // Nutrition 60%, processing 25%, additives 15% of the total.
  const rows = [
    [comp.nutriscore?.grade ? `Nutrition · Nutri-Score ${comp.nutriscore.grade}` : 'Nutrition', comp.macros?.score],
    ['Processing', comp.processing?.score],
    ['Additives', comp.additives?.score],
  ];
  for (const [label, score] of rows) {
    if (score == null) continue;
    const div = document.createElement('div');
    div.className = 'sub-row';
    div.innerHTML = `<span>${label}</span><span>${escapeHtml(score)}</span>`;
    sub.appendChild(div);
  }
}

/**
 * @param {Array<import('../shared/types.js').VariantResult>} variants
 */
function renderVariants(variants) {
  const section = $('variants-section');
  const toggle = $('variants-toggle');
  if (!section || !toggle || !variants?.length) return;

  toggle.classList.remove('hidden');
  section.innerHTML = '';
  section.classList.add('hidden');
  section.setAttribute('aria-hidden', 'true');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = 'Flavours in this pack';

  const flipVariants = () => {
    const open = section.classList.toggle('hidden');
    toggle.setAttribute('aria-expanded', String(!open));
    section.setAttribute('aria-hidden', String(open));
    toggle.textContent = open ? 'Flavours in this pack' : 'Hide flavour breakdown';
  };
  toggle.onclick = flipVariants;
  section._flipVariants = flipVariants;

  for (const v of variants) {
    const card = document.createElement('article');
    card.className = 'variant-card';
    const h = v.health || {};
    const src =
      v.dataSource === 'label'
        ? 'From pack label'
        : v.dataSource === 'ingredients_est'
          ? 'Estimated from ingredients'
          : v.dataSource === 'listing'
            ? 'Listing only (pack label not read)'
            : '';
    const summary = v.summaryLine || h.rationale?.[0]?.text || '';
    const grade = escapeHtml(h.grade || '');

    card.innerHTML = `
      <header class="variant-card-header">
        <div class="variant-title-block">
          <h3>${escapeHtml(v.name)}</h3>
          <p class="variant-summary">${escapeHtml(summary)}</p>
        </div>
        <div class="variant-scores">
          <span class="variant-score">${escapeHtml(h.total ?? '—')}</span>
          ${grade ? `<button type="button" class="grade-pill grade-pill-sm grade-${grade.toLowerCase()} variant-grade-btn" data-grade="${grade}">Grade ${grade}</button>` : ''}
          ${src ? `<span class="variant-src">${src}</span>` : ''}
        </div>
      </header>
      <div class="variant-details hidden"></div>
    `;

    const details = card.querySelector('.variant-details');
    let detailHtml = '';
    if (h.rationale?.length) {
      detailHtml += '<p class="variant-detail-title">Why this score</p><ul class="variant-rationale">';
      for (const r of h.rationale) {
        detailHtml += `<li class="${escapeHtml(r.type || 'neutral')}">${escapeHtml(r.text)}</li>`;
      }
      detailHtml += '</ul>';
    }
    const flagged = (v.ingredients || []).filter((i) => i.sentiment === 'bad');
    if (flagged.length) {
      detailHtml += '<p class="variant-detail-title">Flagged ingredients</p><ul class="variant-ing-list">';
      for (const ing of flagged.slice(0, 5)) {
        detailHtml += `<li class="ingredient-bad">${escapeHtml(ing.text)}</li>`;
      }
      detailHtml += '</ul>';
    }
    details.innerHTML = detailHtml || '<p class="variant-detail-title">No extra detail</p>';

    const header = card.querySelector('.variant-card-header');
    header.addEventListener('click', (e) => {
      if (/** @type {HTMLElement} */ (e.target).closest('.variant-grade-btn')) return;
      details.classList.toggle('hidden');
    });

    const gradeBtn = card.querySelector('.variant-grade-btn');
    if (gradeBtn && h.grade) {
      gradeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openGradePopover(
          /** @type {HTMLElement} */ (gradeBtn),
          'health',
          h.grade,
          h.rationale,
          () => {
            details.classList.remove('hidden');
            details.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        );
      });
    }

    section.appendChild(card);
  }
}

/**
 * @param {import('../shared/types.js').IngredientItem[]} ingredients
 */
function renderFlaggedIngredients(ingredients) {
  const section = $('ingredients-section');
  const ul = $('ingredients-list');
  const expandBtn = $('ingredients-expand');
  const heading = $('ingredients-heading');
  if (!section || !ul) return;

  const flagged = ingredients.filter((i) => i.sentiment === 'bad');
  const neutralGood = ingredients.filter((i) => i.sentiment !== 'bad');

  if (!ingredients.length) {
    section.classList.add('hidden');
    return;
  }

  section.classList.remove('hidden');
  ul.innerHTML = '';
  let showingAll = false;

  const paint = (list) => {
    ul.innerHTML = '';
    const seen = new Set();
    for (const ing of list) {
      const key = `${ing.text.toLowerCase()}|${(ing.reason || '').toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const li = document.createElement('li');
      const cls =
        ing.sentiment === 'good'
          ? 'ingredient-good'
          : ing.sentiment === 'bad'
            ? 'ingredient-bad'
            : 'ingredient-neutral';
      li.className = cls;
      li.innerHTML = `<span>${escapeHtml(ing.text)}</span>${ing.reason ? `<span class="reason">${escapeHtml(ing.reason)}</span>` : ''}`;
      ul.appendChild(li);
    }
  };

  if (flagged.length) {
    heading.textContent = 'Flagged ingredients';
    paint(flagged);
    if (neutralGood.length && expandBtn) {
      expandBtn.classList.remove('hidden');
      expandBtn.textContent = 'Show all ingredients';
      expandBtn.setAttribute('aria-expanded', 'false');
      expandBtn.onclick = () => {
        showingAll = !showingAll;
        expandBtn.setAttribute('aria-expanded', String(showingAll));
        if (showingAll) {
          paint(ingredients);
          expandBtn.textContent = 'Show flagged only';
        } else {
          paint(flagged);
          expandBtn.textContent = 'Show all ingredients';
        }
      };
    } else {
      expandBtn?.classList.add('hidden');
    }
  } else {
    heading.textContent = 'Ingredients';
    paint(ingredients.slice(0, 8));
    if (ingredients.length > 8 && expandBtn) {
      expandBtn.classList.remove('hidden');
      expandBtn.onclick = () => {
        showingAll = !showingAll;
        expandBtn.setAttribute('aria-expanded', String(showingAll));
        paint(showingAll ? ingredients : ingredients.slice(0, 8));
        expandBtn.textContent = showingAll ? 'Show fewer' : 'Show all ingredients';
      };
    } else {
      expandBtn?.classList.add('hidden');
    }
  }
}

/**
 * @param {string} title
 */
function truncateTitle(title) {
  if (!title) return 'Product analysis';
  const clean = title.replace(/\s+/g, ' ').trim();
  if (clean.length <= 60) return clean;
  return clean.slice(0, 57) + '...';
}

/** @param {import('../shared/types.js').AnalysisResult} result */
function render(result) {
  closeGradePopover();
  hideAllSections();

  $('product-title').textContent = truncateTitle(result.title);
  const conf = $('confidence');
  conf.textContent = `Data confidence: ${result.confidence}`;
  conf.className = `confidence ${result.confidence}`;

  const low = $('low-confidence');
  if (result.message || result.confidence === 'low' || result.tips?.length) {
    low.classList.remove('hidden');
    low.replaceChildren();
    const main = document.createElement('p');
    main.textContent =
      result.message ||
      'Limited data available — scores may be incomplete.';
    low.appendChild(main);
    if (result.tips?.length) {
      const ul = document.createElement('ul');
      ul.className = 'tips-list';
      for (const tip of result.tips) {
        const li = document.createElement('li');
        li.textContent = tip;
        ul.appendChild(li);
      }
      low.appendChild(ul);
    }
  } else {
    low.classList.add('hidden');
  }

  $('disclaimer').textContent =
    result.disclaimer ||
    'Informational only — not medical or environmental certification.';
  const sourceBits = [];
  if (result.sources?.length) sourceBits.push(`Sources: ${result.sources.join(', ')}`);
  const en = result.enrichment;
  if (en) {
    if (en.offMatched) {
      const entry = en.offProductName ? ` (“${en.offProductName}”)` : '';
      sourceBits.push(
        en.offMatchedBy === 'name'
          ? `Open Food Facts: matched by brand and name${entry} — check it's this product`
          : `Open Food Facts: matched by barcode${entry}`
      );
    }
    else if (en.barcodesTried?.length)
      sourceBits.push(`Open Food Facts: no match (${en.barcodesTried.length} barcode(s) tried)`);
  }
  if (en?.ocrRan) {
    sourceBits.push(
      en.ocrOnDevice
        ? `Pack images read on this device: ${en.ocrImageCount || 0}`
        : `Pack images OCR: ${en.ocrImageCount || 0} read`
    );
  } else if (en && en.nutritionSource === 'ingredient_estimate')
    sourceBits.push('Pack images OCR: could not read label');
  if (en?.nutritionSource === 'label_ocr' && en.parsedNutrition) {
    const p = en.parsedNutrition;
    const bits = [];
    if (p.energy_kcal != null) bits.push(`${p.energy_kcal} kcal`);
    if (p.sugar_g != null) bits.push(`${p.sugar_g}g sugar`);
    if (bits.length) sourceBits.push(`Label nutrition: ${bits.join(', ')}`);
  }
  if (en?.sharedLabel) sourceBits.push('Nutrition read from this product’s pack photos');
  if (en?.bestNutritionImageId) {
    sourceBits.push(`From image: ${en.bestNutritionImageId}`);
  }
  if (en?.offMatched) sourceBits.push('Nutrition data © Open Food Facts contributors (ODbL)');
  if (en?.autoNutritionOcr && en?.labelTableDetected !== false) {
    sourceBits.push('Nutrition: auto-read from gallery label image');
  }
  if (en?.labelTableDetected === false && en?.nutritionSource === 'label_ocr') {
    sourceBits.push('Tip: select the nutrition table image in the gallery');
  }
  const clarity = en?.imageClarity?.[0];
  if (clarity?.width) {
    sourceBits.push(`Image: ${clarity.width}×${clarity.height}px (${clarity.rating || '?'})`);
  }
  $('sources').textContent = sourceBits.join(' · ');

  if (result.health) {
    $('health-section').classList.remove('hidden');
    const insufficient = Boolean(result.health.insufficientData);
    const estimated = Boolean(result.health.estimated || result.estimated) && !insufficient;
    const healthTotal = $('health-total');
    healthTotal.textContent = insufficient ? '—' : String(result.health.total);
    healthTotal.classList.toggle('score-na', insufficient);
    healthTotal.classList.toggle('score-estimated', estimated);
    applyScoreCircleBand(healthTotal, result.health.total, { na: insufficient });

    const labelEl = $('health-score-label');
    const hintEl = $('health-variant-hint');
    const hasVariants = result.variants?.length >= 2;
    if (hasVariants) {
      if (labelEl) labelEl.textContent = 'Health score';
      if (hintEl) {
        hintEl.classList.add('hidden');
        hintEl.textContent = '';
      }
      renderVariants(result.variants);
      const scoreHeader = document.querySelector('#health-section .score-header');
      if (scoreHeader) {
        scoreHeader.style.cursor = 'pointer';
        scoreHeader.title = 'Click to compare variants';
        scoreHeader.onclick = () => {
          const section = $('variants-section');
          if (section?._flipVariants) section._flipVariants();
        };
      }
    } else {
      const isProduce = Boolean(result.health.isFreshProduce);
      const portionText = result.health.portionGuidance?.text;
      if (labelEl) {
        labelEl.textContent = insufficient
          ? 'Health score unavailable'
          : isProduce
            ? 'Health score (fresh produce)'
            : estimated
              ? 'Health score (estimated)'
              : 'Health score';
      }
      if (hintEl) hintEl.classList.toggle('portion-note', isProduce && Boolean(portionText));
      if (insufficient && hintEl) {
        hintEl.classList.remove('hidden');
        hintEl.textContent = result.enrichment?.offNutritionSparse
          ? `Open Food Facts matched this ${
              result.enrichment?.offMatchedBy === 'name' ? 'product by name' : 'barcode'
            }, but the record is incomplete — not enough nutrients for a comparable score.`
          : 'Not enough nutrition or ingredient data for a reliable score on this listing.';
      } else if (isProduce && portionText && hintEl) {
        hintEl.classList.remove('hidden');
        hintEl.textContent = portionText;
      } else if (estimated && hintEl) {
        hintEl.classList.remove('hidden');
        const wholeFood =
          result.enrichment?.nutritionSource === 'whole_food_db' ||
          (result.enrichment?.nutritionSource === 'usda' &&
            /typical values for/i.test(result.message || ''));
        const categoryEstimate = result.enrichment?.nutritionSource === 'category_estimate';
        hintEl.textContent = wholeFood
          ? 'Typical values for this whole food (reference data) — not this pack’s nutrition label. Treat as approximate.'
          : categoryEstimate
            ? 'Estimated from typical values for this product type (no pack nutrition found) — treat as approximate.'
            : 'Estimated from the ingredient list (no official nutrition table found) — treat as approximate.';
      } else {
        hintEl?.classList.add('hidden');
      }
      $('variants-toggle')?.classList.add('hidden');
      $('variants-section')?.classList.add('hidden');
    }

    const grade = $('health-grade');
    if (result.health.grade && !insufficient) {
      const prefix = 'Grade';
      wireGradePill(
        grade,
        'health',
        result.health.grade,
        prefix,
        result.health.rationale,
        () => {
          $('health-rationale')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          const breakdownToggle = $('health-breakdown-toggle');
          const breakdown = $('health-breakdown');
          if (breakdown?.classList.contains('hidden') && breakdownToggle) {
            breakdownToggle.click();
          }
        }
      );
    } else {
      grade?.classList.add('hidden');
    }

    renderRationaleList($('health-rationale'), result.health.rationale);
    renderHealthBreakdown(result.health);

    const breakdown = $('health-breakdown');
    const breakdownToggle = $('health-breakdown-toggle');
    if (breakdown) {
      breakdown.classList.add('hidden');
      breakdown.setAttribute('aria-hidden', 'true');
    }
    if (breakdownToggle) {
      breakdownToggle.setAttribute('aria-expanded', 'false');
      breakdownToggle.textContent = 'Full breakdown';
      wireBreakdownToggle('health-breakdown-toggle', 'health-breakdown');
    }
  }

  if (result.eco) {
    $('eco-section').classList.remove('hidden');
    const noEcoScore = result.eco.insufficientData || result.eco.total == null;
    const estimatedEco = Boolean(result.eco.estimated || result.estimated) && !noEcoScore;
    const ecoTotal = $('eco-total');
    ecoTotal.textContent = noEcoScore ? 'N/A' : String(result.eco.total);
    ecoTotal.classList.toggle('eco-na', noEcoScore);
    ecoTotal.classList.toggle('score-estimated', estimatedEco);
    applyScoreCircleBand(ecoTotal, result.eco.total, { na: noEcoScore });
    const eg = $('eco-grade');
    const ecoLabel = document.querySelector('#eco-section .score-label');
    if (ecoLabel) {
      ecoLabel.textContent = noEcoScore
        ? 'Eco score unavailable'
        : estimatedEco
          ? 'Eco score (estimated)'
          : 'Eco score';
    }
    if (noEcoScore || !result.eco.grade) {
      eg.textContent = noEcoScore ? 'No score' : '';
      eg.classList.add('hidden');
      eg.onclick = null;
    } else {
      wireGradePill(eg, 'eco', result.eco.grade, 'Grade', result.eco.rationale, () => {
        $('eco-rationale')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }

    renderRationaleList($('eco-rationale'), result.eco.rationale);
  }

  if (result.ingredients?.length && !result.variants?.length) {
    renderFlaggedIngredients(result.ingredients);
  } else {
    $('ingredients-section')?.classList.add('hidden');
  }
}

function showError(msg) {
  hideAllSections();
  const err = $('error');
  err.classList.remove('hidden');
  err.textContent = msg;
}

/** @type {number | null} */
let activePanelTabId = null;

/**
 * @typedef {{ asin: string, title: string, thumb: string, url: string, state: string,
 *   kind: 'health' | 'eco' | null, score: number | null, grade: string | null,
 *   estimated: boolean, source: 'label' | 'off' | 'estimate' | null }} ListingItem
 */

/** @type {{ url: string, items: ListingItem[] } | null} product cards on the panel's tab */
let currentListing = null;
/** @type {'detail' | 'compare'} */
let panelView = 'detail';

const AMAZON_IMAGE_URL = /^https:\/\/(?:m\.media-amazon\.com|images-[a-z]{2}\.ssl-images-amazon\.com)\//;

/** @param {ListingItem} item */
function compareRow(item, rank) {
  const li = document.createElement('li');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'compare-item';
  btn.disabled = item.state !== 'done';

  const rankEl = document.createElement('span');
  rankEl.className = 'compare-rank';
  rankEl.textContent = rank ? String(rank) : '';

  const thumb = document.createElement('img');
  thumb.className = 'compare-thumb';
  thumb.alt = '';
  if (AMAZON_IMAGE_URL.test(item.thumb || '')) thumb.src = item.thumb;

  const text = document.createElement('span');
  text.className = 'compare-text';
  const title = document.createElement('span');
  title.className = 'compare-title';
  title.textContent = item.title || item.asin;
  const meta = document.createElement('span');
  meta.className = 'compare-meta';
  meta.textContent = [
    item.grade ? `Grade ${item.grade}` : '',
    { label: 'pack label', off: 'Open Food Facts', estimate: '≈ estimate' }[item.source] || '',
  ]
    .filter(Boolean)
    .join(' · ');
  text.append(title, meta);

  const score = document.createElement('span');
  score.className = `compare-score ${scoreBand(item.score) || ''}`;
  score.textContent =
    item.score != null ? String(item.score) : item.state === 'done' ? '?' : item.state === 'failed' ? '!' : '…';

  btn.append(rankEl, thumb, text, score);
  btn.addEventListener('click', () => openCompareItem(item.asin));
  li.appendChild(btn);
  return li;
}

/**
 * Listing pages: every product card on the page, best score first, health
 * (food) and eco (other goods) ranked separately.
 * @param {{ items: ListingItem[] }} listing
 */
function renderCompare(listing) {
  panelView = 'compare';
  closeGradePopover();
  hideAllSections();
  $('back-to-compare')?.classList.add('hidden');
  $('open-product')?.classList.add('hidden');
  $('refresh-analysis')?.classList.add('hidden');
  $('product-title').textContent = 'Compare products on this page';
  $('sources').textContent = '';

  const items = listing.items || [];
  const byScore = (a, b) => b.score - a.score;
  const health = items.filter((i) => i.kind === 'health' && i.score != null);
  const groups = [
    // An estimate isn't comparable with a score from real nutrition, so the two rank apart.
    ['Health score — from nutrition data', health.filter((i) => i.source !== 'estimate').sort(byScore), true],
    ['Health score — estimated (≈)', health.filter((i) => i.source === 'estimate').sort(byScore), true],
    ['Eco score — other products', items.filter((i) => i.kind === 'eco' && i.score != null).sort(byScore), true],
    ['Not enough data to score', items.filter((i) => i.state === 'done' && i.score == null), false],
    ['Scoring now', items.filter((i) => ['new', 'queued', 'scoring', 'paused'].includes(i.state)), false],
    ['Not loaded yet — scroll to them on the page', items.filter((i) => i.state === 'waiting'), false],
    ['Could not score (tap the badge on the page to retry)', items.filter((i) => i.state === 'failed'), false],
  ];
  const scored = items.filter((i) => i.score != null).length;

  const conf = $('confidence');
  conf.className = 'confidence';
  conf.textContent = `${scored} of ${items.length} products scored`;
  $('compare-note').textContent =
    'Nutrition comes from Open Food Facts (matched by barcode or brand and name) or a pack-label read where ' +
    'available; ≈ marks an estimate from the product page’s text. Opening a product reads its pack label.';

  const container = $('compare-groups');
  container.replaceChildren();
  for (const [heading, list, ranked] of groups) {
    if (!list.length) continue;
    const group = document.createElement('section');
    group.className = 'compare-group';
    const h2 = document.createElement('h2');
    h2.textContent = `${heading} (${list.length})`;
    const ol = document.createElement('ol');
    ol.className = 'compare-list';
    list.forEach((item, i) => ol.appendChild(compareRow(item, ranked ? i + 1 : 0)));
    group.append(h2, ol);
    container.appendChild(group);
  }
  $('compare-section').classList.remove('hidden');
}

/**
 * One product's full analysis; on a listing tab, with a way back to the list.
 * @param {object} result
 */
function showDetail(result) {
  panelView = 'detail';
  setRefreshBusy(false);
  render(result);
  const fromListing = Boolean(currentListing?.items?.length);
  $('back-to-compare')?.classList.toggle('hidden', !fromListing);
  // Refresh re-analyses the tab's product page, which a listing tab doesn't have.
  $('refresh-analysis')?.classList.toggle('hidden', fromListing);
  const open = $('open-product');
  const item = currentListing?.items?.find((i) => i.asin === result.asin);
  if (open) {
    open.classList.toggle('hidden', !fromListing || !item?.url);
    open.onclick = () => {
      if (activePanelTabId != null && item?.url) chrome.tabs.update(activePanelTabId, { url: item.url });
    };
  }
}

/** @param {string} asin */
function openCompareItem(asin) {
  chrome.runtime.sendMessage({ type: 'GET_LISTING_RESULT', asin }, (response) => {
    if (chrome.runtime.lastError || !response?.result) return;
    showDetail(response.result);
  });
}

function setRefreshBusy(busy) {
  const btn = $('refresh-analysis');
  if (!btn) return;
  btn.disabled = busy;
  btn.textContent = busy ? 'Refreshing…' : 'Refresh';
}

function showRefreshing() {
  hideAllSections();
  closeGradePopover();
  const conf = $('confidence');
  if (conf) {
    conf.textContent = 'Re-analyzing from scratch (cache bypassed)…';
    conf.className = 'confidence';
  }
  const loading = $('loading');
  if (loading) {
    loading.classList.remove('hidden');
    loading.textContent = 'Refreshing — reading pack images again…';
  }
}

function requestFreshAnalysis(tabId) {
  if (tabId == null) {
    showError('No active product tab.');
    return;
  }
  setRefreshBusy(true);
  showRefreshing();
  chrome.runtime.sendMessage({ type: 'REFRESH_ANALYSIS', tabId }, (response) => {
    if (chrome.runtime.lastError) {
      setRefreshBusy(false);
      showError(chrome.runtime.lastError.message || 'Refresh failed.');
      return;
    }
    if (!response?.ok) {
      setRefreshBusy(false);
      showError(response?.error || 'Refresh failed.');
      return;
    }
    // Result arrives via session storage when analysis finishes.
  });
}

function loadForTab(tabId) {
  activePanelTabId = tabId;
  chrome.runtime.sendMessage({ type: 'GET_LAST_ANALYSIS', tabId }, (response) => {
    if (chrome.runtime.lastError) {
      showError('Could not load analysis. Open an Amazon India product page first.');
      return;
    }
    currentListing = response?.listing?.items?.length ? response.listing : null;
    if (!response?.result && !currentListing) {
      $('loading')?.classList.remove('hidden');
      $('loading').textContent =
        'No analysis on this tab. Open an Amazon India product page and wait for the badge.';
      chrome.runtime.sendMessage({ type: 'PANEL_NO_DATA' }).catch(() => {});
      return;
    }
    chrome.runtime.sendMessage({ type: 'PANEL_CLAIM_TAB', tabId }).catch(() => {});
    setRefreshBusy(false);
    if (currentListing && (response.view !== 'detail' || !response.result)) renderCompare(currentListing);
    else showDetail(response.result);
  });
}

async function resolveOwnerTabId() {
  const ctx = await chrome.storage.session.get('panelContext');
  const fromSession = ctx.panelContext?.tabId;
  if (fromSession != null) return fromSession;

  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'GET_PANEL_CONTEXT' }, (response) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(response?.tabId ?? null);
    });
  });
}

async function load() {
  const ownerTabId = await resolveOwnerTabId();
  if (ownerTabId != null) {
    loadForTab(ownerTabId);
    return;
  }

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabId = tabs[0]?.id;
  if (tabId == null) {
    showError('No active tab.');
    return;
  }
  loadForTab(tabId);
}

/** Close panel when the user switches to a different tab in this window. */
function initTabSwitchGuard() {
  chrome.tabs.onActivated.addListener((activeInfo) => {
    if (activePanelTabId == null) return;
    if (activeInfo.tabId === activePanelTabId) return;
    window.close();
  });
}

function initCompareNavigation() {
  $('back-to-compare')?.addEventListener('click', () => {
    if (currentListing) renderCompare(currentListing);
  });
}

function initRefreshButton() {
  $('refresh-analysis')?.addEventListener('click', () => {
    if (activePanelTabId == null) {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        requestFreshAnalysis(tabs[0]?.id);
      });
      return;
    }
    requestFreshAnalysis(activePanelTabId);
  });
}

function initApiDevBar() {
  const bar = $('api-dev-bar');
  const select = $('api-mode-select');
  if (!bar || !select) return;

  chrome.runtime.sendMessage({ type: 'GET_API_CONFIG' }, (response) => {
    if (chrome.runtime.lastError || !response?.ok || !response.canOverride) return;
    bar.classList.remove('hidden');
    select.value = response.mode === 'production' ? 'production' : 'development';
    select.addEventListener('change', () => {
      const mode = select.value;
      chrome.runtime.sendMessage({ type: 'SET_API_OVERRIDE', mode }, (res) => {
        if (chrome.runtime.lastError || !res?.ok) return;
        if (activePanelTabId != null) {
          requestFreshAnalysis(activePanelTabId);
        }
      });
    });
  });
}

initGradePopover();
initCompareNavigation();
initRefreshButton();
initTabSwitchGuard();
initApiDevBar();
load();

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'PANEL_CLOSE') {
    window.close();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || activePanelTabId == null) return;
  const listingChange = changes[`tabListing:${activePanelTabId}`];
  if (listingChange) {
    const listing = listingChange.newValue;
    currentListing = listing?.items?.length ? listing : null;
    // Cards keep scoring while the list is open.
    if (panelView === 'compare' && currentListing) renderCompare(currentListing);
  }
  const key = `tabAnalysis:${activePanelTabId}`;
  if (changes[key]?.newValue?.result) {
    showDetail(changes[key].newValue.result);
  }
});
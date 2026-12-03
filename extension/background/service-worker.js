/**
 * MV3 service worker — cache, API, side panel (tab-scoped).
 */

import { getApiBaseUrl, getApiMode, API_BASE_URL_OVERRIDE_KEY } from '../shared/config.js';
import { closeOnDeviceOcr, readLabelsOnDevice, warmUpOnDeviceOcr } from './on-device-ocr.js';

/** Product-page analyses (may include pack-label OCR). */
const CACHE_PREFIX = 'analysis:v90:';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PRODUCT_ENTRIES = 200;
/** Listing-card scores (page text only, no OCR). */
const LISTING_PREFIX = 'listing:v4:';
const LISTING_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_LISTING_ENTRIES = 400;
/** Older cache generations, removed on install/update. */
const CACHE_FAMILIES = ['analysis:', 'listing:'];

const PANEL_CONTEXT_KEY = 'panelContext';

/** @type {number | null} Tab that owns the open side panel (mirrors session; SW may sleep) */
let panelTabId = null;
/** @type {number | null} Window where the panel was opened */
let panelWindowId = null;

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});

chrome.action.onClicked.addListener((tab) => {
  if (!tab?.id) return;
  rememberPanelContext(tab.id).then(async () => {
    await setPanelForTab(tab.id);
    openSidePanelNow(tab.id);
  });
});

chrome.runtime.onInstalled.addListener(() => {
  console.log('[EcoHealth] Extension installed');
  chrome.sidePanel
    .setOptions({ path: 'sidepanel/panel.html', enabled: true })
    .catch(() => {});
  clearAnalysisCache().catch(() => {});
});

if (chrome.sidePanel?.onClosed) {
  chrome.sidePanel.onClosed.addListener(() => {
    clearPanelContext().catch(() => {});
  });
}

/**
 * @returns {Promise<{ tabId: number | null, windowId: number | null }>}
 */
async function getPanelContext() {
  const data = await chrome.storage.session.get(PANEL_CONTEXT_KEY);
  const ctx = data[PANEL_CONTEXT_KEY];
  if (ctx?.tabId != null) {
    panelTabId = ctx.tabId;
    panelWindowId = ctx.windowId ?? null;
    return { tabId: ctx.tabId, windowId: ctx.windowId ?? null };
  }
  return { tabId: panelTabId, windowId: panelWindowId };
}

async function clearPanelContext() {
  panelTabId = null;
  panelWindowId = null;
  await chrome.storage.session.remove(PANEL_CONTEXT_KEY);
}

/**
 * @param {number} tabId
 */
async function setPanelForTab(tabId) {
  await chrome.sidePanel.setOptions({
    path: 'sidepanel/panel.html',
    enabled: true,
  });
  await chrome.sidePanel.setOptions({
    tabId,
    path: 'sidepanel/panel.html',
    enabled: true,
  });
}

/**
 * Close the side panel when the user leaves the product tab.
 * @param {number | null} tabId
 * @param {number | null} windowId
 */
async function closeSidePanel(tabId, windowId) {
  if (chrome.sidePanel?.close) {
    if (tabId != null) {
      try {
        await chrome.sidePanel.close({ tabId });
        return;
      } catch {
        /* fall through */
      }
    }
    if (windowId != null) {
      try {
        await chrome.sidePanel.close({ windowId });
        return;
      } catch {
        /* fall through */
      }
    }
  }

  if (tabId != null) {
    try {
      await chrome.sidePanel.setOptions({ tabId, enabled: false });
    } catch {
      /* ignore */
    }
  }
  try {
    await chrome.sidePanel.setOptions({ enabled: false });
  } catch {
    /* ignore */
  }

  chrome.runtime.sendMessage({ type: 'PANEL_CLOSE' }).catch(() => {});
}

/**
 * @param {number} tabId
 */
async function rememberPanelContext(tabId) {
  panelTabId = tabId;
  try {
    const tab = await chrome.tabs.get(tabId);
    panelWindowId = tab.windowId ?? null;
  } catch {
    panelWindowId = null;
  }
  await chrome.storage.session.set({
    [PANEL_CONTEXT_KEY]: { tabId, windowId: panelWindowId },
  });
}

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  const { tabId: ownerTabId, windowId: ownerWindowId } = await getPanelContext();
  if (ownerTabId == null) return;
  if (activeInfo.tabId === ownerTabId) return;

  await closeSidePanel(ownerTabId, ownerWindowId);
  await clearPanelContext();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  // Per-tab state would otherwise pile up in the 10 MB session store.
  chrome.storage.session
    .remove([`tabAnalysis:${tabId}`, `tabListing:${tabId}`, `tabPanelView:${tabId}`])
    .catch(() => {});
  getPanelContext().then(({ tabId: ownerTabId, windowId: ownerWindowId }) => {
    if (tabId !== ownerTabId) return;
    closeSidePanel(tabId, ownerWindowId).catch(() => {});
    clearPanelContext().catch(() => {});
  });
});

/** Preserve user-gesture when opening from content-script click via port.connect */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ecohealth-open-panel') return;
  const tabId = port.sender?.tab?.id;
  if (tabId == null) return;
  rememberPanelContext(tabId).then(() => {
    openSidePanelNow(tabId);
    setPanelForTab(tabId).catch((e) => console.warn('[EcoHealth] panel options', e));
  });
});

/**
 * @param {string} asin
 * @returns {Promise<import('../shared/types.js').AnalysisResult | null>}
 */
async function getCached(asin) {
  const key = `${CACHE_PREFIX}${asin}`;
  const data = await chrome.storage.local.get(key);
  const entry = data[key];
  if (!entry || Date.now() - entry.ts > CACHE_TTL_MS) return null;
  return entry.result;
}

/** @type {Promise<void>} Serializes cache writes so index updates never race. */
let cacheWrites = Promise.resolve();

/**
 * Store results under `prefix + asin`, keeping the newest `max` per prefix.
 * chrome.storage.local has a 10 MB quota; an unbounded cache eventually made
 * every write — and so every analysis — fail. A failed write is only logged.
 * @param {string} prefix
 * @param {Array<[string, object]>} entries [asin, result] pairs
 * @param {number} max
 */
function putCached(prefix, entries, max) {
  cacheWrites = cacheWrites
    .then(async () => {
      const indexKey = `${prefix}index`;
      const now = Date.now();
      const index = (await chrome.storage.local.get(indexKey))[indexKey] || {};
      /** @type {Record<string, unknown>} */
      const writes = {};
      for (const [asin, result] of entries) {
        writes[prefix + asin] = { ts: now, result };
        index[asin] = now;
      }
      const asins = Object.keys(index);
      const evicted =
        asins.length > max ? asins.sort((a, b) => index[a] - index[b]).slice(0, asins.length - max) : [];
      for (const asin of evicted) delete index[asin];
      writes[indexKey] = index;
      if (evicted.length) await chrome.storage.local.remove(evicted.map((asin) => prefix + asin));
      await chrome.storage.local.set(writes);
    })
    .catch((e) => console.warn('[EcoHealth] cache write failed', e?.message || e));
  return cacheWrites;
}

/**
 * @param {string} asin
 * @param {import('../shared/types.js').AnalysisResult} result
 */
async function setCached(asin, result) {
  await putCached(CACHE_PREFIX, [[asin, result]], MAX_PRODUCT_ENTRIES);
}

/**
 * Best stored result per ASIN: a product-page analysis (may have read the pack
 * label) wins over a listing-card score. `_storedAt` tells a listing whether a
 * product page has been analysed again since.
 * @param {string[]} asins
 * @returns {Promise<Record<string, object>>}
 */
async function getStoredResults(asins) {
  const data = await chrome.storage.local.get(
    asins.flatMap((asin) => [CACHE_PREFIX + asin, LISTING_PREFIX + asin])
  );
  const now = Date.now();
  /** @type {Record<string, object>} */
  const out = {};
  for (const asin of asins) {
    const product = data[CACHE_PREFIX + asin];
    const card = data[LISTING_PREFIX + asin];
    if (product && now - product.ts <= CACHE_TTL_MS) {
      out[asin] = { ...product.result, _source: 'product', _storedAt: product.ts };
    } else if (card && now - card.ts <= LISTING_TTL_MS) {
      out[asin] = { ...card.result, _source: 'listing', _storedAt: card.ts };
    }
  }
  return out;
}

/**
 * Panel copy of a payload: pack images (several MB of base64) would overflow
 * the 10 MB session store, and the panel never reads them.
 * @param {object | undefined} payload
 */
function panelPayload(payload) {
  if (!payload) return payload;
  const { productImageBuffers, productImageClarity, browserLabelReads, ...rest } = payload;
  return rest;
}

/**
 * @param {number} tabId
 * @param {object} data
 */
async function setTabAnalysis(tabId, data) {
  const key = `tabAnalysis:${tabId}`;
  await chrome.storage.session.set({
    // savedAt makes every save a change the panel hears about: a refresh that
    // finds the same result must still end its "Refreshing…" state.
    [key]: { ...data, payload: panelPayload(data.payload), savedAt: Date.now() },
    panelTabId: tabId,
  });
}

/**
 * @param {number} tabId
 */
async function getTabAnalysis(tabId) {
  const key = `tabAnalysis:${tabId}`;
  const data = await chrome.storage.session.get(key);
  return data[key] || null;
}

/**
 * @param {import('../shared/types.js').ProductPayload} payload
 * @returns {Promise<import('../shared/types.js').AnalysisResult>}
 */
let lastWakeAt = 0;
/** @type {Promise<boolean> | null} */
let wakeInFlight = null;
const WAKE_FRESH_MS = 60_000;
// Chrome stops an extension service worker whose fetch() waits more than 30s
// for a response, so a sleeping server's cold start (up to about a minute on
// Render's free tier) is waited out in short polls, not one long request.
const WAKE_ATTEMPT_MS = 25_000;
const WAKE_BUDGET_MS = 100_000;
const WAKE_POLL_GAP_MS = 2_000;

/**
 * Ping the server until it answers or the budget runs out.
 * @returns {Promise<boolean>} whether the server answered
 */
async function wakeBackend() {
  // Only actually ping once per minute; dedupe concurrent callers (Phase 1/2
  // retries, listing batches) so a cold start is waited out once.
  if (Date.now() - lastWakeAt < WAKE_FRESH_MS) return true;
  if (wakeInFlight) return wakeInFlight;
  wakeInFlight = (async () => {
    const deadline = Date.now() + WAKE_BUDGET_MS;
    let lastError = '';
    try {
      while (Date.now() < deadline) {
        // An extension API call resets the worker's idle timer between polls.
        await chrome.runtime.getPlatformInfo().catch(() => {});
        const base = await getApiBaseUrl();
        try {
          const res = await fetch(`${base}/v1/health`, {
            signal: AbortSignal.timeout(Math.min(WAKE_ATTEMPT_MS, Math.max(1_000, deadline - Date.now()))),
          });
          if (res.ok) {
            lastWakeAt = Date.now();
            return true;
          }
          lastError = `health ${res.status}`;
        } catch (e) {
          lastError = String(e?.message || e);
        }
        await new Promise((r) => setTimeout(r, WAKE_POLL_GAP_MS));
      }
      console.warn('[EcoHealth] backend wake gave up:', lastError);
      return false;
    } finally {
      wakeInFlight = null;
    }
  })();
  return wakeInFlight;
}

async function fetchAnalysis(payload) {
  await wakeBackend();
  const base = await getApiBaseUrl();
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${base}/v1/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(payload.productImageBuffers?.length ? 28_000 : 20_000),
      });
      if (!res.ok) {
        const err = await res.text();
        throw new Error(err || `API ${res.status}`);
      }
      return res.json();
    } catch (e) {
      lastErr = e;
      if (attempt === 0) {
        console.warn('[EcoHealth] analyze retry after', e?.message || e);
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
    }
  }
  throw lastErr;
}

/**
 * Score listing cards from page data (no OCR). Falls back to one request per
 * product on a backend that predates the batch route.
 * matchOnly (search-card titles, before any product page loads) returns only
 * Open Food Facts matches scored; on a backend without that option every
 * other card comes back unmatched too, never as a title-only estimate.
 * @param {object[]} payloads
 * @param {{ matchOnly?: boolean }} [options]
 * @returns {Promise<Array<{ asin: string, result?: object, error?: string, unmatched?: boolean }>>}
 */
async function analyzeBatchRemote(payloads, options = {}) {
  const matchOnly = options.matchOnly === true;
  await wakeBackend();
  const base = await getApiBaseUrl();
  const res = await fetch(`${base}/v1/analyze/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(matchOnly ? { items: payloads, matchOnly } : { items: payloads }),
    signal: AbortSignal.timeout(45_000),
  });
  if (res.status === 404 && matchOnly) return payloads.map((p) => ({ asin: p.asin, unmatched: true }));
  if (res.status === 404) {
    const results = [];
    for (const payload of payloads) {
      try {
        results.push({ asin: payload.asin, result: await fetchAnalysis({ ...payload, skipImageOcr: true }) });
      } catch (e) {
        results.push({ asin: payload.asin, error: String(e?.message || e) });
      }
    }
    return results;
  }
  if (!res.ok) throw Object.assign(new Error((await res.text()) || `API ${res.status}`), { status: res.status });
  const results = (await res.json()).results || [];
  if (!matchOnly) return results;
  return results.map((r) =>
    r.result?.enrichment?.nutritionSource === 'open_food_facts' ? r : { asin: r.asin, unmatched: true }
  );
}

/**
 * Start a deep analysis (pack-image OCR) as a server job.
 * @param {object} payload
 * @returns {Promise<{ unsupported?: true, busy?: true, job?: { jobId: string, status: string, result?: object, error?: string } }>}
 */
async function submitDeepAnalysis(payload) {
  await wakeBackend();
  const base = await getApiBaseUrl();
  const res = await fetch(`${base}/v1/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    // Uploading the pack images is the slow part on a weak connection.
    signal: AbortSignal.timeout(90_000),
  });
  if (res.status === 404) return { unsupported: true };
  if (res.status === 503) return { busy: true };
  if (!res.ok) throw new Error((await res.text()) || `API ${res.status}`);
  return { job: await res.json() };
}

/**
 * @param {string} jobId
 * @returns {Promise<{ jobId: string, status: string, result?: object, error?: string }>}
 */
async function pollDeepAnalysis(jobId) {
  const base = await getApiBaseUrl();
  const res = await fetch(`${base}/v1/jobs/${encodeURIComponent(jobId)}`, {
    signal: AbortSignal.timeout(20_000),
  });
  // Server restarted (free tier spins down) or the job expired.
  if (res.status === 404) return { jobId, status: 'error', error: 'Job no longer exists' };
  if (!res.ok) throw new Error(`API ${res.status}`);
  return res.json();
}

/**
 * Cache a finished analysis and, when `publish`, hand it to the tab's panel.
 * @param {{ asin: string, title?: string }} payload
 * @param {object} result
 * @param {number | undefined} tabId
 * @param {boolean} [publish]
 */
async function recordResult(payload, result, tabId, publish = true) {
  result.asin = payload.asin;
  result.title = result.title || payload.title;
  delete result._fromExtensionCache;
  const cacheable =
    result.enrichment?.nutritionSource === 'label_ocr' ||
    result.enrichment?.nutritionSource === 'open_food_facts' ||
    result.enrichment?.nutritionSource === 'pack_label_partial' ||
    (result.confidence && result.confidence !== 'low' && result.enrichment?.nutritionSource !== 'ingredient_estimate');
  if (cacheable) await setCached(payload.asin, result);

  if (tabId != null && publish) {
    await setTabAnalysis(tabId, { asin: payload.asin, result, payload });
    chrome.tabs
      .sendMessage(tabId, { type: 'ANALYSIS_UPDATED', asin: payload.asin, result })
      .catch(() => {});
  }
  return result;
}

async function clearCachedAsin(asin) {
  if (!asin) return;
  await chrome.storage.local.remove(`${CACHE_PREFIX}${asin}`);
}

/**
 * @param {import('../shared/types.js').ProductPayload} payload
 * @param {number | undefined} tabId
 */
async function analyzeProduct(payload, tabId, forceRefresh = false, publish = true) {
  if (forceRefresh && payload?.asin) {
    await clearCachedAsin(payload.asin);
  }
  if (!forceRefresh) {
    const cached = await getCached(payload.asin);
    if (cached) {
      console.info('[EcoHealth] extension cache hit for', payload.asin);
      const cachedResult = { ...cached, _fromExtensionCache: true };
      if (tabId != null && publish) {
        await setTabAnalysis(tabId, { asin: payload.asin, result: cachedResult, payload });
        chrome.tabs
          .sendMessage(tabId, { type: 'ANALYSIS_UPDATED', asin: payload.asin, result: cachedResult })
          .catch(() => {});
      }
      return cachedResult;
    }
  }

  // Forward forceRefresh so the backend also bypasses its (short-lived) cache on
  // a manual retry; otherwise it would return the same cached weak result.
  const result = await fetchAnalysis(forceRefresh ? { ...payload, forceRefresh: true } : payload);
  return recordResult(payload, result, tabId, publish);
}

async function clearAnalysisCache() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => CACHE_FAMILIES.some((family) => k.startsWith(family)));
  if (keys.length) {
    await chrome.storage.local.remove(keys);
  }
  await chrome.storage.session.clear();
}

/**
 * @param {number} tabId
 */
function openSidePanelNow(tabId) {
  try {
    chrome.sidePanel.open({ tabId });
  } catch (e) {
    console.error('[EcoHealth] sidePanel.open failed', e);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'WAKE_BACKEND') {
    wakeBackend().then((awake) => sendResponse({ ok: awake })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // On-device label reading (on-device-ocr.js); the content script falls back
  // to the server's read when the answer isn't ok.
  if (message.type === 'READ_LABELS_ON_DEVICE' && Array.isArray(message.photos)) {
    readLabelsOnDevice(message.photos)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, reason: 'failed', error: String(e?.message || e) }));
    return true;
  }

  if (message.type === 'OCR_WARMUP') {
    warmUpOnDeviceOcr().catch(() => {});
    return false;
  }

  if (message.type === 'OCR_OFFSCREEN_IDLE') {
    closeOnDeviceOcr();
    return false;
  }

  if (message.type === 'ANALYZE_PRODUCT') {
    const tabId = sender.tab?.id;
    analyzeProduct(
      message.payload,
      tabId,
      Boolean(message.forceRefresh),
      message.publish !== false
    )
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => {
        console.error('[EcoHealth] analyze failed', err);
        sendResponse({ ok: false, error: String(err.message || err) });
      });
    return true;
  }

  if (message.type === 'ANALYZE_BATCH' && Array.isArray(message.payloads)) {
    (async () => {
      const results = await analyzeBatchRemote(message.payloads, { matchOnly: message.matchOnly === true });
      const titles = new Map(message.payloads.map((p) => [p.asin, p.title]));
      const scored = results.filter((r) => r.asin && r.result);
      for (const r of scored) {
        r.result.asin = r.asin;
        r.result.title = r.result.title || titles.get(r.asin);
      }
      await putCached(
        LISTING_PREFIX,
        scored.map((r) => [r.asin, r.result]),
        MAX_LISTING_ENTRIES
      );
      sendResponse({ ok: true, results });
    })().catch((err) => {
      console.warn('[EcoHealth] listing batch failed', err?.message || err);
      // A 4xx means the server read the request and turned it down: sending
      // it again won't help. Anything else (offline, timeout, 5xx) may pass
      // on a later try.
      const status = err?.status;
      const retryable = !(status >= 400 && status < 500) || status === 408 || status === 429;
      sendResponse({ ok: false, error: String(err?.message || err), retryable });
    });
    return true;
  }

  if (message.type === 'GET_LISTING_CACHE' && Array.isArray(message.asins)) {
    getStoredResults(message.asins)
      .then((results) => sendResponse({ ok: true, results }))
      .catch(() => sendResponse({ ok: true, results: {} }));
    return true;
  }

  if (message.type === 'GET_LISTING_RESULT' && message.asin) {
    getStoredResults([message.asin])
      .then((results) => sendResponse({ ok: true, result: results[message.asin] || null }))
      .catch(() => sendResponse({ ok: true, result: null }));
    return true;
  }

  if (message.type === 'LISTING_UPDATE' && Array.isArray(message.items)) {
    const tabId = sender.tab?.id;
    if (tabId == null) return false;
    (async () => {
      const key = `tabListing:${tabId}`;
      const previous = (await chrome.storage.session.get(key))[key];
      /** @type {Record<string, unknown>} */
      const writes = { [key]: { url: message.url, items: message.items, updatedAt: Date.now() } };
      // A new listing page opens on its compare list, not the last product viewed.
      if (previous?.url !== message.url) writes[`tabPanelView:${tabId}`] = 'compare';
      await chrome.storage.session.set(writes);
      sendResponse({ ok: true });
    })().catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (message.type === 'SUBMIT_DEEP_ANALYSIS' && message.payload) {
    const tabId = sender.tab?.id;
    (async () => {
      const submitted = await submitDeepAnalysis(message.payload);
      const job = submitted.job;
      if (job?.status === 'done' && job.result) {
        job.result = await recordResult(message.payload, job.result, tabId, message.publish !== false);
      }
      sendResponse({ ok: true, ...submitted });
    })().catch((err) => {
      console.warn('[EcoHealth] deep analysis submit failed', err?.message || err);
      sendResponse({ ok: false, error: String(err?.message || err) });
    });
    return true;
  }

  if (message.type === 'POLL_DEEP_ANALYSIS' && message.jobId && message.meta?.asin) {
    const tabId = sender.tab?.id;
    (async () => {
      const job = await pollDeepAnalysis(message.jobId);
      if (job.status === 'done' && job.result) {
        job.result = await recordResult(message.meta, job.result, tabId, message.publish !== false);
      }
      sendResponse({ ok: true, job });
    })().catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  if (message.type === 'PUBLISH_ANALYSIS_RESULT') {
    const tabId = sender.tab?.id;
    if (tabId == null || !message.result || !message.asin) {
      sendResponse({ ok: false, error: 'Missing tab, ASIN, or result' });
      return false;
    }
    (async () => {
      await setTabAnalysis(tabId, {
        asin: message.asin,
        result: message.result,
        payload: message.payload,
      });
      sendResponse({ ok: true });
    })().catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (message.type === 'OPEN_PANEL') {
    const tabId = sender.tab?.id;
    if (tabId == null) {
      sendResponse({ ok: false, error: 'No tab id' });
      return false;
    }

    rememberPanelContext(tabId);
    openSidePanelNow(tabId);

    (async () => {
      try {
        if (message.result && message.asin) {
          await setTabAnalysis(tabId, {
            asin: message.asin,
            result: message.result,
            payload: message.payload,
          });
        }
        // Listing pages open either one card's details or the compare list.
        await chrome.storage.session.set({
          [`tabPanelView:${tabId}`]: message.view || (message.result ? 'detail' : 'compare'),
        });
        await setPanelForTab(tabId);
        sendResponse({ ok: true });
      } catch (e) {
        console.error('[EcoHealth] OPEN_PANEL setup failed', e);
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (message.type === 'PANEL_CLAIM_TAB' && message.tabId != null) {
    rememberPanelContext(message.tabId);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'PANEL_NO_DATA') {
    (async () => {
      const { tabId: ownerTabId, windowId: ownerWindowId } = await getPanelContext();
      await closeSidePanel(ownerTabId, ownerWindowId);
      await clearPanelContext();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'GET_PANEL_CONTEXT') {
    (async () => {
      const ctx = await getPanelContext();
      sendResponse({ ok: true, ...ctx });
    })();
    return true;
  }

  if (message.type === 'GET_API_CONFIG') {
    (async () => {
      const baseUrl = await getApiBaseUrl();
      const mode = await getApiMode();
      const canOverride = !chrome.runtime.getManifest().update_url;
      sendResponse({ ok: true, baseUrl, mode, canOverride });
    })();
    return true;
  }

  if (message.type === 'SET_API_OVERRIDE' && message.mode) {
    (async () => {
      if (chrome.runtime.getManifest().update_url) {
        sendResponse({ ok: false, error: 'Store installs always use production API.' });
        return;
      }
      const mode = message.mode;
      if (mode === 'production' || mode === 'development') {
        await chrome.storage.local.set({ [API_BASE_URL_OVERRIDE_KEY]: mode });
      } else if (mode === 'auto') {
        await chrome.storage.local.remove(API_BASE_URL_OVERRIDE_KEY);
      }
      const baseUrl = await getApiBaseUrl();
      sendResponse({ ok: true, baseUrl, mode: await getApiMode() });
    })();
    return true;
  }

  if (message.type === 'GET_LAST_ANALYSIS') {
    const tabId = message.tabId;
    (async () => {
      if (tabId == null) {
        sendResponse({ ok: true, result: null });
        return;
      }
      const data = await getTabAnalysis(tabId);
      const extra = await chrome.storage.session.get([`tabListing:${tabId}`, `tabPanelView:${tabId}`]);
      sendResponse({
        ok: true,
        ...data,
        listing: extra[`tabListing:${tabId}`] || null,
        view: extra[`tabPanelView:${tabId}`] || null,
      });
    })();
    return true;
  }

  if (message.type === 'REFRESH_ANALYSIS') {
    const tabId = message.tabId;
    (async () => {
      if (tabId == null) {
        sendResponse({ ok: false, error: 'No tab id' });
        return;
      }
      const data = await getTabAnalysis(tabId);
      const asin = data?.asin || data?.payload?.asin || data?.result?.asin;
      if (asin) await clearCachedAsin(asin);
      try {
        await chrome.tabs.sendMessage(tabId, { type: 'FORCE_REFRESH_ANALYSIS' });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({
          ok: false,
          error:
            'Could not reach the product page. Make sure an Amazon India product tab is active, then try again.',
        });
      }
    })();
    return true;
  }

  return false;
});

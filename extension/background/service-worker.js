/**
 * MV3 service worker — cache, API, side panel (tab-scoped).
 */

import { getApiBaseUrl, getApiMode, API_BASE_URL_OVERRIDE_KEY } from '../shared/config.js';

const CACHE_PREFIX = 'analysis:v74:';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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

/**
 * @param {string} asin
 * @param {import('../shared/types.js').AnalysisResult} result
 */
async function setCached(asin, result) {
  const key = `${CACHE_PREFIX}${asin}`;
  await chrome.storage.local.set({ [key]: { ts: Date.now(), result } });
}

/**
 * @param {number} tabId
 * @param {object} data
 */
async function setTabAnalysis(tabId, data) {
  const key = `tabAnalysis:${tabId}`;
  await chrome.storage.session.set({ [key]: data, panelTabId: tabId });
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
/** @type {Promise<void> | null} */
let wakeInFlight = null;
const WAKE_FRESH_MS = 60_000;

async function wakeBackend() {
  // Only actually ping once per minute; dedupe concurrent callers (Phase 1/2
  // retries) so a cold start doesn't trigger several 90s health pings.
  if (Date.now() - lastWakeAt < WAKE_FRESH_MS) return;
  if (wakeInFlight) return wakeInFlight;
  wakeInFlight = (async () => {
    try {
      const base = await getApiBaseUrl();
      await fetch(`${base}/v1/health`, { signal: AbortSignal.timeout(90_000) });
      lastWakeAt = Date.now();
    } catch (e) {
      console.warn('[EcoHealth] backend wake', e?.message || e);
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
        signal: AbortSignal.timeout(payload.productImageBuffers?.length ? 90_000 : 45_000),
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
        try {
          chrome.tabs.sendMessage(tabId, {
            type: 'ANALYSIS_UPDATED',
            asin: payload.asin,
            result: cachedResult,
          });
        } catch {
          // Content script may not be ready yet.
        }
      }
      return cachedResult;
    }
  }

  // Forward forceRefresh so the backend also bypasses its (short-lived) cache on
  // a manual retry; otherwise it would return the same cached weak result.
  const result = await fetchAnalysis(forceRefresh ? { ...payload, forceRefresh: true } : payload);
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
    try {
      chrome.tabs.sendMessage(tabId, {
        type: 'ANALYSIS_UPDATED',
        asin: payload.asin,
        result,
      });
    } catch {
      // Content script may not be ready yet.
    }
  }

  return result;
}

async function clearAnalysisCache() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX));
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
    wakeBackend().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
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
      sendResponse({ ok: true, ...data });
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

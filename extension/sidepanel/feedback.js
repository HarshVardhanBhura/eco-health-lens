/**
 * "Send feedback" in the side panel footer: a short form whose message — with
 * the product on screen and its scores, unless the user unticks that — goes to
 * the backend's POST /v1/feedback, which files it as a GitHub issue.
 */
import { getApiBaseUrl } from '../shared/config.js';

/** The free backend can take most of a minute to wake up. */
const SEND_TIMEOUT_MS = 90_000;

/** @param {string} id */
const $ = (id) => document.getElementById(id);

/** @param {string} text @param {number} max */
const truncate = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The tab this panel belongs to, looked up as panel.js does. */
async function ownerTabId() {
  const { panelContext } = await chrome.storage.session.get('panelContext');
  if (panelContext?.tabId != null) return panelContext.tabId;
  const response = await chrome.runtime.sendMessage({ type: 'GET_PANEL_CONTEXT' });
  return response?.tabId ?? null;
}

/**
 * The analysis on screen when the panel shows one product (not the list of
 * products on a search page), or null.
 */
async function productOnScreen() {
  try {
    const tabId = await ownerTabId();
    if (tabId == null) return null;
    const response = await chrome.runtime.sendMessage({ type: 'GET_LAST_ANALYSIS', tabId });
    const listing = response?.listing?.items?.length ? response.listing : null;
    if (!response?.result || (listing && response.view !== 'detail')) return null;
    return response.result;
  } catch {
    return null;
  }
}

/** What the issue shows about the product: its identity and the scores on screen. */
function summarize(result) {
  const part = (s) => (s?.grade ? { grade: s.grade, total: s.total ?? null } : null);
  return {
    asin: result.asin || null,
    title: result.title || null,
    health: part(result.health),
    eco: part(result.eco),
    confidence: result.confidence || null,
    productType: result.productType || null,
    nutritionSource: result.enrichment?.nutritionSource || null,
  };
}

const openButton = $('feedback-open');
const section = $('feedback-section');
const form = /** @type {HTMLFormElement} */ ($('feedback-form'));
const kind = /** @type {HTMLSelectElement} */ ($('feedback-kind'));
const message = /** @type {HTMLTextAreaElement} */ ($('feedback-message'));
const count = $('feedback-count');
const productRow = $('feedback-product-row');
const productName = $('feedback-product-name');
const include = /** @type {HTMLInputElement} */ ($('feedback-include-product'));
const send = /** @type {HTMLButtonElement} */ ($('feedback-send'));
const status = $('feedback-status');

/** @type {ReturnType<typeof summarize> | null} */
let product = null;

/** @param {string} text @param {'' | 'ok' | 'error'} [tone] */
function setStatus(text, tone = '') {
  status.textContent = text;
  status.dataset.tone = tone;
}

async function openForm() {
  section.classList.remove('hidden');
  openButton.setAttribute('aria-expanded', 'true');
  setStatus('');
  message.focus();
  const result = await productOnScreen();
  product = result ? summarize(result) : null;
  productRow.classList.toggle('hidden', !product);
  if (product) productName.textContent = product.title ? `“${truncate(product.title, 60)}”` : 'this product';
}

function closeForm() {
  section.classList.add('hidden');
  openButton.setAttribute('aria-expanded', 'false');
}

openButton.addEventListener('click', () => (section.classList.contains('hidden') ? openForm() : closeForm()));
$('feedback-cancel').addEventListener('click', closeForm);
message.addEventListener('input', () => {
  count.textContent = String(message.value.length);
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = message.value.trim();
  if (text.length < 3) {
    setStatus('Please write a little more.', 'error');
    message.focus();
    return;
  }
  send.disabled = true;
  setStatus('Sending…');
  try {
    const base = await getApiBaseUrl();
    const res = await fetch(`${base}/v1/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: kind.value,
        message: text,
        product: include.checked ? product : null,
        extensionVersion: chrome.runtime.getManifest().version,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      setStatus(body.reference ? `Thanks — sent (reference #${body.reference}).` : 'Thanks — sent.', 'ok');
      message.value = '';
      count.textContent = '0';
    } else if (res.status === 503) {
      setStatus("Feedback isn't switched on for this server yet.", 'error');
    } else if (res.status === 429) {
      setStatus('Too much feedback right now. Please try again later.', 'error');
    } else {
      setStatus(body.error || "Couldn't send it. Please try again later.", 'error');
    }
  } catch {
    setStatus("Couldn't reach the server. Please try again in a minute.", 'error');
  } finally {
    send.disabled = false;
  }
});

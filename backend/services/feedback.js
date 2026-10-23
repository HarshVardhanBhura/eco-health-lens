/**
 * Feedback from the extension's side panel, filed as GitHub issues.
 *
 * Issues go to the repository named by FEEDBACK_GITHUB_REPO ("owner/name"),
 * created with FEEDBACK_GITHUB_TOKEN: a fine-grained token with Issues read and
 * write on that repository only. The token stays on the server; without both
 * settings the route answers 503 and the side panel says feedback is off.
 *
 * Anyone can call the route (CORS only keeps other web pages out), so what users
 * write is untrusted: it is length- and rate-limited, and escaped so it cannot
 * @-mention people, embed HTML, or render as links or images in the issue.
 */
import { createHash } from 'crypto';
import { isAllowedOrigin } from '../httpPolicy.js';

/** Largest feedback request body; the route reads no more than this. */
export const FEEDBACK_MAX_BYTES = 16 * 1024;

const MESSAGE_MIN = 3;
const MESSAGE_MAX = 2000;
const TITLE_MAX = 120;
const LABEL = 'user-feedback';
const GITHUB_TIMEOUT_MS = 10_000;
const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** What the side panel asks the user to pick, and how the issue names it. */
export const FEEDBACK_KINDS = {
  wrong_score: 'Wrong score',
  wrong_nutrition: 'Wrong nutrition values',
  bug: 'Something is broken',
  idea: 'Idea or suggestion',
  other: 'Other',
};

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const ASIN_RE = /^[A-Z0-9]{10}$/;
const GRADE_RE = /^[A-E]$/;
const SOURCE_RE = /^[a-z_]{1,40}$/;
const VERSION_RE = /^\d{1,4}(?:\.\d{1,5}){0,3}$/;
const CONFIDENCE = new Set(['high', 'medium', 'low']);
const PRODUCT_TYPES = new Set(['food', 'non_food', 'ambiguous']);

const DEFAULT_CONFIG = {
  token: process.env.FEEDBACK_GITHUB_TOKEN || '',
  repo: process.env.FEEDBACK_GITHUB_REPO || '',
  api: (process.env.FEEDBACK_GITHUB_API || 'https://api.github.com').replace(/\/+$/, ''),
};

/**
 * Sliding-window limits, kept in memory (they reset when the server restarts).
 * @param {{ perClientPerHour?: number, allPerHour?: number, allPerDay?: number }} [limits]
 */
export function createFeedbackLimiter({ perClientPerHour = 5, allPerHour = 30, allPerDay = 150 } = {}) {
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  /** @type {number[]} */
  let all = [];
  /** @type {Map<string, number[]>} */
  const byClient = new Map();
  /** @type {Map<string, number>} */
  const seen = new Map();

  const prune = (now) => {
    all = all.filter((t) => now - t < DAY);
    for (const [key, times] of byClient) {
      const kept = times.filter((t) => now - t < HOUR);
      if (kept.length) byClient.set(key, kept);
      else byClient.delete(key);
    }
    for (const [hash, t] of seen) if (now - t >= DUPLICATE_WINDOW_MS) seen.delete(hash);
  };

  return {
    /**
     * Seconds to wait before this client may send again, or 0.
     * @param {string} client
     * @param {number} now
     */
    retryAfter(client, now) {
      prune(now);
      const waits = [];
      const mine = byClient.get(client) || [];
      if (mine.length >= perClientPerHour) waits.push(mine[0] + HOUR - now);
      const lastHour = all.filter((t) => now - t < HOUR);
      if (lastHour.length >= allPerHour) waits.push(lastHour[0] + HOUR - now);
      if (all.length >= allPerDay) waits.push(all[0] + DAY - now);
      return waits.length ? Math.max(1, Math.ceil(Math.max(...waits) / 1000)) : 0;
    },
    /** @param {string} client @param {number} now */
    record(client, now) {
      all.push(now);
      byClient.set(client, [...(byClient.get(client) || []), now]);
    },
    /** @param {string} hash @param {number} now */
    isDuplicate(hash, now) {
      const t = seen.get(hash);
      return t != null && now - t < DUPLICATE_WINDOW_MS;
    },
    /** @param {string} hash @param {number} now */
    markSent(hash, now) {
      seen.set(hash, now);
    },
  };
}

const defaultLimiter = createFeedbackLimiter();

/** Control characters other than newline and tab. */
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** @param {unknown} value @param {number} max */
function cleanLine(value, max) {
  if (typeof value !== 'string') return null;
  const s = value.replace(/\s+/g, ' ').replace(CONTROL_RE, '').trim();
  return s ? s.slice(0, max) : null;
}

/** @param {unknown} value */
function score(value) {
  const n = Number(value);
  return value != null && Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n) : null;
}

/**
 * The product the user was looking at, keeping only fields we can check.
 * @param {unknown} product
 */
function cleanProduct(product) {
  if (!product || typeof product !== 'object') return null;
  const p = /** @type {Record<string, any>} */ (product);
  const asin = typeof p.asin === 'string' && ASIN_RE.test(p.asin.toUpperCase()) ? p.asin.toUpperCase() : null;
  const title = cleanLine(p.title, 200);
  if (!asin && !title) return null;
  const part = (s) =>
    s && typeof s === 'object'
      ? { grade: GRADE_RE.test(String(s.grade || '')) ? String(s.grade) : null, total: score(s.total) }
      : null;
  return {
    asin,
    title,
    health: part(p.health),
    eco: part(p.eco),
    confidence: CONFIDENCE.has(p.confidence) ? p.confidence : null,
    productType: PRODUCT_TYPES.has(p.productType) ? p.productType : null,
    nutritionSource: typeof p.nutritionSource === 'string' && SOURCE_RE.test(p.nutritionSource) ? p.nutritionSource : null,
  };
}

/**
 * @param {unknown} payload
 * @returns {{ ok: true, value: { kind: string, message: string, product: ReturnType<typeof cleanProduct>, extensionVersion: string | null } } | { ok: false, error: string }}
 */
export function validateFeedback(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, error: 'Invalid body' };
  const p = /** @type {Record<string, any>} */ (payload);
  if (typeof p.message !== 'string') return { ok: false, error: 'message is required' };
  const message = p.message.replace(/\r\n?/g, '\n').replace(CONTROL_RE, '').trim();
  if (message.length < MESSAGE_MIN) return { ok: false, error: 'Please write a little more.' };
  if (message.length > MESSAGE_MAX) return { ok: false, error: `Please keep it under ${MESSAGE_MAX} characters.` };
  return {
    ok: true,
    value: {
      kind: Object.hasOwn(FEEDBACK_KINDS, p.kind) ? p.kind : 'other',
      message,
      product: cleanProduct(p.product),
      extensionVersion: typeof p.extensionVersion === 'string' && VERSION_RE.test(p.extensionVersion) ? p.extensionVersion : null,
    },
  };
}

/**
 * Untrusted text as inert Markdown: punctuation escaped (no links, images,
 * headings or HTML) and "@" broken with a zero-width space (no mentions).
 * @param {string} text
 */
export function escapeMarkdown(text) {
  return text.replace(/[\\`*_{}[\]()#+\-.!|~<>]/g, (c) => `\\${c}`).replace(/@/g, '@​');
}

/**
 * @param {NonNullable<ReturnType<typeof validateFeedback> & { ok: true }>['value']} feedback
 * @param {{ ocrEngine?: string }} [server]
 */
export function buildIssue(feedback, server = {}) {
  const { kind, message, product, extensionVersion } = feedback;
  const about = product?.title || message.split('\n')[0];
  // Titles show as plain text, but a bare "@name" there still links the user.
  let title = `Feedback: ${FEEDBACK_KINDS[kind]} — ${about.replace(/\s+/g, ' ')}`.replace(/@/g, '@​');
  if (title.length > TITLE_MAX) title = `${title.slice(0, TITLE_MAX - 1)}…`;

  const lines = [`**Kind:** ${FEEDBACK_KINDS[kind]}`];
  if (product) {
    const name = product.title ? escapeMarkdown(product.title) : 'Product';
    // The link is built from the ASIN, never from a URL the client sent.
    lines.push(
      product.asin
        ? `**Product:** [${name}](https://www.amazon.in/dp/${product.asin}) · ASIN \`${product.asin}\``
        : `**Product:** ${name}`
    );
    const scores = [];
    const part = (label, s) => s?.grade && scores.push(`${label} ${s.grade}${s.total != null ? ` (${s.total})` : ''}`);
    part('Health', product.health);
    part('Eco', product.eco);
    if (product.confidence) scores.push(`confidence ${product.confidence}`);
    if (product.nutritionSource) scores.push(`nutrition from \`${product.nutritionSource}\``);
    if (product.productType) scores.push(product.productType.replace('_', '-'));
    if (scores.length) lines.push(`**Scores shown:** ${scores.join(' · ')}`);
  } else {
    lines.push('**Product:** not included');
  }
  const versions = [];
  if (extensionVersion) versions.push(`extension ${extensionVersion}`);
  if (server.ocrEngine) versions.push(`server label OCR: ${server.ocrEngine}`);
  if (versions.length) lines.push(`**Sent with:** ${versions.join(' · ')}`);

  const quoted = escapeMarkdown(message)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  const body = [
    lines.join('  \n'),
    '',
    '**Message**',
    '',
    quoted,
    '',
    '<sub>Sent from the EcoHealth Lens side panel. The text is escaped, so mentions, links and HTML in it do not render.</sub>',
  ].join('\n');
  return { title, body, labels: [LABEL] };
}

/**
 * Validate, rate-limit and file one piece of feedback.
 * @param {unknown} payload
 * @param {{
 *   client?: string,
 *   now?: number,
 *   fetchImpl?: typeof fetch,
 *   limiter?: ReturnType<typeof createFeedbackLimiter>,
 *   config?: { token: string, repo: string, api: string },
 *   ocrEngine?: string,
 * }} [options]
 * @returns {Promise<{ status: number, body: object, headers?: Record<string, string> }>}
 */
export async function submitFeedback(payload, options = {}) {
  const config = options.config || DEFAULT_CONFIG;
  const limiter = options.limiter || defaultLimiter;
  const fetchImpl = options.fetchImpl || fetch;
  const now = options.now ?? Date.now();
  const client = options.client || 'unknown';

  if (!config.token || !REPO_RE.test(config.repo)) {
    return { status: 503, body: { error: 'Feedback is not set up on this server.' } };
  }
  const checked = validateFeedback(payload);
  if (!checked.ok) return { status: 400, body: { error: checked.error } };
  const feedback = checked.value;

  const hash = createHash('sha256')
    .update(`${feedback.kind}\n${feedback.product?.asin || ''}\n${feedback.message}`)
    .digest('hex');
  // The same text again (a double click, a retry after a slow answer) is
  // already filed.
  if (limiter.isDuplicate(hash, now)) return { status: 200, body: { ok: true, duplicate: true } };
  const wait = limiter.retryAfter(client, now);
  if (wait) {
    return {
      status: 429,
      body: { error: 'Too much feedback right now. Please try again later.' },
      headers: { 'Retry-After': String(wait) },
    };
  }
  limiter.record(client, now);

  const issue = buildIssue(feedback, { ocrEngine: options.ocrEngine });
  const post = (fields) =>
    fetchImpl(`${config.api}/repos/${config.repo}/issues`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10',
        'Content-Type': 'application/json',
        'User-Agent': 'ecohealth-backend',
      },
      body: JSON.stringify(fields),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  try {
    let res = await post(issue);
    // A label the token may not create: file the issue without it.
    if (res.status === 422) res = await post({ title: issue.title, body: issue.body });
    if (res.status !== 201) {
      console.warn(`[EcoHealth] feedback not filed: GitHub answered ${res.status}`);
      return { status: 502, body: { error: 'Could not send the feedback. Please try again later.' } };
    }
    const created = await res.json().catch(() => ({}));
    limiter.markSent(hash, now);
    console.info(`[EcoHealth] feedback filed as issue #${created.number ?? '?'}`);
    return { status: 201, body: { ok: true, reference: Number(created.number) || null } };
  } catch (e) {
    console.warn('[EcoHealth] feedback not filed:', e?.name === 'TimeoutError' ? 'GitHub timed out' : e?.message || e);
    return { status: 502, body: { error: 'Could not send the feedback. Please try again later.' } };
  }
}

/**
 * `POST /v1/feedback`, shared by server.js and server-fastify.js.
 * @param {{ origin?: string, payload: unknown, client: string }} request
 */
export async function handleFeedbackRequest({ origin, payload, client }) {
  // Only the extension sends feedback. A script can fake the header, which is
  // why submitFeedback also rate-limits.
  if (!isAllowedOrigin(origin)) {
    return { status: 403, body: { error: 'Feedback is only accepted from the extension.' } };
  }
  const { paddleOcrWanted } = await import('./paddleOcr.js');
  return submitFeedback(payload, { client, ocrEngine: paddleOcrWanted() ? 'PaddleOCR' : 'Tesseract' });
}

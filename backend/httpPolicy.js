/**
 * Request policy shared by server.js and server-fastify.js.
 */

/**
 * Largest accepted request body. The extension uploads up to 8 gallery images
 * of ≤2.5 MB each as base64 (~27 MB); anything beyond this is refused before
 * it can exhaust memory.
 */
export const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES) || 32 * 1024 * 1024;

/**
 * Extension IDs allowed to call the API from a browser (comma-separated env).
 * Empty = any chrome-extension:// origin. Web pages never get CORS access: the
 * only browser caller is the extension's service worker.
 */
const ALLOWED_EXTENSION_IDS = (process.env.ALLOWED_EXTENSION_IDS || '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);

/**
 * @param {string | undefined} origin request Origin header
 * @param {string[]} [allowedIds]
 */
export function isAllowedOrigin(origin, allowedIds = ALLOWED_EXTENSION_IDS) {
  const m = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin || '');
  if (!m) return false;
  return !allowedIds.length || allowedIds.includes(m[1]);
}

/**
 * Who sent a request, for per-client rate limits. Behind a proxy (Render,
 * Hugging Face) the socket is the proxy, so this is the first X-Forwarded-For
 * entry: right for ordinary users, though a script can set it to anything,
 * which is why limits that matter are also server-wide.
 * @param {import('http').IncomingMessage} req
 */
export function clientAddress(req) {
  const first = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return first || req.socket?.remoteAddress || 'unknown';
}

/**
 * CORS headers for a response to `origin` — none that grant access unless the
 * origin is an allowed extension.
 * @param {string | undefined} origin
 * @returns {Record<string, string>}
 */
export function corsHeaders(origin) {
  if (!isAllowedOrigin(origin)) return { Vary: 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

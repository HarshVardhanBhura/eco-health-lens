import { createServer } from 'http';
import { MAX_BODY_BYTES, clientAddress, corsHeaders } from './httpPolicy.js';
import { FEEDBACK_MAX_BYTES, handleFeedbackRequest } from './services/feedback.js';

const PORT = Number(process.env.PORT) || 3000;

console.log('[EcoHealth] starting…');

process.on('unhandledRejection', (reason) => {
  console.error('[EcoHealth] unhandledRejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[EcoHealth] uncaughtException:', err);
});

// In a container the server is PID 1, which ignores these signals unless it
// handles them, so every restart would wait out the kill timeout.
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => process.exit(0));

class PayloadTooLargeError extends Error {}

/**
 * @param {import('http').IncomingMessage} req
 * @param {number} limit max body size in bytes
 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) {
      reject(new PayloadTooLargeError());
      return;
    }
    const chunks = [];
    let size = 0;
    const onData = (c) => {
      size += c.length;
      if (size > limit) {
        // Stop buffering; the rest of the upload is read and discarded.
        req.off('data', onData);
        chunks.length = 0;
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(c);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * @param {import('http').ServerResponse} res
 * @param {number} code
 * @param {object} data
 * @param {Record<string, string>} [headers]
 */
function sendJson(res, code, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
  res.end(body);
}

const server = createServer(async (req, res) => {
  for (const [name, value] of Object.entries(corsHeaders(req.headers.origin))) {
    res.setHeader(name, value);
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://localhost:${PORT}`);

  // "/" too: a Hugging Face Space's page shows its app's root.
  if (req.method === 'GET' && (url.pathname === '/v1/health' || url.pathname === '/')) {
    sendJson(res, 200, {
      status: 'ok',
      ok: true,
      service: 'ecohealth-backend',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const jobMatch = /^\/v1\/jobs\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (req.method === 'GET' && jobMatch) {
    const { getAnalysisJob } = await import('./routes/analyze.js');
    const job = getAnalysisJob(jobMatch[1]);
    if (job) sendJson(res, 200, job);
    else sendJson(res, 404, { error: 'Unknown or expired job' });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/feedback') {
    const payload = await readJsonBody(req, res, FEEDBACK_MAX_BYTES);
    if (!payload) return;
    const out = await handleFeedbackRequest({ origin: req.headers.origin, payload, client: clientAddress(req) });
    sendJson(res, out.status, out.body, out.headers);
    return;
  }

  const postRoutes = ['/v1/analyze', '/v1/analyze/batch', '/v1/jobs'];
  if (req.method === 'POST' && postRoutes.includes(url.pathname)) {
    const payload = await readJsonBody(req, res);
    if (!payload) return;
    try {
      // Lazy-load analysis stack (sharp, tesseract) so /v1/health is ready
      // immediately on cold start — important for Render free-tier deploys.
      const analysis = await import('./routes/analyze.js');
      if (url.pathname === '/v1/analyze/batch') {
        const { items } = payload;
        if (!Array.isArray(items) || !items.length || items.length > analysis.MAX_BATCH_ITEMS) {
          sendJson(res, 400, {
            error: `items must be an array of 1–${analysis.MAX_BATCH_ITEMS} products`,
          });
          return;
        }
        sendJson(res, 200, {
          results: await analysis.analyzeBatch(items, { matchOnly: payload.matchOnly === true }),
        });
        return;
      }
      const invalid = analysis.validatePayload(payload);
      if (invalid) {
        sendJson(res, 400, { error: invalid });
        return;
      }
      if (url.pathname === '/v1/jobs') {
        sendJson(res, 202, analysis.submitAnalysisJob(payload));
        return;
      }
      sendJson(res, 200, await analysis.analyzeProduct(payload));
    } catch (e) {
      if (e?.code === 'OCR_BUSY') {
        sendJson(res, 503, { error: e.message }, { 'Retry-After': String(e.retryAfterSeconds) });
        return;
      }
      console.error(e);
      sendJson(res, 500, { error: 'Analysis failed' });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

/**
 * Read a JSON object body, or answer the request with the error and return null.
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {number} [limit] max body size in bytes
 * @returns {Promise<object | null>}
 */
async function readJsonBody(req, res, limit = MAX_BODY_BYTES) {
  // A web page can send a text/plain POST with no CORS preflight; requiring
  // JSON forces the preflight, which page origins fail.
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
    sendJson(res, 415, { error: 'Content-Type must be application/json' });
    return null;
  }
  let payload;
  try {
    payload = JSON.parse((await readBody(req, limit)) || '{}');
  } catch (e) {
    if (e instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: 'Request body too large' }, { Connection: 'close' });
    } else {
      sendJson(res, 400, { error: 'Invalid JSON body' });
    }
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    sendJson(res, 400, { error: 'Invalid body' });
    return null;
  }
  return payload;
}

server.on('error', (err) => {
  console.error('[EcoHealth] server failed to start:', err);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[EcoHealth] API listening on port ${PORT}`);
});

import { createServer } from 'http';
import { MAX_BODY_BYTES, corsHeaders } from './httpPolicy.js';

const PORT = Number(process.env.PORT) || 3000;

console.log('[EcoHealth] starting…');

process.on('unhandledRejection', (reason) => {
  console.error('[EcoHealth] unhandledRejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[EcoHealth] uncaughtException:', err);
});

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

  if (req.method === 'GET' && url.pathname === '/v1/health') {
    sendJson(res, 200, {
      status: 'ok',
      ok: true,
      service: 'ecohealth-backend',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/analyze') {
    // A web page can send a text/plain POST with no CORS preflight; requiring
    // JSON forces the preflight, which page origins fail.
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      sendJson(res, 415, { error: 'Content-Type must be application/json' });
      return;
    }
    let payload;
    try {
      payload = JSON.parse((await readBody(req, MAX_BODY_BYTES)) || '{}');
    } catch (e) {
      if (e instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: 'Request body too large' }, { Connection: 'close' });
      } else {
        sendJson(res, 400, { error: 'Invalid JSON body' });
      }
      return;
    }
    if (!payload || typeof payload !== 'object') {
      sendJson(res, 400, { error: 'Invalid body' });
      return;
    }
    try {
      // Lazy-load analysis stack (sharp, tesseract) so /v1/health is ready
      // immediately on cold start — important for Render free-tier deploys.
      const { analyzeProduct } = await import('./routes/analyze.js');
      if (!payload.retailer) {
        sendJson(res, 400, { error: 'retailer is required' });
        return;
      }
      if (!payload.asin && !payload.barcode) {
        sendJson(res, 400, { error: 'asin or barcode is required' });
        return;
      }
      const result = await analyzeProduct(payload);
      sendJson(res, 200, result);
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

server.on('error', (err) => {
  console.error('[EcoHealth] server failed to start:', err);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[EcoHealth] API listening on port ${PORT}`);
});

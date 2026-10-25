/**
 * Offline tests for user feedback (services/feedback.js): validation, escaping,
 * rate limits and the GitHub call, with a stand-in for fetch. No network.
 */
import { clientAddress } from '../httpPolicy.js';
import {
  buildIssue,
  createFeedbackLimiter,
  escapeMarkdown,
  handleFeedbackRequest,
  submitFeedback,
  validateFeedback,
} from '../services/feedback.js';

let passed = 0;
let failed = 0;
/** @type {string[]} */
const failures = [];

/** @param {string} name @param {unknown} ok */
function expect(name, ok) {
  if (ok) passed++;
  else {
    failed++;
    failures.push(name);
  }
}

const config = { token: 'test-token-123', repo: 'owner/repo', api: 'https://github.test' };
const product = {
  asin: 'B002YZHXH2',
  title: "Lay's Potato Chips, India's Magic Masala, 52g",
  url: 'https://evil.example/phish',
  health: { grade: 'D', total: 48 },
  eco: null,
  confidence: 'high',
  productType: 'food',
  nutritionSource: 'label_ocr',
};
const good = { kind: 'wrong_score', message: 'Sodium looks too high for this pack.', product, extensionVersion: '1.10.11' };

/**
 * A fetch stand-in answering with `responses` in turn (an Error is thrown).
 * @param {Array<{ status: number, json?: object } | Error>} responses
 */
function fakeGitHub(responses) {
  /** @type {Array<{ url: string, init: RequestInit, body: any }>} */
  const calls = [];
  /** @type {typeof fetch} */
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(String(init?.body)) });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (r instanceof Error) throw r;
    return /** @type {any} */ ({ status: r.status, json: async () => r.json || {} });
  };
  return { calls, fetchImpl };
}

// --- validation
expect('a non-object body is refused', !validateFeedback('hello').ok);
expect('a missing message is refused', !validateFeedback({ kind: 'bug' }).ok);
expect('a two-letter message is refused', !validateFeedback({ message: 'hi' }).ok);
expect('a 2,001-character message is refused', !validateFeedback({ message: 'x'.repeat(2001) }).ok);
const v = validateFeedback({ ...good, kind: 'nonsense', message: '  Line one\r\nLine two\u0007  ' });
expect('an unknown kind becomes "other"', v.ok && v.value.kind === 'other');
expect('control characters are dropped and CRLF normalised', v.ok && v.value.message === 'Line one\nLine two');
expect('the product keeps checked fields only (no client URL)', v.ok && !('url' in v.value.product));
expect('a lower-case ASIN is accepted upper-cased', validateFeedback({ ...good, product: { asin: 'b002yzhxh2' } }).value?.product?.asin === 'B002YZHXH2');
expect('a product with no valid ASIN or title is dropped', validateFeedback({ ...good, product: { asin: '../../x' } }).value?.product === null);
const odd = validateFeedback({ ...good, product: { asin: 'B002YZHXH2', health: { grade: 'Z', total: 150 } } });
expect('impossible grades and totals are dropped', odd.ok && odd.value.product.health.grade === null && odd.value.product.health.total === null);
expect('a junk extension version is dropped', validateFeedback({ ...good, extensionVersion: '<b>1</b>' }).value?.extensionVersion === null);

// --- escaping
expect('mentions are broken', !/@octocat/.test(escapeMarkdown('ping @octocat')) && escapeMarkdown('@a').includes('@​'));
expect('links do not render', escapeMarkdown('[x](http://e.com)') === '\\[x\\]\\(http://e\\.com\\)');
expect('HTML does not render', escapeMarkdown('<img src=x>') === '\\<img src=x\\>');

// --- the issue
const issue = buildIssue(validateFeedback(good).value, { ocrEngine: 'PaddleOCR' });
expect('the title names the kind and product', issue.title.startsWith("Feedback: Wrong score — Lay's Potato Chips"));
expect('the product link is built from the ASIN', issue.body.includes('(https://www.amazon.in/dp/B002YZHXH2)') && !issue.body.includes('evil.example'));
expect('the scores shown are listed', issue.body.includes('Health D (48)') && issue.body.includes('nutrition from `label_ocr`'));
expect('versions and OCR engine are listed', issue.body.includes('extension 1.10.11') && issue.body.includes('server label OCR: PaddleOCR'));
expect('the message is quoted', issue.body.includes('> Sodium looks too high for this pack\\.'));
expect('the issue is labelled', issue.labels.length === 1 && issue.labels[0] === 'user-feedback');
const bare = buildIssue(validateFeedback({ message: 'Hey @octocat this is broken '.repeat(10) }).value);
expect('without a product the body says so', bare.body.includes('**Product:** not included'));
expect('a long title is cut to 120 characters', bare.title.length <= 120 && bare.title.endsWith('…'));
expect('a mention in the title is broken', !/@octocat/.test(bare.title));
expect('a mention in the body is broken', !/@octocat/.test(bare.body));

// --- filing
{
  const gh = fakeGitHub([{ status: 201, json: { number: 7 } }]);
  const off = await submitFeedback(good, { config: { ...config, token: '' }, fetchImpl: gh.fetchImpl, limiter: createFeedbackLimiter() });
  expect('without a token the route says feedback is off (503)', off.status === 503 && gh.calls.length === 0);
  const bad = await submitFeedback({ message: '' }, { config, fetchImpl: gh.fetchImpl, limiter: createFeedbackLimiter() });
  expect('invalid feedback is a 400 and reaches no one', bad.status === 400 && gh.calls.length === 0);
}
{
  const gh = fakeGitHub([{ status: 201, json: { number: 7 } }]);
  const limiter = createFeedbackLimiter();
  const out = await submitFeedback(good, { config, fetchImpl: gh.fetchImpl, limiter, client: 'a', now: 1_000 });
  const call = gh.calls[0];
  const headers = /** @type {Record<string, string>} */ (call?.init.headers || {});
  expect('filed: 201 with the issue number as reference', out.status === 201 && out.body.reference === 7);
  expect('filed in the configured repository', call?.url === 'https://github.test/repos/owner/repo/issues');
  expect('sent with the token and GitHub API headers', headers.Authorization === 'Bearer test-token-123' && headers.Accept === 'application/vnd.github+json' && Boolean(headers['X-GitHub-Api-Version']));
  expect(
    'sent with title, body and label',
    call?.body.title?.startsWith('Feedback: Wrong score') &&
      call.body.body.includes('> Sodium looks too high') &&
      call.body.labels?.[0] === 'user-feedback'
  );
  const again = await submitFeedback(good, { config, fetchImpl: gh.fetchImpl, limiter, client: 'a', now: 2_000 });
  expect('the same feedback again is not filed twice', again.status === 200 && again.body.duplicate === true && gh.calls.length === 1);
}
{
  const gh = fakeGitHub([{ status: 422 }, { status: 201, json: { number: 8 } }]);
  const out = await submitFeedback(good, { config, fetchImpl: gh.fetchImpl, limiter: createFeedbackLimiter() });
  expect('a refused label is dropped and the issue still filed', out.status === 201 && gh.calls.length === 2 && !('labels' in gh.calls[1].body));
}
{
  const gh = fakeGitHub([{ status: 500 }]);
  const out = await submitFeedback(good, { config, fetchImpl: gh.fetchImpl, limiter: createFeedbackLimiter() });
  expect('a GitHub error is a 502 that does not leak the token', out.status === 502 && !JSON.stringify(out).includes('test-token'));
  const down = fakeGitHub([new Error('network down')]);
  const out2 = await submitFeedback(good, { config, fetchImpl: down.fetchImpl, limiter: createFeedbackLimiter() });
  expect('an unreachable GitHub is a 502', out2.status === 502);
}
{
  const gh = fakeGitHub([{ status: 201, json: { number: 9 } }]);
  const limiter = createFeedbackLimiter({ perClientPerHour: 2, allPerHour: 3, allPerDay: 100 });
  const send = (client, i, now) =>
    submitFeedback({ ...good, message: `Feedback number ${i}` }, { config, fetchImpl: gh.fetchImpl, limiter, client, now });
  await send('a', 1, 0);
  await send('a', 2, 1_000);
  const third = await send('a', 3, 2_000);
  expect('a third message from one client within the hour is a 429', third.status === 429 && Number(third.headers?.['Retry-After']) > 0);
  expect('another client can still send', (await send('b', 4, 3_000)).status === 201);
  expect('the server-wide hourly cap holds for every client', (await send('c', 5, 4_000)).status === 429);
  expect('an hour later the first client can send again', (await send('a', 6, 60 * 60 * 1000 + 1_000)).status === 201);
}

// --- the route
{
  const out = await handleFeedbackRequest({ origin: 'https://evil.example', payload: good, client: 'x' });
  expect('feedback from a web page is refused (403)', out.status === 403);
  const ext = await handleFeedbackRequest({ origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', payload: good, client: 'x' });
  expect('from the extension it reaches the filing step (off here: 503)', ext.status === 503);
}
expect(
  'the client is the first forwarded address',
  clientAddress(/** @type {any} */ ({ headers: { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }, socket: { remoteAddress: '10.0.0.9' } })) === '1.2.3.4'
);
expect(
  'without a proxy header it is the socket address',
  clientAddress(/** @type {any} */ ({ headers: {}, socket: { remoteAddress: '10.0.0.9' } })) === '10.0.0.9'
);

console.log(`\nFeedback: ${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}

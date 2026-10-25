/**
 * Checks on-device label reading in the real extension: loads extension/ into
 * a separate Chrome with a temporary profile (your Chrome is untouched), sends
 * photos through the service worker's READ_LABELS_ON_DEVICE path (service
 * worker → offscreen document → sandboxed engine page), and prints what came
 * back: lines per photo and time, optionally compared with a reference results
 * file, { images: [{ id, items: [{ text, mean, box }] }] } (the same engine on
 * the same GPU reads byte for byte the same).
 * Run node scripts/ocr/build-ocr.mjs first.
 *
 * Usage: node scripts/ocr/test-on-device.mjs <photos dir> [reference results .json]
 *   CHROME=<path> picks another Chrome; CHROME_ARGS="<switches>" adds switches,
 *   e.g. --use-adapter-luid=0,<luid> to pick a GPU (chrome://gpu lists each adapter's
 *   LUID, which changes when Windows restarts).
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const [photosDir, referencePath] = process.argv.slice(2);
if (!photosDir) {
  console.error('Usage: node scripts/ocr/test-on-device.mjs <photos dir> [reference results .json]');
  process.exit(1);
}
const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const photos = readdirSync(photosDir)
  .filter((f) => MIME[extname(f).toLowerCase()])
  .sort()
  .map((f) => ({ id: f.replace(/\.[^.]+$/, ''), base64: readFileSync(join(photosDir, f)).toString('base64'), mimeType: MIME[extname(f).toLowerCase()] }));

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = mkdtempSync(join(tmpdir(), 'ocr-ext-profile-'));
// A copy of the extension with one blank page added: an extension page to send
// from that, unlike the side panel, doesn't close itself when it has no product.
const copy = mkdtempSync(join(tmpdir(), 'ocr-ext-copy-'));
cpSync(join(root, 'extension'), copy, { recursive: true });
writeFileSync(join(copy, 'ocr-test-page.html'), '<!DOCTYPE html><title>test</title>');
const chrome = spawn(
  CHROME,
  [
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-search-engine-choice-screen',
    ...(process.env.CHROME_ARGS || '').split(/\s+/).filter(Boolean),
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }
);

// DevTools protocol over the pipe: JSON messages, each ended by a NUL byte.
let nextId = 1;
const pending = new Map();
let buffered = Buffer.alloc(0);
chrome.stdio[4].on('data', (chunk) => {
  buffered = Buffer.concat([buffered, chunk]);
  for (let end = buffered.indexOf(0); end >= 0; end = buffered.indexOf(0)) {
    const message = JSON.parse(buffered.subarray(0, end).toString('utf8'));
    buffered = buffered.subarray(end + 1);
    const waiter = pending.get(message.id);
    if (!waiter) continue;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
    else waiter.resolve(message.result);
  }
});
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, method });
    chrome.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });

let code = 0;
try {
  const { id: extensionId } = await send('Extensions.loadUnpacked', { path: copy });
  const { targetId } = await send('Target.createTarget', { url: `chrome-extension://${extensionId}/ocr-test-page.html` });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await new Promise((r) => setTimeout(r, 1500));
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const started = Date.now();
  const answer = await evaluate(`chrome.runtime.sendMessage({ type: 'READ_LABELS_ON_DEVICE', photos: ${JSON.stringify(photos)} })`);
  const tookMs = Date.now() - started;
  if (!answer?.ok) throw new Error(`no read: ${JSON.stringify(answer)}`);
  console.log(`engine ${JSON.stringify(answer.engine)}; ${photos.length} photos in ${(tookMs / 1000).toFixed(1)} s (including the engine start)`);
  const reference = referencePath ? JSON.parse(readFileSync(referencePath, 'utf8')) : null;
  let identical = 0;
  for (const photo of answer.photos) {
    let note = '';
    if (reference) {
      const ref = reference.images.find((i) => i.id === photo.id);
      const mine = JSON.stringify((photo.lines || []).map((l) => ({ text: l.text, mean: l.score, box: l.box })));
      const same = ref && mine === JSON.stringify(ref.items);
      identical += same ? 1 : 0;
      note = ref ? (same ? ' | identical to the reference' : ' | DIFFERS from the reference') : ' | not in the reference';
    }
    console.log(`  ${photo.id}: ${photo.error ? `error ${photo.error}` : `${photo.lines.length} lines, ${photo.ms} ms`}${note}`);
  }
  if (reference) console.log(`${identical} of ${answer.photos.length} photos identical to ${referencePath}`);
} catch (e) {
  console.log(`failed: ${e.message}`);
  code = 1;
} finally {
  await send('Browser.close').catch(() => chrome.kill());
  await new Promise((r) => setTimeout(r, 1500));
  for (let i = 0; i < 5; i++) {
    try {
      rmSync(profile, { recursive: true, force: true });
      rmSync(copy, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
process.exit(code);

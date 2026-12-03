/**
 * Render the store promo tiles from HTML to PNG with headless Chrome.
 * Usage: node store-assets/src/render.mjs
 * Set CHROME_PATH if Chrome is not in its usual place.
 * Uses a throwaway Chrome profile, so it never touches your own.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..');

const candidates = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const chrome = candidates.find((p) => existsSync(p));
if (!chrome) {
  console.error('Chrome not found. Set CHROME_PATH.');
  process.exit(1);
}

const tiles = [
  { src: 'promo-marquee.html', out: 'promo-marquee-1400x560-v2.png', w: 1400, h: 560 },
  { src: 'promo-small.html', out: 'promo-small-440x280-v2.png', w: 440, h: 280 },
];

const profile = mkdtempSync(join(tmpdir(), 'ecohealth-promo-'));
try {
  for (const t of tiles) {
    execFileSync(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--force-device-scale-factor=1',
      `--user-data-dir=${profile}`,
      `--window-size=${t.w},${t.h}`,
      `--screenshot=${join(outDir, t.out)}`,
      pathToFileURL(join(here, t.src)).href,
    ], { stdio: 'inherit' });
    console.log('Wrote', t.out);
  }
} finally {
  rmSync(profile, { recursive: true, force: true });
}

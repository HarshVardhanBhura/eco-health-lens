/**
 * Build a Chrome Web Store zip with production API URL baked in, and the
 * on-device OCR engine built into it (scripts/ocr/build-ocr.mjs; needs
 * `npm install` in the repo root first).
 * Usage: node scripts/package-extension.mjs
 */
import { cpSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(root, 'dist');
const extOut = join(distDir, 'extension');
const zipPath = join(distDir, 'ecohealth-lens-extension.zip');

execSync(`node "${join(root, 'scripts', 'ocr', 'build-ocr.mjs')}"`, { stdio: 'inherit' });

rmSync(distDir, { recursive: true, force: true });
mkdirSync(extOut, { recursive: true });

cpSync(join(root, 'extension'), extOut, { recursive: true });

const configPath = join(extOut, 'shared', 'config.js');
let configSrc = readFileSync(configPath, 'utf8');
if (!configSrc.includes('export const FORCE_PRODUCTION = false')) {
  console.error('config.js missing FORCE_PRODUCTION flag — aborting.');
  process.exit(1);
}
configSrc = configSrc.replace(
  'export const FORCE_PRODUCTION = false',
  'export const FORCE_PRODUCTION = true'
);
writeFileSync(configPath, configSrc);

const isWin = process.platform === 'win32';
if (isWin) {
  execSync(
    `powershell -NoProfile -Command "Compress-Archive -Path '${extOut}\\*' -DestinationPath '${zipPath}' -Force"`,
    { stdio: 'inherit' }
  );
} else {
  execSync(`cd "${extOut}" && zip -r "${zipPath}" .`, { stdio: 'inherit' });
}

console.log('Store zip:', zipPath, `(${(statSync(zipPath).size / 1048576).toFixed(1)} MB)`);
console.log('API: production (Render) — upload this zip to Chrome Web Store.');

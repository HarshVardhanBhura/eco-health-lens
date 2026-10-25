/**
 * API base URLs — picked automatically (see getApiBaseUrl).
 * Unpacked local dev → localhost. Chrome Web Store install → Render.
 */

/** @type {string} */
export const PRODUCTION_API_BASE_URL = 'https://ecohealth-6axx.onrender.com';

/** @type {string} */
export const DEVELOPMENT_API_BASE_URL = 'http://localhost:3000';

/**
 * Set to true only in store release zips (scripts/package-extension.mjs).
 * Unpacked dev uses false; published extensions also detect via update_url.
 */
export const FORCE_PRODUCTION = false;

/**
 * Read pack labels on this device (PaddleOCR on WebGPU, ocr/) where the GPU can,
 * instead of on the server. False sends every label to the server, as before.
 */
export const ON_DEVICE_OCR = true;

const STORAGE_KEY = 'apiBaseUrlOverride';

/**
 * Chrome Web Store builds include update_url; unpacked dev builds do not.
 */
export function isStoreInstall() {
  try {
    return Boolean(chrome.runtime.getManifest().update_url);
  } catch {
    return false;
  }
}

/**
 * @returns {'development' | 'production'}
 */
export function getApiModeSync() {
  if (FORCE_PRODUCTION || isStoreInstall()) return 'production';
  return 'development';
}

/**
 * @returns {string}
 */
export function getApiBaseUrlSync() {
  return getApiModeSync() === 'production'
    ? PRODUCTION_API_BASE_URL
    : DEVELOPMENT_API_BASE_URL;
}

/**
 * Optional override from panel (dev only): force local or Render while unpacked.
 * @returns {Promise<string>}
 */
export async function getApiBaseUrl() {
  if (FORCE_PRODUCTION || isStoreInstall()) {
    return PRODUCTION_API_BASE_URL;
  }
  try {
    const { [STORAGE_KEY]: override } = await chrome.storage.local.get(STORAGE_KEY);
    if (override === 'production') return PRODUCTION_API_BASE_URL;
    if (override === 'development') return DEVELOPMENT_API_BASE_URL;
  } catch {
    /* ignore */
  }
  return DEVELOPMENT_API_BASE_URL;
}

/**
 * @returns {Promise<'development' | 'production'>}
 */
export async function getApiMode() {
  const url = await getApiBaseUrl();
  return url === PRODUCTION_API_BASE_URL ? 'production' : 'development';
}

export { STORAGE_KEY as API_BASE_URL_OVERRIDE_KEY };

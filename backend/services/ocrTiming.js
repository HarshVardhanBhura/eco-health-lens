import { readFileSync } from 'fs';

/**
 * How many times slower than one full core this host runs OCR. The per-pass
 * OCR windows (2.5–12 s) were tuned on a full core; on a throttled container
 * (Render free tier: 0.1 CPU) each Tesseract pass takes ~10× longer, so every
 * window cut its pass off part-way and products came back "insufficient data".
 * OCR_TIME_SCALE overrides; otherwise it is read from the Linux cgroup CPU
 * quota (1 where there is none).
 */
export const OCR_TIME_SCALE = resolveTimeScale();

function resolveTimeScale() {
  const raw = process.env.OCR_TIME_SCALE;
  const fromEnv = Number(raw);
  if (raw && Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  const share = cgroupCpuShare();
  return share ? Math.min(10, Math.max(1, 1 / share)) : 1;
}

/**
 * Fraction of one CPU the container may use, or null when unlimited/unknown.
 * @param {(path: string) => string} [read]
 */
export function cgroupCpuShare(read = (path) => readFileSync(path, 'utf8')) {
  try {
    // cgroup v2: "<quota> <period>", or "max <period>" when unlimited.
    const [quota, period] = read('/sys/fs/cgroup/cpu.max').trim().split(/\s+/);
    if (quota === 'max') return null;
    return Number(quota) / Number(period) || null;
  } catch {
    /* not cgroup v2 */
  }
  try {
    const quota = Number(read('/sys/fs/cgroup/cpu/cpu.cfs_quota_us'));
    const period = Number(read('/sys/fs/cgroup/cpu/cpu.cfs_period_us'));
    return quota > 0 && period > 0 ? quota / period : null;
  } catch {
    return null;
  }
}

/**
 * Bytes of memory the container may use, or null when unlimited/unknown
 * (Render free tier: 512 MB).
 * @param {(path: string) => string} [read]
 */
export function cgroupMemoryLimit(read = (path) => readFileSync(path, 'utf8')) {
  try {
    // cgroup v2: bytes, or "max" when unlimited.
    const limit = read('/sys/fs/cgroup/memory.max').trim();
    return limit === 'max' ? null : Number(limit) || null;
  } catch {
    /* not cgroup v2 */
  }
  try {
    // cgroup v1 reports "unlimited" as a huge page-aligned number.
    const limit = Number(read('/sys/fs/cgroup/memory/memory.limit_in_bytes'));
    return limit > 0 && limit < 2 ** 62 ? limit : null;
  } catch {
    return null;
  }
}

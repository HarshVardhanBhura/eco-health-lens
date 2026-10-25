/**
 * Imported first by the test runner: points the result cache at a throwaway
 * file so tests that run analyses never write to data/cache.json, and the Open
 * Food Facts index at a small fixed sample so results don't depend on the
 * downloaded data.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const dir = mkdtempSync(join(tmpdir(), 'ecohealth-test-'));
process.env.CACHE_FILE = join(dir, 'cache.json');

const sample = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'data', 'off-index-sample.json'));
process.env.OFF_INDEX_FILE = join(dir, 'off-index.json.gz');
writeFileSync(process.env.OFF_INDEX_FILE, gzipSync(sample));

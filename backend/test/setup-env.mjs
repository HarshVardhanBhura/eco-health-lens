/**
 * Imported first by the test runner: points the result cache at a throwaway
 * file so tests that run analyses never write to data/cache.json.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.CACHE_FILE = join(mkdtempSync(join(tmpdir(), 'ecohealth-test-')), 'cache.json');

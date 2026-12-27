#!/usr/bin/env node
/**
 * Generate `meta/catalog.json` — the bare-array projection of `meta/catalog.yaml`
 * the aiDeck `CatalogWidget` consumes (flat-key shape, see build-catalog-json.js).
 *
 * This is the regen step that replaced the deleted `skills.generated.ts` (the old
 * React-dashboard catalog). It is wired into `generate-docs` / `check-docs` and
 * the husky pre-commit pipeline alongside the README + per-skill docs.
 *
 * Usage:
 *   node scripts/generate-catalog-json.js          # writes meta/catalog.json
 *   node scripts/generate-catalog-json.js --check   # exits 1 if stale
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { buildCatalogJson } from './lib/build-catalog-json.js';
import { isDirectExecution } from '../src/runtime-paths.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Normalize EOLs so --check is portable under Windows checkout (CRLF vs LF). */
function normalizeEol(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** Write or check meta/catalog.json under `projectRoot`; returns the exit code. */
export function main({ args = process.argv.slice(2), projectRoot = PROJECT_ROOT, out = console } = {}) {
  const checkMode = args.includes('--check');
  const catalogJsonPath = join(projectRoot, 'meta', 'catalog.json');

  const catalogData = parse(readFileSync(join(projectRoot, 'meta', 'catalog.yaml'), 'utf8'));
  const records = buildCatalogJson(catalogData);
  const expected = JSON.stringify(records, null, 2) + '\n';

  if (checkMode) {
    const current = existsSync(catalogJsonPath) ? readFileSync(catalogJsonPath, 'utf8') : '';
    if (normalizeEol(current) !== normalizeEol(expected)) {
      out.error('✖ meta/catalog.json is stale — run `npm run generate-docs` to update.');
      return 1;
    }
    return 0;
  }

  writeFileSync(catalogJsonPath, expected, 'utf8');
  out.log(`✓ meta/catalog.json generated (${records.length} skills)`);
  return 0;
}

if (isDirectExecution(import.meta.url)) process.exitCode = main();

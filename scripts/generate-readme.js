#!/usr/bin/env node
/**
 * Regenerate README.md marker regions from `meta/catalog.yaml` + skill bodies
 * + `src/config.js` (host tiers).
 *
 * Slim product envelope (design D5 / F2):
 *   - PRODUCT — what_is / what_is_not / install / docs_url from catalog.product
 *   - IDES_TABLE — Tested vs Theoretical from config
 *   - SKILLS_TABLE — compact name + one_liner + iron_law
 *   - SKILL_DETAILS / MODULES / VERSION_NOTE — empty (site owns long copy)
 *
 * Catalog root v0.3: prefers each skill's catalog `iron_law` (product SSOT);
 * falls back to extracting `## Iron Law` from the skill body when absent.
 *
 * Usage:
 *   node scripts/generate-readme.js          # rewrites README.md in place
 *   node scripts/generate-readme.js --check  # exits 1 if README is stale
 *
 * Exit codes:
 *   0 — README is in sync (or was rewritten successfully)
 *   1 — drift detected (--check mode) OR rendering error
 *   2 — file/parse error
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { renderReadmeFromPaths } from './lib/render-readme.js';
import { isDirectExecution } from '../src/runtime-paths.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Normalize EOLs so --check is portable under Windows checkout (CRLF vs LF). */
function normalizeEol(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function diffLines(a, b) {
  const aLines = normalizeEol(a).split('\n');
  const bLines = normalizeEol(b).split('\n');
  const out = [];
  const max = Math.max(aLines.length, bLines.length);
  for (let i = 0; i < max; i++) {
    if (aLines[i] !== bLines[i]) {
      if (aLines[i] !== undefined) out.push(`- ${aLines[i]}`);
      if (bLines[i] !== undefined) out.push(`+ ${bLines[i]}`);
    }
  }
  return out.join('\n');
}

/** Rewrite or check README.md under `projectRoot`; returns the exit code. */
export function main({ args = process.argv.slice(2), projectRoot = PROJECT_ROOT, out = console } = {}) {
  const checkMode = args.includes('--check');
  const readmePath = join(projectRoot, 'README.md');

  if (!existsSync(readmePath)) {
    out.error(`ERROR: README.md not found at ${readmePath}`);
    return 2;
  }

  let next;
  try {
    next = renderReadmeFromPaths({ projectRoot });
  } catch (err) {
    out.error(`ERROR: ${err.message}`);
    return err.name === 'YAMLParseError' ? 2 : 1;
  }

  const current = readFileSync(readmePath, 'utf8');
  const inSync = normalizeEol(current) === normalizeEol(next);

  if (checkMode) {
    if (inSync) return 0;
    out.error('✖ README.md is out of sync with meta/catalog.yaml');
    out.error(diffLines(current, next));
    return 1;
  }

  if (inSync) {
    out.log('✓ README.md already up to date');
    return 0;
  }

  writeFileSync(readmePath, next, 'utf8');
  out.log('✓ README.md regenerated');
  return 0;
}

if (isDirectExecution(import.meta.url)) process.exitCode = main();

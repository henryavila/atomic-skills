#!/usr/bin/env node
/**
 * Generate per-skill reference docs under docs/skills/ from meta/catalog.yaml.
 *
 * Usage:
 *   node scripts/generate-skill-docs.js          # writes docs/skills/*.md
 *   node scripts/generate-skill-docs.js --check   # exits 1 if stale
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { buildSkillDocs } from './lib/render-readme.js';
import { isDirectExecution } from '../src/runtime-paths.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Normalize EOLs so --check is portable under Windows checkout (CRLF vs LF). */
function normalizeEol(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** True when docs/skills/<key>.md is missing or differs from `expected`. */
function isStale(filePath, expected) {
  const current = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
  return normalizeEol(current) !== normalizeEol(expected);
}

/** Report docs/skills pages whose skill is no longer in the catalog; returns true if any. */
function reportOrphans(docsDir, docs, checkMode, out) {
  const expectedKeys = new Set(docs.map((d) => d.key));
  let found = false;
  for (const file of readdirSync(docsDir)) {
    if (!file.endsWith('.md') || expectedKeys.has(file.slice(0, -3))) continue;
    found = true;
    if (checkMode) {
      out.error(`✖ docs/skills/${file} is orphaned (skill removed from catalog)`);
    } else {
      out.log(`⚠ Orphan doc: docs/skills/${file} (skill not in catalog)`);
    }
  }
  return found;
}

/** Write or check docs/skills/*.md under `projectRoot`; returns the exit code. */
export function main({ args = process.argv.slice(2), projectRoot = PROJECT_ROOT, out = console } = {}) {
  const checkMode = args.includes('--check');
  const docsDir = join(projectRoot, 'docs', 'skills');

  const catalogData = parse(readFileSync(join(projectRoot, 'meta', 'catalog.yaml'), 'utf8'));
  const docs = buildSkillDocs({ catalogData, skillsDir: join(projectRoot, 'skills') });

  mkdirSync(docsDir, { recursive: true });

  let stale = false;
  for (const { key, content } of docs) {
    const filePath = join(docsDir, `${key}.md`);
    const expected = content + '\n';
    if (!checkMode) {
      writeFileSync(filePath, expected, 'utf8');
    } else if (isStale(filePath, expected)) {
      out.error(`✖ docs/skills/${key}.md is stale`);
      stale = true;
    }
  }

  const orphaned = reportOrphans(docsDir, docs, checkMode, out);

  if (checkMode) {
    if (!stale && !orphaned) return 0;
    out.error('Run `npm run generate-docs` to update.');
    return 1;
  }

  out.log(`✓ ${docs.length} skill docs generated in docs/skills/`);
  return 0;
}

if (isDirectExecution(import.meta.url)) process.exitCode = main();

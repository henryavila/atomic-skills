#!/usr/bin/env node
/**
 * Validate meta/catalog.yaml against the schema described in
 * docs/kb/skill-frontmatter-spec.md.
 *
 * Exit codes:
 *   0 — all skills valid
 *   1 — one or more validation errors
 *   2 — file/parse error
 *
 * Usage: node scripts/validate-skills.js [path/to/catalog.yaml]
 */

import { readFileSync, existsSync } from 'node:fs';
import { parse } from 'yaml';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { validateCatalog, validateReadmeMentions, collectSkills } from './lib/validate-skills-core.js';
import { isDirectExecution } from '../src/runtime-paths.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Parse the catalog, or print why it cannot be read and return null. */
function readCatalog(filePath, out) {
  if (!existsSync(filePath)) {
    out.error(`ERROR: file not found: ${filePath}`);
    return null;
  }
  let data;
  try {
    data = parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    out.error(`ERROR: failed to parse YAML: ${err.message}`);
    return null;
  }
  if (data == null || typeof data !== 'object') {
    out.error('ERROR: catalog.yaml root is not an object');
    return null;
  }
  return data;
}

// Cross-cutting README lint: catches `atomic-skills:<name>` mentions in
// static prose that don't resolve to any catalog entry.
function addReadmeIssues(report, data, readmePath) {
  if (!existsSync(readmePath)) return;
  const knownNames = new Set(collectSkills(data).map((s) => s.key));
  const readmeIssues = validateReadmeMentions(readFileSync(readmePath, 'utf8'), knownNames);
  if (readmeIssues.length === 0) return;
  report.failures.push({ location: '__readme__', issues: readmeIssues });
  report.failedSkills += 1;
  report.totalIssues += readmeIssues.length;
}

function printFailures(report, out) {
  for (const { location, issues } of report.failures) {
    out.error(`\n✖ ${location}`);
    for (const issue of issues) {
      out.error(`    - ${issue}`);
    }
  }
  out.error(
    `\n✖ ${report.totalIssues} issue(s) across ${report.failedSkills} skill(s) ` +
      `(of ${report.totalSkills} total)`
  );
}

/** Validate a catalog (default: meta/catalog.yaml under `projectRoot`); returns the exit code. */
export function main({ args = process.argv.slice(2), projectRoot = PROJECT_ROOT, out = console } = {}) {
  const defaultPath = join(projectRoot, 'meta', 'catalog.yaml');
  const filePath = args[0] || defaultPath;

  const data = readCatalog(filePath, out);
  if (data === null) return 2;

  const report = validateCatalog(data, {
    skillsDir: join(projectRoot, 'skills'),
    requireIronLaw: true,

    requireCatalogVersion: true,
    // v0.3 catalogs auto-require iron_law + product + body cross-check;
    // explicit flags keep the CLI intent obvious for future root versions.
    requireIronLawField: data.version === '0.3',
    requireProduct: data.version === '0.3',
    crossCheckIronLaw: data.version === '0.3',
  });

  if (report.parseError) {
    out.error(`ERROR: ${report.parseError}`);
    return 2;
  }

  // Only the default catalog is checked against the README, so an external
  // catalog path stays scoped to that file.
  if (filePath === defaultPath) addReadmeIssues(report, data, join(projectRoot, 'README.md'));

  if (report.totalIssues > 0) {
    printFailures(report, out);
    return 1;
  }

  const versionNote = report.versionsSeen.size === 1
    ? `schema_version ${[...report.versionsSeen][0]}`
    : `schema_versions ${[...report.versionsSeen].sort().join(', ')}`;
  out.log(`✓ All ${report.totalSkills} skills valid (${versionNote})`);
  return 0;
}

if (isDirectExecution(import.meta.url)) process.exitCode = main();

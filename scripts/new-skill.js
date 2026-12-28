#!/usr/bin/env node
/**
 * Scaffold a new `core` skill: write the body under skills/core/<name>.md and
 * insert a validation-passing entry into meta/catalog.yaml, then re-validate.
 *
 * The catalog is the forced source of truth — the husky pre-commit + CI gates
 * reject any skill body that lacks a catalog entry. This tool removes the only
 * manual step left: it produces both halves in sync, ready to commit.
 *
 * Usage:
 *   node scripts/new-skill.js <name> [options]
 *
 * Options:
 *   --title <t>         Title (default: "<Name> — TODO short title")
 *   --one-liner <s>     One-liner, 10-80 chars
 *   --description <s>   Catalog description
 *   --purpose <s>       Purpose sentence
 *   --emoji <e>         Emoji (default: 🧩)
 *   --version <X.Y.Z>   version_added (default: package.json version)
 *   --dry-run           Print what would change, write nothing
 *
 * After it runs, replace the TODO placeholders in both files, then commit.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { planScaffold } from './lib/scaffold-skill.js';
import { validateCatalog } from './lib/validate-skills-core.js';
import { isDirectExecution } from '../src/runtime-paths.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const FLAG_TO_FIELD = {
  '--title': 'title',
  '--one-liner': 'one_liner',
  '--description': 'description',
  '--purpose': 'purpose',
  '--emoji': 'emoji',
  '--version': 'version_added',
};

function parseArgs(argv) {
  const overrides = {};
  let name;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') {
      dryRun = true;
    } else if (token in FLAG_TO_FIELD) {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${token} requires a value`);
      overrides[FLAG_TO_FIELD[token]] = value;
      i += 1;
    } else if (token.startsWith('--')) {
      throw new Error(`unknown option: ${token}`);
    } else if (name === undefined) {
      name = token;
    } else {
      throw new Error(`unexpected argument: ${token}`);
    }
  }

  if (!name) throw new Error('skill name is required (usage: new-skill <name> [options])');
  return { name, overrides, dryRun };
}

/** Re-validate the written catalog with the options `npm run validate-skills` uses. */
function reportValidation(catalogPath, skillsDir, out) {
  const data = parse(readFileSync(catalogPath, 'utf8'));
  const report = validateCatalog(data, {
    skillsDir,
    requireIronLaw: true,

    requireCatalogVersion: true,
  });
  if (report.totalIssues === 0) return true;
  out.error('✖ scaffold written but validation failed:');
  for (const { location, issues } of report.failures) {
    out.error(`  ${location}`);
    for (const issue of issues) out.error(`    - ${issue}`);
  }
  return false;
}

function printDryRun(name, plan, out) {
  out.log(`[dry-run] would write skills/${plan.bodyRelPath}`);
  out.log(`[dry-run] would add core.${name} to meta/catalog.yaml\n`);
  out.log(plan.bodyText);
}

/** Scaffold a core skill under `projectRoot`; returns the exit code. */
export function main({ args = process.argv.slice(2), projectRoot = PROJECT_ROOT, out = console } = {}) {
  let parsed;
  try {
    parsed = parseArgs(args);
  } catch (err) {
    out.error(`✖ ${err.message}`);
    return 2;
  }

  const { name, overrides, dryRun } = parsed;
  const catalogPath = join(projectRoot, 'meta', 'catalog.yaml');
  const skillsDir = join(projectRoot, 'skills');
  const bodyPath = join(skillsDir, 'core', `${name}.md`);

  if (existsSync(bodyPath)) {
    out.error(`✖ body already exists: ${bodyPath}`);
    return 1;
  }

  let plan;
  try {
    plan = planScaffold({
      catalogText: readFileSync(catalogPath, 'utf8'),
      name,
      pkgVersion: JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')).version,
      overrides,
    });
  } catch (err) {
    out.error(`✖ ${err.message}`);
    return 1;
  }

  if (dryRun) {
    printDryRun(name, plan, out);
    return 0;
  }

  writeFileSync(bodyPath, plan.bodyText, 'utf8');
  writeFileSync(catalogPath, plan.catalogText, 'utf8');
  if (!reportValidation(catalogPath, skillsDir, out)) return 1;

  out.log(`✓ scaffolded core skill "${name}"`);
  out.log(`  - skills/${plan.bodyRelPath}`);
  out.log(`  - meta/catalog.yaml (core.${name})`);
  out.log('\nNext: replace the TODO placeholders, run `npm run generate-docs`, then commit.');
  return 0;
}

if (isDirectExecution(import.meta.url)) process.exitCode = main();

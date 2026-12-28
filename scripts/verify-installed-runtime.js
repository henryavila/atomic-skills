#!/usr/bin/env node
/**
 * F6/T-004 — Compare rendered desired set vs installed journal/disk.
 *
 * Modes:
 *   --check   read-only; exit 1 on stale/missing/modified drift (default)
 *   --repair  rewrite desired content for stale/missing paths only (opt-in);
 *             never clobber paths classified as modified/preserved without
 *             --force-modified (not enabled by default).
 *
 * Usage:
 *   node scripts/verify-installed-runtime.js --check [--base PATH] [--scope project|user]
 *   node scripts/verify-installed-runtime.js --repair --base PATH
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectExecution } from '../src/runtime-paths.js';

import { hashContent } from '../src/hash.js';
import { readManifest, writeManifest } from '../src/manifest.js';
import { computeSkillsFileSet } from '../src/providers/skills-file-set.js';
import {
  classifyFileState,
  summarizeVerification,
} from '../src/status-verify.js';
import { PUBLIC_IDE_IDS } from '../src/config.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKILLS_DIR = join(ROOT, 'skills');
const META_DIR = join(ROOT, 'meta');

function parseArgs(argv) {
  const out = {
    check: true,
    repair: false,
    base: null,
    scope: null,
    forceModified: false,
    includeUser: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--check') {
      out.check = true;
      out.repair = false;
    } else if (a === '--repair') {
      out.repair = true;
      out.check = false;
    } else if (a === '--base') out.base = resolve(argv[++i]);
    else if (a === '--scope') out.scope = argv[++i];
    else if (a === '--force-modified') out.forceModified = true;
    else if (a === '--include-user') out.includeUser = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

/**
 * Build desired content map for the manifest's ides/language/scope.
 * @param {object} manifest
 * @param {string} scope
 */
export function buildDesiredSet(manifest, scope) {
  const language = manifest.language || 'en';
  const ides = Array.isArray(manifest.ides) && manifest.ides.length > 0
    ? manifest.ides
    : PUBLIC_IDE_IDS;
  /** @type {Array<{ path: string, content: string, source?: string }>} */
  const files = computeSkillsFileSet({
    language,
    ides,
    skillsDir: SKILLS_DIR,
    metaDir: META_DIR,
    scope: scope === 'user' ? 'user' : 'project',
  });
  const byPath = new Map();
  for (const f of files) {
    byPath.set(f.path, {
      content: f.content,
      hash: hashContent(f.content),
      source: f.source,
    });
  }
  return byPath;
}

/**
 * @param {string} basePath
 * @param {object} [opts]
 * @returns {{
 *   ok: boolean,
 *   files: Array<object>,
 *   counts: Record<string, number>,
 *   basePath: string,
 *   scope: string,
 *   manifest?: object,
 *   desiredSize?: number,
 *   error?: string,
 * }}
 */
export function verifyInstalledRuntime(basePath, opts = {}) {
  const manifest = readManifest(basePath);
  if (!manifest) {
    return {
      ok: false,
      files: [],
      counts: {},
      basePath,
      scope: opts.scope || 'unknown',
      error: 'no manifest',
    };
  }

  const scope = opts.scope
    || (basePath === homedir() || basePath === resolve(homedir()) ? 'user' : 'project');
  const desired = buildDesiredSet(manifest, scope);
  const filesMap = manifest.files && typeof manifest.files === 'object' ? manifest.files : {};

  const paths = new Set([...Object.keys(filesMap), ...desired.keys()]);
  const files = [...paths].sort().map(
    (rel) => describeInstalledFile(basePath, rel, filesMap, desired),
  );

  const counts = summarizeVerification({ files });
  const drifted = files.some(isDriftedState);

  return {
    ok: !drifted,
    files,
    counts,
    basePath,
    scope,
    manifest,
    desiredSize: desired.size,
  };
}

function describeInstalledFile(basePath, rel, filesMap, desired) {
  const abs = join(basePath, rel);
  const onDisk = existsSync(abs);
  let diskHash = null;
  if (onDisk) {
    try {
      diskHash = hashContent(readFileSync(abs));
    } catch {
      diskHash = null;
    }
  }
  const installedHash = filesMap[rel]?.installed_hash
    ?? filesMap[rel]?.installedHash
    ?? null;
  const desiredEntry = desired.get(rel);
  const desiredHash = desiredEntry?.hash ?? null;

  const state = classifyFileState({
    exists: onDisk && diskHash != null,
    diskHash,
    installedHash,
    desiredHash,
  });

  return {
    path: rel,
    state,
    installedHash,
    diskHash,
    desiredHash,
    desiredContent: desiredEntry?.content ?? null,
    source: desiredEntry?.source ?? filesMap[rel]?.source,
  };
}

function isDriftedState(file) {
  return file.state === 'stale' || file.state === 'missing' || file.state === 'modified'
    || file.state === 'preserved' || file.state === 'conflict';
}

/**
 * Resolve install-relative path strictly under basePath (Codex F-011).
 * Rejects absolute segments, traversal, and existing symlink destinations.
 */
export function confinedInstallPath(basePath, relPath) {
  if (typeof relPath !== 'string' || !relPath || isAbsolute(relPath) || relPath.includes('\0')) {
    throw new Error(`unsafe install path: ${JSON.stringify(relPath)}`);
  }
  const base = resolve(basePath);
  const abs = resolve(base, relPath);
  const rel = relative(base, abs);
  if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
    throw new Error(`path escapes install root: ${relPath}`);
  }
  // Walk components; reject if any existing component is a symlink.
  let cursor = base;
  for (const part of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    if (!existsSync(cursor)) break;
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to repair through symlink: ${relPath}`);
    }
  }
  return abs;
}

/**
 * Repair stale/missing paths to desired content. Modified paths require force.
 * @param {ReturnType<typeof verifyInstalledRuntime>} report
 * @param {{ forceModified?: boolean }} [opts]
 */
export function repairInstalledRuntime(report, opts = {}) {
  if (!report.manifest) {
    throw new Error('cannot repair without manifest');
  }
  const repaired = [];
  const skipped = [];
  const filesMap = { ...(report.manifest.files || {}) };
  const context = {
    filesMap,
    repaired,
    skipped,
    forceModified: opts.forceModified,
  };

  for (const f of report.files) {
    repairInstalledFile(report.basePath, f, context);
  }

  writeManifest(report.basePath, {
    ...report.manifest,
    files: filesMap,
  });

  return { repaired, skipped };
}

function repairInstalledFile(basePath, file, context) {
  const { filesMap, repaired, skipped, forceModified } = context;
  if (file.state === 'unchanged' || file.state === 'updated') return;
  if (file.state === 'modified' || file.state === 'preserved' || file.state === 'conflict') {
    if (!forceModified) {
      skipped.push({ path: file.path, state: file.state, reason: 'local modification; pass --force-modified' });
      return;
    }
  }
  if (file.desiredContent == null) {
    // Desired removed — leave disk if modified; delete if stale/missing-from-desired tracked
    if (file.state === 'stale' || file.state === 'missing') {
      skipped.push({ path: file.path, state: file.state, reason: 'no desired content' });
    }
    return;
  }

  let abs;
  try {
    abs = confinedInstallPath(basePath, file.path);
  } catch (err) {
    skipped.push({ path: file.path, state: file.state, reason: err.message });
    return;
  }
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, file.desiredContent);
  const hash = hashContent(file.desiredContent);
  filesMap[file.path] = {
    ...(filesMap[file.path] || {}),
    installed_hash: hash,
    source: file.source,
  };
  repaired.push({ path: file.path, state: file.state, hash });
}

/**
 * Discover install bases for verification.
 *
 * Default (release/CI): only a project-scope manifest under cwd. A developer's
 * long-lived user-scope install under $HOME is often intentionally stale relative
 * to HEAD and must not fail release gates — pass --include-user or --base $HOME
 * to opt in.
 *
 * @param {string} [cwd]
 * @param {{ includeUser?: boolean }} [opts]
 */
export function discoverInstallBases(cwd = process.cwd(), opts = {}) {
  const bases = [];
  const projectManifest = join(cwd, '.atomic-skills', 'manifest.json');
  if (existsSync(projectManifest)) {
    bases.push({ base: cwd, scope: 'project' });
  }
  if (opts.includeUser) {
    const userBase = homedir();
    if (existsSync(join(userBase, '.atomic-skills', 'manifest.json'))) {
      bases.push({ base: userBase, scope: 'user' });
    }
  }
  return bases;
}

const USAGE = 'Usage: node scripts/verify-installed-runtime.js [--check|--repair] [--base PATH] [--scope project|user]';

function resolveTargets(args, cwd) {
  if (args.base) {
    return [{ base: args.base, scope: args.scope || (args.base === homedir() ? 'user' : 'project') }];
  }
  return discoverInstallBases(cwd, { includeUser: args.includeUser });
}

/** Repair one target and re-verify it; returns true when it is clean afterwards. */
function repairTarget(target, report, args, out) {
  const result = repairInstalledRuntime(report, { forceModified: args.forceModified });
  out.log(
    `Repaired ${result.repaired.length} path(s) at ${target.base}`
    + (result.skipped.length ? `; skipped ${result.skipped.length}` : ''),
  );
  for (const s of result.skipped) {
    out.log(`  skip ${s.path} (${s.state}): ${s.reason}`);
  }
  const after = verifyInstalledRuntime(target.base, { scope: target.scope });
  if (!after.ok) out.error(`Still drifted after repair: ${JSON.stringify(after.counts)}`);
  return after.ok;
}

/** Print one target's verification; returns true when it has no drift. */
function reportTarget(target, report, out) {
  const summary = Object.entries(report.counts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}=${n}`)
    .join(', ');
  out.log(`[${target.scope}] ${target.base}: ${report.ok ? 'OK' : 'DRIFT'} (${summary})`);
  for (const f of report.files.filter((x) => x.state !== 'unchanged' && x.state !== 'updated')) {
    out.error(`  ${f.state.padEnd(10)} ${f.path}`);
  }
  return report.ok;
}

/** Verify (or repair) the installs found from `cwd` or --base; returns the exit code. */
export function main({ args = process.argv.slice(2), cwd = process.cwd(), out = console } = {}) {
  try {
    const options = parseArgs(args);
    if (options.help) {
      out.log(USAGE);
      return 0;
    }

    const targets = resolveTargets(options, cwd);
    if (targets.length === 0) {
      // No project install in cwd — OK for --check in CI/source checkout.
      // User-scope $HOME is opt-in via --include-user (see discoverInstallBases).
      out.log(
        options.includeUser
          ? 'No installed runtime found under cwd or $HOME — nothing to verify.'
          : 'No project-scope install under cwd — nothing to verify (pass --include-user for $HOME).',
      );
      return 0;
    }

    let failed = false;
    for (const target of targets) {
      const report = verifyInstalledRuntime(target.base, { scope: target.scope });
      if (report.error) {
        out.error(`${target.base}: ${report.error}`);
        failed = true;
        continue;
      }
      const clean = options.repair
        ? repairTarget(target, report, options, out)
        : reportTarget(target, report, out);
      if (!clean) failed = true;
    }
    return failed ? 1 : 0;
  } catch (err) {
    out.error(err.message || err);
    return 2;
  }
}

if (isDirectExecution(import.meta.url)) process.exitCode = main();

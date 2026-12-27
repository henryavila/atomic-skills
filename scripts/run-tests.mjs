#!/usr/bin/env node
/**
 * Cross-platform test launcher for npm test.
 *
 * Why not a quoted shell glob?
 * - On Windows, npm passes the quoted glob literally and Node finds 0 files.
 * - Bare directory args (node --test tests) are unreliable across Node 22/24.
 *
 * This script walks tests/ + test/ and passes absolute paths to node --test.
 */
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDirectExecution } from '../src/runtime-paths.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function collectTestFiles(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      collectTestFiles(abs, acc);
    } else if (name.endsWith('.test.js')) {
      acc.push(abs);
    }
  }
  return acc;
}

/** Run node --test on every *.test.js under tests/ and test/; returns the exit code. */
export function main({ projectRoot = ROOT, spawn = spawnSync, out = console } = {}) {
  const files = [
    ...collectTestFiles(join(projectRoot, 'tests')),
    ...collectTestFiles(join(projectRoot, 'test')),
  ].sort();

  if (files.length === 0) {
    out.error('run-tests: no *.test.js files found under tests/ or test/');
    return 2;
  }

  const result = spawn(process.execPath, ['--test', ...files], {
    cwd: projectRoot,
    stdio: 'inherit',
    env: process.env,
  });

  if (result.error) {
    out.error(result.error);
    return 1;
  }
  return result.status ?? 1;
}

if (isDirectExecution(import.meta.url)) process.exitCode = main();

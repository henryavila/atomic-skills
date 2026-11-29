#!/usr/bin/env node
/**
 * Refuse to stage the version in package.json when npm already publishes it.
 *
 * Three outcomes, and only one of them lets the workflow continue:
 *
 *   - npm answers with the version        -> `::error::` and exit 1;
 *   - npm answers E404 for `<name>@<version>` -> "not on npm yet" and exit 0;
 *   - npm does not answer (network error, registry 5xx, `npx` cannot fetch
 *     npm itself)                        -> retry, then `::error::` naming the
 *     last failure and exit 2.
 *
 * An exit status alone cannot tell "the version is absent" from "the registry
 * could not be asked": npm exits non-zero for both. With `--json` npm writes
 * the error object to standard output, so the answer is read from there.
 * Verified against registry.npmjs.org with npm 11.19.1:
 *
 *   view @henryavila/atomic-skills@2.4.0              -> "2.4.0", exit 0
 *   view @henryavila/atomic-skills@99.99.99           -> E404, exit 1
 *   view @henryavila/atomic-skills-does-not-exist-xyz -> E404, exit 1
 *   view ... --registry http://127.0.0.1:9            -> FETCH_ERROR, exit 1
 *
 * The package that does not exist also answers E404: for this guard that is
 * the same answer, a version nobody can install.
 *
 * PUBLISH_GUARD_PAUSE_MS overrides the pause between attempts (default 2000).
 */
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

/** Same pin as the stage step: `npm stage` needs ≥ 11.5.1. */
const NPM = ['npx', '--yes', 'npm@11.19.1'];
const ATTEMPTS = 3;
const DEFAULT_PAUSE_MS = 2000;

function pauseMs() {
  const raw = process.env.PUBLISH_GUARD_PAUSE_MS;
  if (raw === undefined || raw === '') return DEFAULT_PAUSE_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_PAUSE_MS;
}

/** @param {string} text */
function firstLine(text) {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line !== '') ?? ''
  );
}

/**
 * The `code` of an npm `--json` error object, or '' when stdout is not one.
 * @param {string} stdout
 */
function errorCode(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return '';
  }
  const code = parsed && typeof parsed === 'object' ? parsed.error?.code : undefined;
  return typeof code === 'string' ? code : '';
}

/**
 * Ask npm once. `detail` says what went wrong when the answer is not usable.
 * @param {string} spec
 * @returns {{ outcome: 'published' | 'absent' | 'unknown', detail: string }}
 */
function askOnce(spec) {
  const result = spawnSync(NPM[0], [...NPM.slice(1), 'view', spec, 'version', '--json'], {
    encoding: 'utf8',
  });
  if (result.error) return { outcome: 'unknown', detail: result.error.message };
  const stdout = result.stdout ?? '';
  if (result.status === 0) {
    const version = stdout.trim();
    return version
      ? { outcome: 'published', detail: version }
      : { outcome: 'unknown', detail: 'npm printed no version' };
  }
  const code = errorCode(stdout);
  if (code === 'E404') return { outcome: 'absent', detail: '' };
  const reason = [code, firstLine(result.stderr ?? '')].filter((part) => part !== '').join(': ');
  return { outcome: 'unknown', detail: reason === '' ? `npm exited ${result.status}` : reason };
}

/**
 * Ask until npm gives an answer or the attempts run out.
 * @param {string} spec
 */
async function askUntilAnswered(spec) {
  const pause = pauseMs();
  let answer = { outcome: 'unknown', detail: 'no attempt ran' };
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    answer = askOnce(spec);
    if (answer.outcome !== 'unknown') return answer;
    if (attempt < ATTEMPTS) {
      console.log(`${spec}: npm did not answer (${answer.detail}); retrying in ${pause} ms`);
      await sleep(pause);
    }
  }
  return answer;
}

async function main() {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const spec = `${manifest.name}@${manifest.version}`;
  const answer = await askUntilAnswered(spec);
  if (answer.outcome === 'published') {
    console.log(`::error::${spec} is already on npm; bump package.json before staging again.`);
    process.exit(1);
  }
  if (answer.outcome === 'absent') {
    console.log(`${spec} is not on npm yet.`);
    return;
  }
  console.log(
    `::error::Could not ask the npm registry whether ${spec} is published (${answer.detail}); refusing to stage.`,
  );
  process.exit(2);
}

main();

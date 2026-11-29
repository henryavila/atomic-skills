/**
 * AS-PUB — the npm stage workflow prepares the toolchain its test step needs,
 * can be started by hand for the version in package.json, and tells "this
 * version is not on npm" apart from "the registry could not be asked".
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  readFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
  executablePublishKinds,
  isStageOnly,
} from '../scripts/release/release-workflow.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISH = join(ROOT, '.github/workflows/publish.yml');
const TEST = join(ROOT, '.github/workflows/test.yml');
const GUARD_NAME = 'Refuse a version already on npm';

/** @param {string} yaml */
function pythonVersion(yaml) {
  return yaml.match(/python-version:\s*['"]?([\w.]+)['"]?/)?.[1];
}

/** The workflow step that guards the stage step. */
function guardStep() {
  const doc = parse(readFileSync(PUBLISH, 'utf8'));
  const steps = doc.jobs.publish.steps;
  const step = steps.find((candidate) => candidate.name === GUARD_NAME);
  assert.ok(step, `missing the "${GUARD_NAME}" step`);
  assert.equal(typeof step.run, 'string', 'the guard step must run a script');
  return step;
}

/** The script the guard step runs, read from disk. */
function guardSource() {
  const target = guardStep().run.match(/scripts\/[\w./-]+\.js/)?.[0];
  assert.ok(target, 'the guard step must call a script under scripts/');
  return { target, source: readFileSync(join(ROOT, target), 'utf8') };
}

/**
 * A fake `npx` that answers `npm view` the way npm 11.19.1 does with `--json`
 * and records every query, so the test counts the attempts.
 */
const FAKE_NPX = [
  '#!/usr/bin/env bash',
  'printf \'%s\\n\' "$*" >> "$FAKE_NPX_LOG"',
  'attempt=$(wc -l < "$FAKE_NPX_LOG")',
  'case "${FAKE_NPX_ANSWER:-unreadable}" in',
  '  published) echo \'"9.9.9"\'; exit 0 ;;',
  '  absent) printf \'{"error":{"code":"E404","summary":"No match found for version"}}\\n\'; exit 1 ;;',
  '  flaky)',
  '    if [ "$attempt" -lt 3 ]; then printf \'{"error":{"code":"FETCH_ERROR"}}\\n\'; exit 1; fi',
  '    printf \'{"error":{"code":"E404"}}\\n\'; exit 1 ;;',
  '  *) printf \'{"error":{"code":"FETCH_ERROR","summary":"registry unreachable"}}\\n\'; exit 1 ;;',
  'esac',
  '',
].join('\n');

/**
 * Run the workflow's guard step from the repository root with a fake `npx` in
 * front of PATH.
 * @param {string} script the guard step's `run`
 * @param {'published' | 'absent' | 'unreadable' | 'flaky'} answer
 */
function runGuard(script, answer) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-guard-'));
  const bin = join(dir, 'bin');
  const log = join(dir, 'calls');
  try {
    mkdirSync(bin);
    writeFileSync(join(bin, 'npx'), FAKE_NPX, { mode: 0o755 });
    const result = spawnSync('bash', ['-c', script], {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        FAKE_NPX_ANSWER: answer,
        FAKE_NPX_LOG: log,
        // The pause is real in CI; the retries here must not sleep.
        PUBLISH_GUARD_PAUSE_MS: '0',
      },
    });
    const calls = existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter((line) => line.trim() !== '')
      : [];
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function packageSpec() {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  return `${manifest.name}@${manifest.version}`;
}

describe('publish.yml (npm stage)', () => {
  it('exists and is still a stage-only publish', () => {
    assert.ok(existsSync(PUBLISH), 'missing .github/workflows/publish.yml');
    const yaml = readFileSync(PUBLISH, 'utf8');
    const kinds = executablePublishKinds(yaml);
    assert.equal(kinds.stage, true, 'expected an executable `npm stage publish`');
    assert.equal(isStageOnly(kinds), true, 'expected no direct `npm publish`');
  });

  it('can be started by hand', () => {
    const yaml = readFileSync(PUBLISH, 'utf8');
    assert.match(yaml, /^on:\s*$/m, 'expected an on: block');
    assert.match(yaml, /^ {2}workflow_dispatch:\s*$/m, 'expected workflow_dispatch');
    assert.match(yaml, /^ {2}release:\s*$/m, 'release runs must keep working');
  });

  it('prepares the same Python toolchain as test.yml before npm test', () => {
    const yaml = readFileSync(PUBLISH, 'utf8');
    const testYaml = readFileSync(TEST, 'utf8');

    const setupPython = yaml.indexOf('actions/setup-python@v5');
    const qaSetup = yaml.search(/run:\s*bash scripts\/qa\.sh setup/);
    const npmTest = yaml.search(/run:\s*npm test/);

    assert.notEqual(setupPython, -1, 'expected actions/setup-python@v5');
    assert.notEqual(qaSetup, -1, 'expected `bash scripts/qa.sh setup`');
    assert.notEqual(npmTest, -1, 'expected `npm test`');
    assert.ok(setupPython < qaSetup, 'setup-python must run before qa.sh setup');
    assert.ok(qaSetup < npmTest, 'qa.sh setup must run before npm test');
    assert.equal(
      pythonVersion(yaml),
      pythonVersion(testYaml),
      'publish.yml must use the Python version of test.yml',
    );
  });

  it('refuses a version already on npm before staging', () => {
    const yaml = readFileSync(PUBLISH, 'utf8');
    guardStep();
    const guardAt = yaml.indexOf(`- name: ${GUARD_NAME}`);
    const stageAt = yaml.search(/stage publish/);
    assert.notEqual(stageAt, -1, 'expected the stage step');
    assert.ok(guardAt !== -1 && guardAt < stageAt, 'the guard must run before staging');

    const { source } = guardSource();
    assert.match(source, /is already on npm/, 'the guard must name an existing version');
    assert.equal(
      source.match(/npm@([\w.-]+)/)?.[1],
      yaml.match(/npx --yes npm@([\w.-]+) stage publish/)?.[1],
      'the guard must ask with the npm version it stages with',
    );
  });

  it('continues when npm answers E404 for the version', () => {
    const guard = runGuard(guardStep().run, 'absent');
    assert.equal(guard.status, 0, guard.stderr);
    assert.match(guard.stdout, /is not on npm yet/);
    assert.equal(guard.calls.length, 1, 'a definite answer needs no retry');
    assert.ok(
      guard.calls[0].includes(`view ${packageSpec()} version --json`),
      `expected an --json query for ${packageSpec()}, got: ${guard.calls[0]}`,
    );
  });

  it('refuses a version npm already answers for', () => {
    const guard = runGuard(guardStep().run, 'published');
    assert.notEqual(guard.status, 0, 'a version already on npm must be refused');
    assert.match(`${guard.stdout}${guard.stderr}`, /already/i);
    assert.equal(guard.calls.length, 1, 'a definite answer needs no retry');
  });

  it('fails when the registry cannot be asked, instead of staging', () => {
    const guard = runGuard(guardStep().run, 'unreadable');
    const output = `${guard.stdout}${guard.stderr}`;
    assert.notEqual(guard.status, 0, 'a failed query must not count as "not published"');
    assert.doesNotMatch(output, /is not on npm yet/, 'a broken query is not an answer');
    assert.match(output, /could not ask the npm registry/i);
    assert.equal(guard.calls.length, 3, 'the guard must try three times');
  });

  it('keeps trying while npm fails, then accepts a later answer', () => {
    const guard = runGuard(guardStep().run, 'flaky');
    assert.equal(guard.status, 0, guard.stderr);
    assert.match(guard.stdout, /is not on npm yet/);
    assert.equal(guard.calls.length, 3, 'two failures then the third attempt answers');
  });
});

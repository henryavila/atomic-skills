/**
 * AS-PUB — the npm stage workflow prepares the toolchain its test step needs
 * and can be started by hand for the version in package.json.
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
import { join, dirname } from 'node:path';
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

/** @param {string} yaml */
function pythonVersion(yaml) {
  return yaml.match(/python-version:\s*['"]?([\w.]+)['"]?/)?.[1];
}

function guardScript() {
  const doc = parse(readFileSync(PUBLISH, 'utf8'));
  const steps = doc.jobs.publish.steps;
  const step = steps.find((candidate) => candidate.name === 'Refuse a version already on npm');
  assert.ok(step, 'missing the "Refuse a version already on npm" step');
  assert.equal(typeof step.run, 'string', 'the guard step must run a script');
  return step.run;
}

/**
 * Run the guard with a fake `npx` that answers the `npm view` query with
 * `viewExit` (0 means the version is already published).
 * @param {string} script
 * @param {number} viewExit
 */
function runGuard(script, viewExit) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-guard-'));
  const bin = join(dir, 'bin');
  try {
    mkdirSync(bin);
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: '@scope/publish-guard', version: '9.9.9' }),
    );
    writeFileSync(
      join(bin, 'npx'),
      [
        '#!/usr/bin/env bash',
        'if [[ "$*" == *" view "* ]]; then',
        '  exit "${FAKE_VIEW_EXIT:-1}"',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return spawnSync('bash', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_VIEW_EXIT: String(viewExit),
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
    const guard = yaml.search(/npm@[\w.-]+\s+view\s/);
    const stage = yaml.search(/stage publish/);
    assert.notEqual(guard, -1, 'expected an `npm view` guard');
    assert.notEqual(stage, -1, 'expected the stage step');
    assert.ok(guard < stage, 'the guard must run before staging');
    assert.match(yaml, /already (?:on npm|published)/i);
  });

  it('fails when npm already answers for the version', () => {
    const script = guardScript();

    const unpublished = runGuard(script, 1);
    assert.equal(unpublished.status, 0, 'an unpublished version must pass the guard');

    const published = runGuard(script, 0);
    assert.notEqual(published.status, 0, 'a version already on npm must be refused');
    assert.match(`${published.stdout}${published.stderr}`, /already/i);
  });
});

import { describe, it, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../scripts/run-tests.mjs';
import { captureOutput } from './helpers/cli-project.js';

/** A spawnSync stand-in: records each call and answers with `result`. */
function fakeSpawn(result) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return result;
  };
  return { spawn, calls };
}

function writeFiles(root, relativePaths) {
  for (const relativePath of relativePaths) {
    const path = join(root, relativePath);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '');
  }
}

describe('run-tests launcher', () => {
  let projectRoot;

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('runs node --test on every *.test.js under tests/ and test/, sorted', () => {
    projectRoot = mkdtempSync(join(tmpdir(), 'run-tests-'));
    writeFiles(projectRoot, [
      'tests/a.test.js', 'tests/sub/b.test.js', 'test/c.test.js',
      'tests/helper.js', 'tests/notes.md', 'other/d.test.js',
    ]);
    const { spawn, calls } = fakeSpawn({ status: 0 });

    const code = main({ projectRoot, spawn, out: captureOutput().out });

    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, process.execPath);
    assert.deepEqual(calls[0].args, [
      '--test',
      join(projectRoot, 'test/c.test.js'),
      join(projectRoot, 'tests/a.test.js'),
      join(projectRoot, 'tests/sub/b.test.js'),
    ]);
    assert.equal(calls[0].options.cwd, projectRoot);
  });

  it('exits 2 without running anything when there is no test file', () => {
    projectRoot = mkdtempSync(join(tmpdir(), 'run-tests-'));
    writeFiles(projectRoot, ['tests/helper.js']);
    const { spawn, calls } = fakeSpawn({ status: 0 });
    const output = captureOutput();

    const code = main({ projectRoot, spawn, out: output.out });

    assert.equal(code, 2);
    assert.equal(output.stderr(), 'run-tests: no *.test.js files found under tests/ or test/');
    assert.equal(calls.length, 0);
  });

  const outcomes = [
    { name: 'exits 1 when the test process cannot start', result: { error: new Error('spawn failed') }, expected: 1 },
    { name: 'passes the test process exit code on', result: { status: 3 }, expected: 3 },
    { name: 'exits 1 when the test process has no exit code', result: { status: null }, expected: 1 },
  ];
  for (const { name, result, expected } of outcomes) {
    it(name, () => {
      projectRoot = mkdtempSync(join(tmpdir(), 'run-tests-'));
      writeFiles(projectRoot, ['tests/a.test.js']);
      const { spawn } = fakeSpawn(result);
      const output = captureOutput();

      const code = main({ projectRoot, spawn, out: output.out });

      assert.equal(code, expected);
      if (result.error) assert.match(output.stderr(), /spawn failed/);
    });
  }
});

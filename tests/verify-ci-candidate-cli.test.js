import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../scripts/verify-ci-candidate.js';
import { captureOutput } from './helpers/cli-project.js';

const SHA = 'abc1234567';

function job(os, nodeVersion) {
  return { os, nodeVersion, status: 'success', sha: SHA };
}

const FULL_RECEIPT = {
  schemaVersion: '1',
  status: 'full',
  candidateSha: SHA,
  jobs: ['linux', 'macos', 'windows'].flatMap((os) => [job(os, 'v22.18.0'), job(os, 'v24.11.0')]),
};

const PARTIAL_LINUX_RECEIPT = {
  schemaVersion: '1',
  status: 'partial',
  candidateSha: SHA,
  jobs: [job('linux', 'v22.18.0'), job('linux', 'v24.11.0')],
};

describe('verify-ci-candidate CLI', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'ci-candidate-cli-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeReceipt(receipt) {
    const path = join(tempDir, 'receipt.json');
    writeFileSync(path, JSON.stringify(receipt));
    return path;
  }

  function run(args) {
    const output = captureOutput();
    const code = main({ args, out: output.out });
    return { code, stdout: output.stdout(), stderr: output.stderr() };
  }

  it('prints the usage on --help', () => {
    const result = run(['--help']);

    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'Usage: node scripts/verify-ci-candidate.js --receipt PATH [options]');
  });

  it('exits 2 on an unknown argument', () => {
    const result = run(['--bogus']);

    assert.equal(result.code, 2);
    assert.equal(result.stderr, 'unknown argument: --bogus');
  });

  it('exits 2 when the receipt does not exist', () => {
    const missing = join(tempDir, 'absent.json');

    const result = run(['--receipt', missing]);

    assert.equal(result.code, 2);
    assert.equal(result.stderr, `receipt not found: ${missing}`);
  });

  it('exits 1 with the errors of an invalid receipt', () => {
    const receipt = writeReceipt({ ...FULL_RECEIPT, schemaVersion: '2', status: 'failed' });

    const result = run(['--receipt', receipt]);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /^schemaVersion must be "1"$/m);
    assert.match(result.stderr, /^receipt status is failed$/m);
  });

  it('accepts a full receipt that covers every OS and Node version', () => {
    const receipt = writeReceipt(FULL_RECEIPT);

    const result = run(['--receipt', receipt]);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `CI candidate receipt OK: status=full sha=${SHA} (allowPartial=false)`);
  });

  it('refuses a Linux-only partial receipt without --allow-partial', () => {
    const receipt = writeReceipt(PARTIAL_LINUX_RECEIPT);

    const result = run(['--receipt', receipt, '--require-os', 'linux']);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /receipt status is partial; pass --allow-partial/);
  });

  it('accepts a Linux-only partial receipt with --allow-partial and --require-os linux', () => {
    const receipt = writeReceipt(PARTIAL_LINUX_RECEIPT);

    const result = run(['--receipt', receipt, '--require-os', 'linux', '--allow-partial']);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `CI candidate receipt OK: status=partial sha=${SHA} (allowPartial=true)`);
  });
});

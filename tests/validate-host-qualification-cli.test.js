import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../scripts/validate-host-qualification.js';
import { REPO_ROOT, captureOutput } from './helpers/cli-project.js';

const COMMITTED_MANIFEST = join(REPO_ROOT, 'meta', 'host-qualification.json');
const COMMITTED_HOSTS = JSON.parse(readFileSync(COMMITTED_MANIFEST, 'utf8')).hosts.length;

describe('validate-host-qualification CLI', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'host-qualification-cli-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function run(args) {
    const output = captureOutput();
    const code = main({ args, out: output.out });
    return { code, stdout: output.stdout(), stderr: output.stderr() };
  }

  it('exits 2 with the usage when --manifest is missing', () => {
    const result = run([]);

    assert.equal(result.code, 2);
    assert.equal(result.stderr, 'Usage: node scripts/validate-host-qualification.js --manifest <path>');
  });

  it('exits 2 when the manifest does not exist', () => {
    const missing = join(tempDir, 'absent.json');

    const result = run(['--manifest', missing]);

    assert.equal(result.code, 2);
    assert.equal(result.stderr, `ERROR: host-qualification manifest not found: ${missing}`);
  });

  it('exits 1 with one ERROR line per problem in an invalid manifest', () => {
    const manifest = join(tempDir, 'bad.json');
    writeFileSync(manifest, JSON.stringify({ schemaVersion: '2', hosts: 'none' }));

    const result = run(['--manifest', manifest]);

    assert.equal(result.code, 1);
    assert.deepEqual(result.stderr.split('\n'), [
      'ERROR: schemaVersion must be "1" (got "2")',
      'ERROR: hosts must be an array',
    ]);
  });

  it('reports a valid manifest with its host count', () => {
    const result = run(['--manifest', COMMITTED_MANIFEST]);

    assert.equal(result.code, 0);
    assert.equal(result.stdout, `OK: host-qualification (${COMMITTED_HOSTS} hosts)`);
  });
});

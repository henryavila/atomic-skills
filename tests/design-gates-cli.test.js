import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { designGatePath, main } from '../scripts/design-gates.js';
import { captureOutput } from './helpers/cli-project.js';

const COMPLETE = {
  interviewAccepted: true,
  debateGate: { invoked: true, readyForValidation: true, singleApproach: false },
  researchDigest: 'projects/demo/sample/research-digest.md',
  criticVerdict: 'Approved',
  userApproved: true,
  status: 'ready',
};

describe('design-gates CLI', () => {
  let stateRoot;
  let gatePath;

  beforeEach(() => {
    stateRoot = mkdtempSync(join(tmpdir(), 'design-gates-cli-'));
    gatePath = designGatePath(stateRoot, 'demo', 'sample');
  });

  afterEach(() => {
    rmSync(stateRoot, { recursive: true, force: true });
  });

  function run(args) {
    const output = captureOutput();
    const code = main({ args, out: output.out });
    return { code, stdout: output.stdout(), stderr: output.stderr() };
  }

  function writeGate(gate) {
    mkdirSync(dirname(gatePath), { recursive: true });
    writeFileSync(gatePath, JSON.stringify(gate));
  }

  it('exits 2 with the usage when an argument is missing', () => {
    const result = run(['read', stateRoot, 'demo']);

    assert.equal(result.code, 2);
    assert.match(result.stderr, /^usage: design-gates\.js <read\|create\|update\|ready>/);
  });

  it('exits 1 when reading a gate that does not exist', () => {
    const result = run(['read', stateRoot, 'demo', 'sample']);

    assert.equal(result.code, 1);
    assert.equal(result.stderr, 'design-gates: missing demo/sample');
  });

  it('prints an existing gate as JSON', () => {
    writeGate({ schemaVersion: '0.1', slug: 'sample' });

    const result = run(['read', stateRoot, 'demo', 'sample']);

    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), { schemaVersion: '0.1', slug: 'sample' });
  });

  it('exits 1 when the gate file is not valid JSON', () => {
    mkdirSync(dirname(gatePath), { recursive: true });
    writeFileSync(gatePath, '{not json');

    const result = run(['read', stateRoot, 'demo', 'sample']);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /^design-gates: corrupt receipt at /);
  });

  it('creates a gate from --json and writes it', () => {
    const result = run(['create', stateRoot, 'demo', 'sample', '--json', '{"interviewAccepted":true}']);

    assert.equal(result.code, 0);
    const written = JSON.parse(readFileSync(gatePath, 'utf8'));
    assert.equal(written.interviewAccepted, true);
    assert.equal(written.projectId, 'demo');
    assert.equal(written.status, 'pending');
  });

  it('exits 1 when --json has no value', () => {
    const result = run(['create', stateRoot, 'demo', 'sample', '--json']);

    assert.equal(result.code, 1);
    assert.equal(result.stderr, 'design-gates: --json requires a value');
    assert.equal(existsSync(gatePath), false);
  });

  it('writes pending when create asks for ready with fields missing', () => {
    const result = run(['create', stateRoot, 'demo', 'sample', '--json', '{"status":"ready"}']);

    assert.equal(result.code, 0);
    assert.equal(JSON.parse(readFileSync(gatePath, 'utf8')).status, 'pending');
  });

  it('refuses to update a missing gate without --create', () => {
    const result = run(['update', stateRoot, 'demo', 'sample', '--json', '{}']);

    assert.equal(result.code, 1);
    assert.match(result.stderr, /no receipt for demo\/sample/);
    assert.equal(existsSync(gatePath), false);
  });

  it('creates a missing gate on update with --create', () => {
    const result = run(['update', stateRoot, 'demo', 'sample', '--json', '{"userApproved":true}', '--create']);

    assert.equal(result.code, 0);
    assert.equal(JSON.parse(readFileSync(gatePath, 'utf8')).userApproved, true);
  });

  it('lists the missing fields when a gate is not ready', () => {
    writeGate({ schemaVersion: '0.1', ...COMPLETE, userApproved: false, criticVerdict: null });

    const result = run(['ready', stateRoot, 'demo', 'sample']);

    assert.equal(result.code, 1);
    assert.equal(result.stderr, 'design-gates: not ready — missing: criticVerdict, userApproved');
  });

  it('reports a complete gate as ready', () => {
    writeGate({ schemaVersion: '0.1', ...COMPLETE });

    const result = run(['ready', stateRoot, 'demo', 'sample']);

    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'design-gates: ready ✓');
  });

  it('exits 2 on an unknown command', () => {
    const result = run(['delete', stateRoot, 'demo', 'sample']);

    assert.equal(result.code, 2);
    assert.equal(result.stderr, 'design-gates: unknown command delete');
  });
});

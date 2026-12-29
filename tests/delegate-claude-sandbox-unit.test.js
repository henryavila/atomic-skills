// The Linux answers of claude_sandbox.py, asked for by name so they are
// checked on every platform. The runner journeys around them need a real Linux
// (delegate-runner-claude-sandbox-deps.test.js), and on macOS they are skipped.
import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const ASSETS = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'shared', 'delegate-assets');

// PATH changes only inside Python: the interpreter itself starts normally.
const PROGRAM = `
import json, os, sys
sys.path.insert(0, sys.argv[1])
from delegate_lib import claude_sandbox as module
os.environ["PATH"] = sys.argv[2]
os.geteuid = lambda: int(sys.argv[3])
call, args = json.loads(sys.argv[4])
print(json.dumps(getattr(module, call)(*args)))
`;

describe('claude_sandbox.py', () => {
  let root;
  let bin;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'as-sandbox-unit-'));
    bin = join(root, 'bin');
    mkdirSync(bin);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function program(...names) {
    for (const name of names) writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  function ask(call, args, uid = 1000) {
    return JSON.parse(execFileSync('python3',
      ['-c', PROGRAM, ASSETS, bin, String(uid), JSON.stringify([call, args])], { encoding: 'utf8' }));
  }

  it('macOS needs nothing and an unknown platform is not checked', () => {
    assert.deepEqual(ask('claude_sandbox', ['darwin']),
      { ok: true, state: 'ok', missing: [], packages: [], fix: null });
    assert.deepEqual(ask('claude_sandbox', ['win32']),
      { ok: true, state: 'unchecked', missing: [], packages: [], fix: null });
  });

  it('Linux with both programs is ok', () => {
    program('bwrap', 'socat');
    assert.deepEqual(ask('claude_sandbox', ['linux']),
      { ok: true, state: 'ok', missing: [], packages: [], fix: null });
  });

  it('Linux names the missing programs, their packages and the install command', () => {
    program('apt-get');
    assert.deepEqual(ask('claude_sandbox', ['linux']), {
      ok: false, state: 'missing bwrap socat', missing: ['bwrap', 'socat'],
      packages: ['bubblewrap', 'socat'], fix: 'sudo apt-get install -y bubblewrap socat',
    });
    program('bwrap');
    assert.equal(ask('claude_sandbox', ['linux'], 0).fix, 'apt-get install -y socat');
  });

  it('with no known package manager the help names the packages instead of a command', () => {
    const sandbox = ask('claude_sandbox', ['linux']);
    assert.equal(sandbox.fix, null);
    assert.match(ask('sandbox_help', ['claude-review', sandbox]),
      /^claude-review cannot run: .* needs bwrap, socat, .*; install bubblewrap and socat with the system package manager; /);
    program('apk');
    assert.match(ask('sandbox_help', ['claude-review', ask('claude_sandbox', ['linux'], 0)]),
      /; install: apk add bubblewrap socat; /);
  });

  it('recognizes the refusal of Claude Code in any of the files, and ignores the ones it cannot read', () => {
    const quiet = join(root, 'quiet.txt');
    const refused = join(root, 'refused.txt');
    writeFileSync(quiet, 'Error: usage limit reached\n');
    writeFileSync(refused, 'Error: sandbox required but unavailable: socat not installed\n');
    assert.equal(ask('sandbox_unavailable', [null, join(root, 'absent.txt'), quiet]), false);
    assert.equal(ask('sandbox_unavailable', [quiet, refused]), true);
  });
});

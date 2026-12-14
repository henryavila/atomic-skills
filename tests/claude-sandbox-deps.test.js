// The installer's check of Claude Code's sandbox programs (src/claude-sandbox-deps.js):
// on Linux it needs bwrap and socat; it installs them only with a terminal,
// prints the exact command otherwise, and never fails the install.
import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { claudeSandboxDeps, ensureClaudeSandboxDeps } from '../src/claude-sandbox-deps.js';

describe('claude sandbox deps (installer)', () => {
  let root;
  let bin;

  function tool(name) {
    const path = join(bin, name);
    writeFileSync(path, '#!/bin/sh\nexit 0\n');
    chmodSync(path, 0o755);
  }
  function env() {
    return { PATH: bin, HOME: join(root, 'home') };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'as-sbx-deps-'));
    bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    tool('claude');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('macOS needs nothing installed', () => {
    assert.equal(claudeSandboxDeps({ platform: 'darwin', env: env() }).status, 'ok');
  });

  it('Linux without Claude Code has nothing to check', () => {
    rmSync(join(bin, 'claude'));
    assert.equal(claudeSandboxDeps({ platform: 'linux', env: env() }).status, 'no-claude');
  });

  it('Linux names the missing program and the exact apt-get command', () => {
    tool('bwrap');
    tool('apt-get');
    const state = claudeSandboxDeps({ platform: 'linux', env: env(), isRoot: false });
    assert.equal(state.status, 'missing');
    assert.deepEqual(state.missing, ['socat']);
    assert.equal(state.command, 'sudo apt-get install -y socat');
    const root_ = claudeSandboxDeps({ platform: 'linux', env: env(), isRoot: true });
    assert.equal(root_.command, 'apt-get install -y socat');
    rmSync(join(bin, 'bwrap'));
    assert.equal(claudeSandboxDeps({ platform: 'linux', env: env(), isRoot: false }).command,
      'sudo apt-get install -y bubblewrap socat');
    tool('bwrap');
    tool('socat');
    assert.equal(claudeSandboxDeps({ platform: 'linux', env: env() }).status, 'ok');
  });

  it('without a terminal it prints the command and runs nothing', async () => {
    tool('apt-get');
    const lines = [];
    let ran = false;
    const result = await ensureClaudeSandboxDeps({
      platform: 'linux', env: env(), isRoot: false, tty: false,
      run: () => { ran = true; return 0; }, log: (line) => lines.push(line),
    });
    assert.equal(ran, false);
    assert.equal(result.status, 'missing');
    assert.match(lines.join('\n'), /To install: sudo apt-get install -y bubblewrap socat/);
  });

  it('with a terminal it installs after the yes, and reports a failed install with the command', async () => {
    tool('apt-get');
    const lines = [];
    let argv = null;
    const ok = await ensureClaudeSandboxDeps({
      platform: 'linux', env: env(), isRoot: false, tty: true, confirm: () => true,
      run: (a) => { argv = a; tool('bwrap'); tool('socat'); return 0; }, log: (line) => lines.push(line),
    });
    assert.deepEqual(argv, ['sudo', 'apt-get', 'install', '-y', 'bubblewrap', 'socat']);
    assert.equal(ok.installed, true);
    rmSync(join(bin, 'socat'));
    lines.length = 0;
    const failed = await ensureClaudeSandboxDeps({
      platform: 'linux', env: env(), isRoot: false, tty: true,
      run: () => 1, log: (line) => lines.push(line),
    });
    assert.equal(failed.installed, false);
    assert.match(lines.join('\n'), /To install: sudo apt-get install -y socat/);
    lines.length = 0;
    let asked = false;
    const declined = await ensureClaudeSandboxDeps({
      platform: 'linux', env: env(), isRoot: false, tty: true, confirm: () => { asked = true; return false; },
      run: () => { throw new Error('must not run'); }, log: (line) => lines.push(line),
    });
    assert.equal(asked, true);
    assert.equal(declined.status, 'missing');
  });

  it('with no known package manager it says what to install', async () => {
    const lines = [];
    const result = await ensureClaudeSandboxDeps({
      platform: 'linux', env: env(), tty: true, log: (line) => lines.push(line),
    });
    assert.equal(result.command, null);
    assert.match(lines.join('\n'), /Install bubblewrap socat with the system package manager/);
  });
});

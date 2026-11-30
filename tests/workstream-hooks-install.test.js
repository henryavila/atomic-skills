/**
 * WS-13 — the installer registers the three workstream hooks, opt-in, on the
 * Claude Code settings surface, and leaves every other hook alone.
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isolateHomedir, assertIsolatedHomedir } from './helpers/isolate-homedir.js';
import {
  reconcileWorkstreamHooksSurface, workstreamHookCommand,
} from '../src/runtime-layers/workstream-hooks.js';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop'];
const FOREIGN_STOP = {
  hooks: [{ type: 'command', command: '/usr/local/bin/stop-guard.sh', timeout: 5 }],
};

function withHome(home, fn) {
  const restore = isolateHomedir(home);
  const originalSkip = process.env.ATOMIC_SKILLS_SKIP_GROK_HOST;
  process.env.ATOMIC_SKILLS_SKIP_GROK_HOST = '1';
  return Promise.resolve().then(() => {
    assertIsolatedHomedir(home);
    return fn();
  }).finally(() => {
    restore();
    if (originalSkip === undefined) delete process.env.ATOMIC_SKILLS_SKIP_GROK_HOST;
    else process.env.ATOMIC_SKILLS_SKIP_GROK_HOST = originalSkip;
  });
}

async function fixture(fn) {
  const home = mkdtempSync(join(tmpdir(), 'as-ws-home-'));
  const repo = mkdtempSync(join(tmpdir(), 'as-ws-repo-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await withHome(home, () => fn(home, repo));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
}

function cli(repo, ...args) {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' },
  });
}

function readSettings(home) {
  return JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
}

function commandsFor(settings, event) {
  return (settings.hooks?.[event] ?? [])
    .flatMap((entry) => (entry.hooks ?? []).map((hook) => hook.command))
    .filter((command) => typeof command === 'string');
}

function workstreamCommands(settings, event) {
  return commandsFor(settings, event).filter((command) => /delegate\.py"?\s+workstream\s+hook$/.test(command));
}

function hookEntry(settings, event, command) {
  return (settings.hooks?.[event] ?? []).find((entry) =>
    (entry.hooks ?? []).some((hook) => hook.command === command));
}

describe('workstream hooks install', () => {
  it('a default install registers no workstream hook and leaves a hand-pasted one alone', () => fixture(async (home, repo) => {
    const manual = {
      hooks: {
        Stop: [{
          hooks: [{
            type: 'command',
            command: 'python3 "$HOME/.claude/atomic-skills/_assets/delegate.py" workstream hook',
            timeout: 20,
          }],
        }],
      },
    };
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), `${JSON.stringify(manual, null, 2)}\n`);

    cli(repo, 'install', '--yes', '--ide', 'claude-code', '--lang', 'en');
    const settings = readSettings(home);
    for (const event of ['SessionStart', 'UserPromptSubmit']) {
      assert.deepEqual(workstreamCommands(settings, event), [], `${event} must stay untouched by default`);
    }
    assert.deepEqual(settings.hooks.Stop, manual.hooks.Stop, 'the hand-pasted hook is not an installer opt-in');
  }));

  it('--workstream-hooks registers the three entries once, and a re-install still has each once', () => fixture(async (home, repo) => {
    cli(repo, 'install', '--yes', '--ide', 'claude-code', '--lang', 'en', '--workstream-hooks');
    const expected = `python3 ${JSON.stringify(join(home, '.claude/atomic-skills/_assets/delegate.py'))} workstream hook`;

    for (const event of EVENTS) {
      const commands = workstreamCommands(readSettings(home), event);
      assert.deepEqual(commands, [expected], `${event} gets exactly the desired command`);
    }

    cli(repo, 'install', '--yes', '--ide', 'claude-code', '--lang', 'en', '--workstream-hooks');
    for (const event of EVENTS) {
      assert.deepEqual(workstreamCommands(readSettings(home), event), [expected], `${event} is not duplicated by a re-install`);
    }
  }));

  it('foreign Stop and auto-update SessionStart hooks survive install, re-install, opt-out and uninstall', () => fixture(async (home, repo) => {
    const settingsPath = join(home, '.claude', 'settings.json');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const baseline = {
      hooks: {
        Stop: [FOREIGN_STOP],
      },
    };
    writeFileSync(settingsPath, `${JSON.stringify(baseline, null, 2)}\n`);
    const baselineBytes = readFileSync(settingsPath);

    cli(repo, 'install', '--yes', '--ide', 'claude-code', '--lang', 'en', '--workstream-hooks');
    const autoEntry = hookEntry(readSettings(home), 'SessionStart', join(home, '.atomic-skills/hooks/version-check.sh'));
    assert.ok(autoEntry, 'the auto-update SessionStart entry is registered');
    assert.deepEqual(readSettings(home).hooks.Stop[0], FOREIGN_STOP, 'foreign Stop survives install');

    cli(repo, 'install', '--yes', '--ide', 'claude-code', '--lang', 'en', '--workstream-hooks');
    let settings = readSettings(home);
    assert.deepEqual(settings.hooks.Stop[0], FOREIGN_STOP, 'foreign Stop survives a re-install');
    assert.deepEqual(hookEntry(settings, 'SessionStart', join(home, '.atomic-skills/hooks/version-check.sh')), autoEntry);
    for (const event of EVENTS) assert.equal(workstreamCommands(settings, event).length, 1);

    cli(repo, 'install', '--yes', '--ide', 'claude-code', '--lang', 'en', '--no-workstream-hooks');
    settings = readSettings(home);
    for (const event of EVENTS) assert.deepEqual(workstreamCommands(settings, event), [], `${event} removed by --no-workstream-hooks`);
    assert.deepEqual(settings.hooks.Stop[0], FOREIGN_STOP, 'foreign Stop survives the opt-out');
    assert.deepEqual(hookEntry(settings, 'SessionStart', join(home, '.atomic-skills/hooks/version-check.sh')), autoEntry);

    cli(repo, 'install', '--yes', '--ide', 'claude-code', '--lang', 'en', '--workstream-hooks');
    for (const event of EVENTS) assert.equal(workstreamCommands(readSettings(home), event).length, 1);

    cli(repo, 'uninstall', '--yes');
    assert.deepEqual(readFileSync(settingsPath), baselineBytes, 'uninstall restores the pre-install settings byte-for-byte');
  }));

  it('a non-Claude IDE gets no hook and the install says the hooks are Claude Code only', () => fixture(async (home, repo) => {
    const result = spawnSync(process.execPath, [CLI,
      'install', '--yes', '--ide', 'codex', '--lang', 'en', '--workstream-hooks'],
    { cwd: repo, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /workstream hooks.*Claude Code only/i);
    assert.equal(existsSync(join(home, '.claude', 'settings.json')), false, 'no Claude settings file is created');
    cli(repo, 'uninstall', '--yes');
  }));

  it('rejects --workstream-hooks together with --no-workstream-hooks', () => fixture(async (home, repo) => {
    const result = spawnSync(process.execPath, [CLI,
      'install', '--yes', '--workstream-hooks', '--no-workstream-hooks'],
    { cwd: repo, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /either --workstream-hooks or --no-workstream-hooks/);
  }));

  it('reconcile keeps an extra field on an owned workstream hook', () => {
    const base = mkdtempSync(join(tmpdir(), 'as-ws-reconcile-'));
    try {
      const command = workstreamHookCommand(base);
      const owned = { type: 'command', command, timeout: 20, async: true };
      mkdirSync(join(base, '.claude'), { recursive: true });
      writeFileSync(join(base, '.claude', 'settings.json'), `${JSON.stringify({
        hooks: { Stop: [{ hooks: [owned] }] },
      }, null, 2)}\n`);

      const removed = reconcileWorkstreamHooksSurface(base, { workstreamHooks: true });

      assert.equal(removed, 0);
      const settings = JSON.parse(readFileSync(join(base, '.claude', 'settings.json'), 'utf8'));
      assert.deepEqual(settings.hooks.Stop, [{ hooks: [owned] }]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

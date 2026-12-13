import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  git,
  initGitRepo,
  makeFakeBin,
  runDelegate,
  runDelegateAsync,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

describe('delegate.py work outside the executor worktree', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let linkedDir;
  let extraDir;
  let outDir;
  let runningDir;
  let cardPath;
  let baseEnv;
  let busyChild = null;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-outside-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    linkedDir = join(root, 'linked');
    extraDir = join(root, 'extra');
    outDir = join(root, 'out');
    runningDir = join(atomicHome, 'delegate', 'running');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/cwd', linkedDir);

    const fakes = makeFakeBin(root);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task OUTSIDE-1\nImplement feature X.\n');

    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
    };
  });

  afterEach(() => {
    if (busyChild) {
      try { process.kill(-busyChild.pid, 'SIGTERM'); } catch {}
      busyChild = null;
    }
    rmSync(root, { recursive: true, force: true });
  });

  async function waitFor(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await pause(50);
    }
    throw new Error(`${label} timed out after ${timeoutMs}ms`);
  }

  function runArgs(id, cwd, role = 'implement', profile = 'flash') {
    return ['run', '--id', id, '--task', 'outside', '--role', role,
      '--profile', profile, '--cwd', cwd, '--card', cardPath, '--out', outDir,
      '--confirmed'];
  }

  it('commits only in --cwd: no outside_cwd key and failure none', () => {
    const res = runDelegate(runArgs('OUT1', linkedDir), {
      ...baseEnv,
      FAKE_COMMIT_FILE: 'work.txt',
    });
    assert.equal(res.status, 0, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'none', res.stderr);
    assert.equal('outside_cwd' in rec, false);
  });

  it('commits in --cwd and creates branch x: branches_new names it but the run passes', () => {
    const res = runDelegate(runArgs('OUT2', linkedDir), {
      ...baseEnv,
      FAKE_COMMIT_FILE: 'work.txt',
      FAKE_GIT_CMDS: JSON.stringify([['branch', 'x']]),
    });
    assert.equal(res.status, 0, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'none', res.stderr);
    assert.deepEqual(rec.outside_cwd.branches_new, ['x']);
  });

  it('creates a worktree elsewhere without touching --cwd: wrote_outside_cwd', () => {
    const res = runDelegate(runArgs('OUT3', linkedDir), {
      ...baseEnv,
      FAKE_GIT_CMDS: JSON.stringify([
        ['worktree', 'add', '-q', '-b', 'x', extraDir],
        ['-C', extraDir, 'commit', '--allow-empty', '-m', 'work outside'],
      ]),
    });
    assert.equal(res.status, 1, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'wrote_outside_cwd', res.stderr);
    assert.deepEqual(rec.outside_cwd.branches_new, ['x']);
    assert.deepEqual(rec.outside_cwd.worktrees_new, [extraDir]);
  });

  it('moves the branch of a worktree another run has busy: not counted', () => {
    mkdirSync(runningDir, { recursive: true });
    busyChild = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    busyChild.unref();
    writeFileSync(join(runningDir, `codex-busy-${busyChild.pid}.json`), JSON.stringify({
      id: 'busy', project: 'repo', profile: 'flash', role: 'implement',
      cwd: linkedDir, machine: 'test', pid: busyChild.pid, pgid: busyChild.pid,
    }));

    const res = runDelegate(runArgs('OUT4', repoDir), {
      ...baseEnv,
      FAKE_GIT_CMDS: JSON.stringify([
        ['-C', linkedDir, 'commit', '--allow-empty', '-m', 'moved by another run'],
      ]),
    });
    assert.equal(res.status, 0, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'none', res.stderr);
    assert.equal('outside_cwd' in rec, false);
  });

  it('records outside_cwd immediately after uncommitted', () => {
    const res = runDelegate(runArgs('OUT7', linkedDir), {
      ...baseEnv,
      FAKE_COMMIT_FILE: 'work.txt',
      FAKE_GIT_CMDS: JSON.stringify([['branch', 'x']]),
    });
    assert.equal(res.status, 0, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    const keys = Object.keys(rec);
    assert.equal('outside_cwd' in rec, true, res.stderr);
    assert.equal(keys.indexOf('outside_cwd'), keys.indexOf('uncommitted') + 1);
  });

  it('a run with nothing outside keeps exactly the keys it had before DG-8', () => {
    const res = runDelegate(runArgs('OUT8', linkedDir), {
      ...baseEnv,
      FAKE_COMMIT_FILE: 'work.txt',
    });
    assert.equal(res.status, 0, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.deepEqual(Object.keys(rec), [
      'kind', 'id', 'project', 'task', 'role', 'executor', 'model', 'family',
      'user_confirmed', 'started', 'duration_s', 'exit_code', 'timed_out',
      'completed', 'wait_s', 'failure', 'peak', 'base', 'head', 'commits',
      'files_changed', 'dirty_before', 'dirty_after', 'uncommitted', 'card',
      'stdout', 'stderr', 'attempt', 'prompt', 'access', 'diff_bytes',
      'diff_decoded_replaced', 'attached', 'attached_bytes', 'card_bytes',
      'prompt_bytes', 'orphans', 'machine', 'repo', 'milestone', 'runner',
    ]);
  });

  it('a review run that creates a branch has no outside_cwd key', () => {
    const res = runDelegate(runArgs('OUT5', linkedDir, 'review', 'flash-review'), {
      ...baseEnv,
      FAKE_STDOUT: 'Read the branch; nothing wrong.\nFINDINGS 0\n',
      FAKE_GIT_CMDS: JSON.stringify([['branch', 'x']]),
    });
    assert.equal(res.status, 0, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'none', res.stderr);
    assert.equal('outside_cwd' in rec, false);
  });

  it('the slot file of a running local run names its absolute cwd after role', async () => {
    const release = join(root, 'release');
    const { done } = runDelegateAsync(runArgs('OUT6', linkedDir), {
      ...baseEnv,
      FAKE_WAIT_FILE: release,
      FAKE_WAIT_TIMEOUT: '30',
    });
    try {
      let slot = null;
      await waitFor(() => {
        if (!existsSync(runningDir)) return false;
        const name = readdirSync(runningDir).find(
          (f) => f.startsWith('opencode-OUT6-') && f.endsWith('.json'));
        if (!name) return false;
        slot = JSON.parse(readFileSync(join(runningDir, name), 'utf8'));
        return true;
      }, 20000, 'the slot file of the running run');
      assert.equal(slot.cwd, linkedDir);
      const keys = Object.keys(slot);
      assert.equal(keys.indexOf('cwd'), keys.indexOf('role') + 1);
    } finally {
      writeFileSync(release, 'go\n');
      const res = await done;
      assert.equal(res.status, 0, res.stderr);
    }
  });
});

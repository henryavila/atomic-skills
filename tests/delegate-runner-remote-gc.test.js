import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  readdirSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  git,
  initGitRepo,
  makeFakeRemoteRunner,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

// The host side sees only what remote-runner leaves in its own HOME. This
// suite builds real git checkouts there and runs the fake remote-runner from
// the shared kit, so remote-gc is exercised through the same sync/run path as
// a real host run.

describe('delegate.py remote-gc', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let remote;
  let hostBase;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-gc-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    remote = makeFakeRemoteRunner(root);
    hostBase = join(remote.home, '.atomic-skills/delegate/remote');
    baseEnv = {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_REMOTE_RUNNER: remote.path,
      FAKE_REMOTE_ROOT: remote.root,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function gc(extra = [], env = {}) {
    return runDelegate(
      ['remote-gc', '--host', 'devbox', '--cwd', repoDir, ...extra],
      { ...baseEnv, ...env },
    );
  }

  it('passes the explicit timeout to the host run', () => {
    const res = gc(['--timeout', '5'], { FAKE_REMOTE_ARGV_LOG: remote.argvLog });
    assert.equal(res.status, 0, res.stderr);
    const argv = readFileSync(remote.argvLog, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).find(args => args[0] === 'run');
    assert.equal(argv[argv.indexOf('--timeout') + 1], '5');
  });

  // Mirrors delegate.py's safe_remote_name + remote_task_dir.
  function taskDirName(id) {
    const raw = String(id);
    const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '') || 'task';
    return `${safe.slice(0, 120)}-${createHash('sha256').update(raw).digest('hex').slice(0, 8)}`;
  }

  function setAge(dir, days) {
    const when = new Date(Date.now() - days * 24 * 3600 * 1000);
    for (const name of ['HEAD', 'index', 'FETCH_HEAD']) {
      const file = join(dir, '.git', name);
      if (existsSync(file)) utimesSync(file, when, when);
    }
  }

  function makeCheckout({
    project = 'proj',
    task,
    name = 'tree',
    ageDays = null,
    dirty = false,
    untracked = false,
  }) {
    const dir = join(hostBase, project, task, name);
    mkdirSync(dir, { recursive: true });
    initGitRepo(dir);
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\ntarget/\n');
    git(dir, 'add', '.gitignore');
    git(dir, 'commit', '-m', 'ignore build output');
    writeFileSync(join(dir, 'tracked.txt'), 'tracked\n');
    git(dir, 'add', 'tracked.txt');
    git(dir, 'commit', '-m', 'tracked file');
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules/junk.js'), 'junk\n');
    mkdirSync(join(dir, 'target'));
    writeFileSync(join(dir, 'target/artifact'), 'junk\n');
    if (untracked) writeFileSync(join(dir, 'notes.txt'), 'untracked\n');
    if (dirty) writeFileSync(join(dir, 'tracked.txt'), 'edited\n');
    if (ageDays !== null) setAge(dir, ageDays);
    return dir;
  }

  function report(stdout) {
    const lines = stdout.trim().split('\n').filter(Boolean);
    const last = lines.pop();
    return { rows: lines.map(line => line.split('\t')), last };
  }

  function actions(rows) {
    return rows.map(row => `${row[0]} ${row[1]}`).sort();
  }

  it('G01 removes only ignored build output from a recent checkout', () => {
    const tree = makeCheckout({ task: 'task-1', untracked: true });
    const res = gc(['--older-than', '7d']);
    assert.equal(res.status, 0, res.stderr);
    const { rows, last } = report(res.stdout);
    assert.deepEqual(rows, [['cleaned', 'proj/task-1/tree']]);
    assert.match(last, /^freed\t\d+\tfree-before\t\d+\tfree-after\t\d+$/);
    const space = last.split('\t');
    assert.ok(Number(space[3]) > 0, `free-before must come from df: ${last}`);
    assert.ok(Number(space[5]) > 0, `free-after must come from df: ${last}`);
    assert.equal(existsSync(join(tree, 'node_modules')), false);
    assert.equal(existsSync(join(tree, 'target')), false);
    assert.equal(readFileSync(join(tree, 'tracked.txt'), 'utf8'), 'tracked\n');
    assert.equal(readFileSync(join(tree, 'notes.txt'), 'utf8'), 'untracked\n',
      'an untracked file git does not ignore stays');
    assert.equal(existsSync(join(tree, '.git')), true);
  });

  it('G02 removes old clean checkouts and the task and project they leave empty', () => {
    const tree = makeCheckout({ task: 'task-2', name: 'tree', ageDays: 8 });
    const kept = makeCheckout({ task: 'task-2', name: 'kept-20260101T000000Z', ageDays: 8 });
    const res = gc(['--older-than', '7d']);
    assert.equal(res.status, 0, res.stderr);
    const { rows, last } = report(res.stdout);
    assert.deepEqual(actions(rows), [
      'removed proj/task-2/kept-20260101T000000Z',
      'removed proj/task-2/tree',
    ]);
    assert.match(last, /^freed\t\d+\tfree-before\t\d+\tfree-after\t\d+$/);
    assert.equal(existsSync(tree), false);
    assert.equal(existsSync(kept), false);
    assert.equal(existsSync(join(hostBase, 'proj', 'task-2')), false);
    assert.equal(existsSync(join(hostBase, 'proj')), false);
  });

  it('G03 keeps an old dirty checkout unless --include-dirty is passed', () => {
    const tree = makeCheckout({ task: 'task-3', ageDays: 8, dirty: true });
    const kept = gc(['--older-than', '7d']);
    assert.equal(kept.status, 0, kept.stderr);
    assert.deepEqual(report(kept.stdout).rows, [['kept-dirty', 'proj/task-3/tree']]);
    assert.equal(readFileSync(join(tree, 'tracked.txt'), 'utf8'), 'edited\n');
    assert.equal(existsSync(join(tree, '.git')), true);

    setAge(tree, 8);
    const removed = gc(['--older-than', '7d', '--include-dirty']);
    assert.equal(removed.status, 0, removed.stderr);
    assert.deepEqual(report(removed.stdout).rows, [['removed-dirty', 'proj/task-3/tree']]);
    assert.equal(existsSync(tree), false);
    assert.equal(existsSync(join(hostBase, 'proj')), false);
  });

  it('G04 skips a task an active host run names, or one with a fresh run directory', () => {
    const activeTask = taskDirName('ACTIVE-1');
    const activeTree = makeCheckout({ task: activeTask, ageDays: 30 });
    const runTask = 'run-task';
    const runTree = makeCheckout({ task: runTask, ageDays: 30 });
    mkdirSync(join(hostBase, 'proj', runTask, 'run'), { recursive: true });
    const otherTask = taskDirName('OTHER-1');
    const otherTree = makeCheckout({ task: otherTask, ageDays: 30 });

    mkdirSync(join(atomicHome, 'delegate', 'running-remote'), { recursive: true });
    writeFileSync(
      join(atomicHome, 'delegate', 'running-remote', 'flash-ACTIVE-1-token.json'),
      JSON.stringify({ id: 'ACTIVE-1', project: 'proj', machine: 'devbox', executor: 'flash' }),
    );
    writeFileSync(
      join(atomicHome, 'delegate', 'running-remote', 'flash-OTHER-1-token.json'),
      JSON.stringify({ id: 'OTHER-1', project: 'proj', machine: 'otherbox', executor: 'flash' }),
    );

    const res = gc(['--older-than', '7d']);
    assert.equal(res.status, 0, res.stderr);
    const { rows } = report(res.stdout);
    assert.deepEqual(actions(rows), [
      `removed proj/${otherTask}/tree`,
      `skipped-active proj/${activeTask}`,
      `skipped-active proj/${runTask}`,
    ]);
    assert.equal(existsSync(activeTree), true, 'a run listed for this host protects its checkout');
    assert.equal(existsSync(runTree), true, 'a fresh run directory protects its checkout');
    assert.equal(existsSync(otherTree), false, 'a run listed for another host protects nothing');
  });

  it('G05 --dry-run reports the action and changes nothing', () => {
    const oldTree = makeCheckout({ task: 'old', ageDays: 8 });
    const freshTree = makeCheckout({ task: 'fresh' });
    const res = gc(['--older-than', '7d', '--dry-run']);
    assert.equal(res.status, 0, res.stderr);
    const { rows, last } = report(res.stdout);
    assert.deepEqual(actions(rows), [
      'cleaned proj/fresh/tree',
      'removed proj/old/tree',
    ]);
    assert.match(last, /^freed\t0\tfree-before\t\d+\tfree-after\t\d+$/);
    assert.equal(existsSync(join(oldTree, 'node_modules')), true);
    assert.equal(existsSync(oldTree), true);
    assert.equal(existsSync(join(freshTree, 'target')), true);
    assert.equal(existsSync(join(hostBase, 'proj', 'old')), true);
  });

  it('G06 --project limits the work to one project', () => {
    const projectA = makeCheckout({ project: 'proj_a', task: 'task-a', ageDays: 8 });
    const projectB = makeCheckout({ project: 'proj_b', task: 'task-b', ageDays: 8 });
    const res = gc(['--older-than', '7d', '--project', 'proj a']);
    assert.equal(res.status, 0, res.stderr);
    const { rows } = report(res.stdout);
    assert.deepEqual(actions(rows), ['removed proj_a/task-a/tree']);
    assert.equal(existsSync(projectA), false);
    assert.equal(existsSync(projectB), true);
  });

  it('G07 never follows a symlink where a checkout is expected', () => {
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'victim.txt'), 'keep\n');
    const taskPath = join(hostBase, 'proj', 'task-7');
    mkdirSync(taskPath, { recursive: true });
    const link = join(taskPath, 'tree');
    symlinkSync(outside, link);

    const res = gc(['--older-than', '0']);
    assert.equal(res.status, 0, res.stderr);
    const { rows } = report(res.stdout);
    assert.deepEqual(rows, [['unknown', 'proj/task-7/tree']]);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(join(outside, 'victim.txt'), 'utf8'), 'keep\n');
    assert.equal(existsSync(taskPath), true);
  });

  it('G08 removes the runner markers of an old task and leaves a live one its own', () => {
    const oldTask = taskDirName('OLD-1');
    const oldMarkers = ['.delegate-run-a', '.delegate-run-b'];
    makeCheckout({ task: oldTask, ageDays: 8 });
    for (const name of oldMarkers) {
      writeFileSync(join(hostBase, 'proj', oldTask, name), '');
    }
    const freshTask = 'fresh-task';
    makeCheckout({ task: freshTask });
    writeFileSync(join(hostBase, 'proj', freshTask, '.delegate-run-c'), '');

    const res = gc(['--older-than', '7d']);
    assert.equal(res.status, 0, res.stderr);
    const { rows } = report(res.stdout);
    assert.deepEqual(actions(rows), [
      `cleaned proj/${freshTask}/tree`,
      `removed proj/${oldTask}/tree`,
    ]);
    assert.equal(existsSync(join(hostBase, 'proj', oldTask)), false,
      'the markers go with the emptied task directory');
    assert.equal(existsSync(join(hostBase, 'proj', freshTask, '.delegate-run-c')), true,
      'a checkout that remains keeps its markers');
  });
  it('reports transport failures on one line and removes its staging repository', () => {
    const wrapper = join(root, 'transport-fails');
    writeFileSync(wrapper, '#!/bin/sh\nif [ "$1" = "$FAIL_PHASE" ]; then\n  echo "first cause" >&2\n  echo "last cause" >&2\n  exit 9\nfi\nexec "$FAKE_TRANSPORT" "$@"\n');
    chmodSync(wrapper, 0o755);
    for (const phase of ['sync', 'run']) {
      for (const command of ['remote-gc', 'remote-clean']) {
        const res = runDelegate([command, '--host', 'devbox', '--cwd', repoDir], {
          ...baseEnv, DELEGATE_REMOTE_RUNNER: wrapper,
          FAKE_TRANSPORT: remote.path, FAIL_PHASE: phase,
        });
        assert.equal(res.status, 1, res.stderr);
        assert.equal(res.stderr.trim(), 'delegate: last cause');
        assert.deepEqual(readdirSync(repoDir).filter(name => name.startsWith('.delegate-')), []);
      }
    }
  });

  it('reports a missing transport and failed staging initialization without residue', () => {
    const missing = gc([], { DELEGATE_REMOTE_RUNNER: join(root, 'missing') });
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /delegate: cannot run remote-runner:/);
    const bin = join(root, 'broken-bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nexit 7\n');
    chmodSync(join(bin, 'git'), 0o755);
    const failed = gc([], { PATH: `${bin}:${baseEnv.PATH}` });
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /cannot prepare the remote-gc staging repository:/);
    assert.deepEqual(readdirSync(repoDir).filter(name => name.startsWith('.delegate-')), []);
  });

  it('ignores invalid active metadata when collecting an idle checkout', () => {
    const active = join(atomicHome, 'delegate', 'running-remote');
    mkdirSync(active, { recursive: true });
    for (const [name, text] of Object.entries({
      broken: '{', list: '[]', other: '{"machine":"other","project":"proj","id":"IDLE"}',
      incomplete: '{"machine":"devbox"}',
    })) writeFileSync(join(active, `${name}.json`), text);
    const checkout = makeCheckout({ task: 'idle', ageDays: 8 });
    const res = gc();
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(actions(report(res.stdout).rows), ['removed proj/idle/tree']);
    assert.equal(existsSync(checkout), false);
  });

});

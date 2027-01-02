import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  PYTHON3,
  REPO_ROOT,
  git,
  initGitRepo,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

const WAIT_HOOKS_EXAMPLE = join(
  REPO_ROOT, 'skills/shared/delegate-assets/workstream-hooks.example.json');

const FAKE_GH = `#!${PYTHON3}
import json, os, pathlib, sys

counter = pathlib.Path(os.environ["FAKE_GH_COUNTER"])
try:
    calls = int(counter.read_text()) if counter.exists() else 0
except ValueError:
    calls = 0
counter.write_text(str(calls + 1))

sequence = json.loads(os.environ["FAKE_GH_SEQ"])
mode = sequence[min(calls, len(sequence) - 1)]
log = os.environ.get("FAKE_GH_LOG")
if log:
    with open(log, "a") as handle:
        handle.write(json.dumps(sys.argv[1:]) + "\\n")

if mode == "fail":
    sys.exit(1)
if mode == "invalid":
    print("{not json")
    sys.exit(0)
if mode == "no_pr":
    print("[]")
    sys.exit(0)

row = {"number": 12, "url": "https://example.test/pr/12"}
checks = {
    "pending": [{"status": "IN_PROGRESS", "conclusion": None}],
    "pending_status": [{"state": "PENDING"}],
    "green": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
    "green_status": [{"state": "SUCCESS"}],
    "failed": [{"status": "COMPLETED", "conclusion": "FAILURE"}],
    "failed_status": [{"state": "ERROR"}],
}
if mode == "merged":
    row.update(state="MERGED", statusCheckRollup=[])
elif mode == "closed":
    row.update(state="CLOSED", statusCheckRollup=[])
elif mode == "weird":
    row.update(state="SOMETHING", statusCheckRollup=[])
elif mode in checks:
    row.update(state="OPEN", statusCheckRollup=checks[mode])
else:
    row.update(state="OPEN", statusCheckRollup=[])
print(json.dumps([row]))
`;

describe('delegate.py workstream wait-ci', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let binDir;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-wait-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    binDir = join(root, 'bin');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    initGitRepo(repoDir);
    baseEnv = {
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ws(args, env = {}) {
    return runDelegate(['workstream', ...args], { ...baseEnv, ...env }, repoDir);
  }

  function ok(args, env = {}) {
    const res = ws(args, env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res;
  }

  function init() {
    return ok(['init', 'WS', '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
      '--home', repoDir, '--integration-ref', 'main']);
  }

  function worktree(branch, path) {
    git(repoDir, 'worktree', 'add', '-q', '-b', branch, path);
  }

  function commitIn(dir, file, message) {
    writeFileSync(join(dir, file), `${message}\n`);
    git(dir, 'add', file);
    git(dir, 'commit', '-q', '-m', message);
  }

  function merge(branch, message = `merge ${branch}`) {
    git(repoDir, 'merge', '--no-ff', '-q', '-m', message, branch);
  }

  function addCard(id, branch, path, extra = []) {
    return ok(['add', 'card', '--id', id, '--title', `card ${id}`,
      '--role', 'implement', '--route', 'flash', '--review-route', 'codex-review',
      '--gate', 'true', '--branch', branch, '--worktree', path, ...extra]);
  }

  function writeMap(cards, milestone = 'm-main') {
    const dir = join(repoDir, '.atomic-skills');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'marcos.json'), `${JSON.stringify({
      schemaVersion: 1,
      id: 'project',
      title: 'Project',
      unit: 'cards',
      milestones: [{ id: milestone, title: 'Main', cards }],
    }, null, 2)}\n`);
    git(repoDir, 'add', '.atomic-skills/marcos.json');
    git(repoDir, 'commit', '-q', '-m', 'map');
  }

  function localDir(id = 'WS') {
    return join(atomicHome, 'delegate', 'workstreams', 'repo', id);
  }

  function addRun(item) {
    mkdirSync(localDir(), { recursive: true });
    const line = JSON.stringify({
      event: 'run_ended', item, token: `t-${item}`, outcome: 'reviewed',
      at: '2026-01-01T00:00:00+00:00',
    });
    appendFileSync(join(localDir(), 'runs.jsonl'), `${line}\n`);
  }

  function card(id = 'C1', branch = 'feat/c1') {
    const path = join(root, `wt-${id}`);
    worktree(branch, path);
    commitIn(path, `${id}.txt`, `${id} work`);
    addCard(id, branch, path);
    addRun(id);
    return path;
  }

  function fakeGh(sequence) {
    const path = join(binDir, 'gh');
    writeFileSync(path, FAKE_GH);
    chmodSync(path, 0o755);
    return {
      path,
      env: {
        DELEGATE_GH: path,
        FAKE_GH_SEQ: JSON.stringify(sequence),
        FAKE_GH_COUNTER: join(root, `gh-calls-${Math.random().toString(16).slice(2)}`),
      },
    };
  }

  function calls(env) {
    return existsSync(env.FAKE_GH_COUNTER)
      ? Number(readFileSync(env.FAKE_GH_COUNTER, 'utf8'))
      : 0;
  }

  function intervalValue(envInterval, explicit) {
    const code = 'import sys, types\n'
      + 'from delegate_lib.ws_wait import _interval\n'
      + 'a = types.SimpleNamespace(interval=None if sys.argv[1] == "none" else int(sys.argv[1]))\n'
      + 'print(_interval(a))';
    const env = { ...process.env, PYTHONPATH: join(REPO_ROOT, 'skills/shared/delegate-assets') };
    if (envInterval === undefined) delete env.DELEGATE_WS_WAIT_INTERVAL;
    else env.DELEGATE_WS_WAIT_INTERVAL = envInterval;
    return execFileSync(PYTHON3, ['-c', code, explicit], { encoding: 'utf8', env }).trim();
  }

  function waitCi(env, extra = []) {
    return ws(['wait-ci', '--workstream', 'WS', ...extra], env);
  }

  it('exits 2 and names the item when a pending pull request turns green', () => {
    init();
    card();
    const gh = fakeGh(['pending', 'pending', 'green']);
    const res = waitCi({ ...gh.env, DELEGATE_WS_WAIT_INTERVAL: '0.01' },
      ['--timeout', '30']);
    assert.equal(res.status, 2, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(calls(gh.env), 3);
    assert.deepEqual(res.stderr.trim().split('\n'),
      ['C1 green https://example.test/pr/12']);
  });

  it('exits 0 in silence when the timeout ends with the pull request still pending', () => {
    init();
    card();
    const gh = fakeGh(['pending']);
    const res = waitCi({ ...gh.env, DELEGATE_WS_WAIT_INTERVAL: '0.05' },
      ['--timeout', '1']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
    assert.ok(calls(gh.env) >= 2, 'the pending state was polled more than once');
  });

  it('exits 0 after one call per item when nothing is pending at the first poll', () => {
    init();
    card('C1', 'feat/c1');
    card('C2', 'feat/c2');
    const gh = fakeGh(['green']);
    const res = waitCi({ ...gh.env, DELEGATE_WS_WAIT_INTERVAL: '0.01' },
      ['--timeout', '30']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
    assert.equal(calls(gh.env), 2);
  });

  it('exits 0 in silence when the gh executable is missing or fails on every item', () => {
    init();
    card();

    const missing = waitCi({ DELEGATE_GH: join(root, 'no-such-gh') },
      ['--timeout', '30']);
    assert.equal(missing.status, 0, missing.stderr);
    assert.equal(missing.stdout, '');
    assert.equal(missing.stderr, '');

    const failing = fakeGh(['fail']);
    const res = waitCi({ ...failing.env, DELEGATE_WS_WAIT_INTERVAL: '0.01' },
      ['--timeout', '30']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
    assert.equal(calls(failing.env), 1);
  });

  it('exits 2 as soon as one of two pending pull requests settles', () => {
    init();
    card('C1', 'feat/c1');
    card('C2', 'feat/c2');
    const gh = fakeGh(['pending', 'pending', 'green', 'pending']);
    const res = waitCi({ ...gh.env, DELEGATE_WS_WAIT_INTERVAL: '0.01' },
      ['--timeout', '30']);
    assert.equal(res.status, 2, res.stderr);
    assert.equal(res.stdout, '');
    assert.deepEqual(res.stderr.trim().split('\n'),
      ['C1 green https://example.test/pr/12']);
    assert.equal(calls(gh.env), 4, 'the other card was never polled again');
  });

  it('exits 0 in silence when gh fails on every item in the middle of a wait', () => {
    init();
    card('C1', 'feat/c1');
    card('C2', 'feat/c2');
    const gh = fakeGh(['pending', 'pending', 'fail', 'fail', 'green']);
    const res = waitCi({ ...gh.env, DELEGATE_WS_WAIT_INTERVAL: '0.01' },
      ['--timeout', '30']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
    assert.equal(calls(gh.env), 4, 'the wait stopped before the later answer');
  });

  it('prints the value of every pending pull request transition', () => {
    init();
    card();
    const transitions = [
      ['green', 'C1 green https://example.test/pr/12'],
      ['green_status', 'C1 green https://example.test/pr/12'],
      ['failed', 'C1 failed https://example.test/pr/12'],
      ['failed_status', 'C1 failed https://example.test/pr/12'],
      ['merged', 'C1 merged https://example.test/pr/12'],
      ['closed', 'C1 closed https://example.test/pr/12'],
      ['no_pr', 'C1 no_pr'],
    ];
    for (const [mode, line] of transitions) {
      const gh = fakeGh(['pending', mode]);
      const res = waitCi({ ...gh.env, DELEGATE_WS_WAIT_INTERVAL: '0.01' },
        ['--timeout', '30']);
      assert.equal(res.status, 2, `${mode}: ${res.stderr}`);
      assert.equal(res.stdout, '', mode);
      assert.deepEqual(res.stderr.trim().split('\n'), [line], mode);
    }
  });

  it('maps an unreadable or unexpected answer to unknown in status', () => {
    init();
    card();
    for (const mode of ['weird', 'invalid']) {
      const gh = fakeGh([mode]);
      const status = JSON.parse(ok(['status', '--workstream', 'WS', '--json'], gh.env).stdout);
      assert.equal(status.items.find((item) => item.id === 'C1').ci, 'unknown', mode);
    }
  });

  it('lets an explicit --interval win over the environment', () => {
    assert.equal(intervalValue('1000', '7'), '7.0');
    assert.equal(intervalValue('0.5', 'none'), '0.5');
    assert.equal(intervalValue(undefined, 'none'), '60');
  });

  it('leaves out a dropped card', () => {
    init();
    card();
    ok(['drop', 'C1', '--reason', 'not needed']);
    const gh = fakeGh(['green']);
    const res = waitCi({ ...gh.env, DELEGATE_WS_WAIT_INTERVAL: '0.01' },
      ['--timeout', '30']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
    assert.equal(calls(gh.env), 0, 'a dropped card has no pull request to wait for');
  });

  it('does not poll a linked card integrated only through the map', () => {
    init();
    writeMap([{ id: 'M-1', size: 'P', done: 'squashed in abc' }]);
    const path = join(root, 'wt-C1');
    worktree('feat/c1', path);
    commitIn(path, 'C1.txt', 'C1 work');
    addCard('C1', 'feat/c1', path, ['--milestone-card', 'M-1']);
    addRun('C1');

    const gh = fakeGh(['green']);
    const res = waitCi({ ...gh.env, DELEGATE_WS_WAIT_INTERVAL: '0.01' },
      ['--timeout', '30']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
    assert.equal(calls(gh.env), 0);
  });

  it('ignores a card without a delivered outcome and one already integrated', () => {
    init();
    const draft = join(root, 'wt-draft');
    worktree('feat/draft', draft);
    commitIn(draft, 'draft.txt', 'draft work');
    addCard('C-draft', 'feat/draft', draft);

    const integrated = join(root, 'wt-integrated');
    worktree('feat/integrated', integrated);
    commitIn(integrated, 'integrated.txt', 'integrated work');
    merge('feat/integrated');
    addCard('C-integrated', 'feat/integrated', integrated);
    addRun('C-integrated');

    const gh = fakeGh(['green']);
    const res = waitCi({ ...gh.env, DELEGATE_WS_WAIT_INTERVAL: '0.01' },
      ['--timeout', '30']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
    assert.equal(calls(gh.env), 0);
  });

  it('refuses a timeout or interval that is not a positive integer', () => {
    init();
    for (const args of [['--timeout', '0'], ['--timeout', '-1'],
      ['--interval', '0'], ['--timeout', 'soon']]) {
      const res = waitCi({}, args);
      assert.equal(res.status, 2, `${args.join(' ')}: ${res.stdout}`);
      assert.equal(res.stdout, '');
    }
  });

  it('ships a Stop hook example that runs wait-ci asynchronously', () => {
    const value = JSON.parse(readFileSync(WAIT_HOOKS_EXAMPLE, 'utf8'));
    assert.deepEqual(Object.keys(value.hooks).sort(),
      ['SessionStart', 'Stop', 'UserPromptSubmit']);
    assert.equal(value.hooks.SessionStart.length, 1);
    assert.equal(value.hooks.UserPromptSubmit.length, 1);

    const commands = value.hooks.Stop.flatMap((entry) => entry.hooks.map((hook) => hook.command));
    assert.equal(commands.filter((command) => command.includes('workstream hook')).length, 1);
    const waits = value.hooks.Stop.flatMap((entry) => entry.hooks)
      .filter((hook) => hook.command.includes('workstream wait-ci'));
    assert.equal(waits.length, 1);
    assert.equal(waits[0].async, true);
    assert.equal(waits[0].asyncRewake, true);
    assert.ok(waits[0].timeout > 1500, 'the hook timeout is above the command default');
  });
});

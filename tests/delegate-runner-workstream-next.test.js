import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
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
  DELEGATE_PY,
  PYTHON3,
  REPO_ROOT,
  git,
  initGitRepo,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

const DELEGATE_ASSETS = join(REPO_ROOT, 'skills/shared/delegate-assets');

describe('delegate.py workstream next, state and the closing commands', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let homes;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-next-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    homes = new Map();
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    baseEnv = {
      HOME: emptyHome,
      DELEGATE_GH: join(root, 'gh-not-installed'),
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

  function ws(args, env = {}, cwd = repoDir) {
    return runDelegate(['workstream', ...args], { ...baseEnv, ...env }, cwd);
  }

  function ok(args, env = {}, cwd = repoDir) {
    const res = ws(args, env, cwd);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res;
  }

  function statusJson(id, env = {}) {
    const res = ok(['status', '--workstream', id, '--json'], env);
    return JSON.parse(res.stdout);
  }

  function nextJson(id, env = {}) {
    const res = ok(['next', '--workstream', id, '--json'], env);
    return JSON.parse(res.stdout);
  }

  function wsFolder(id) {
    return join(homes.get(id) || repoDir, '.atomic-skills', 'workstreams', id);
  }

  function eventsDir(id) {
    return join(wsFolder(id), 'events');
  }

  function eventNames(id) {
    return existsSync(eventsDir(id)) ? readdirSync(eventsDir(id)).sort() : [];
  }

  function readEvent(id, name) {
    return JSON.parse(readFileSync(join(eventsDir(id), name), 'utf8'));
  }

  function localDir(id) {
    return join(atomicHome, 'delegate', 'workstreams', 'repo', id);
  }

  function writeJsonl(id, name, lines) {
    mkdirSync(localDir(id), { recursive: true });
    const body = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n');
    writeFileSync(join(localDir(id), name), `${body}\n`);
  }

  function writeInbox(id, messages) {
    writeJsonl(id, 'inbox.jsonl', messages);
  }

  function writeRawEvent(id, name, payload) {
    mkdirSync(eventsDir(id), { recursive: true });
    writeFileSync(join(eventsDir(id), name), JSON.stringify(payload));
  }

  function writeRuns(id, events) {
    writeJsonl(id, 'runs.jsonl', events);
  }

  function init(id, extra = [], home = repoDir) {
    homes.set(id, home);
    return ok(['init', id, '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
      '--home', home, '--integration-ref', 'main', ...extra]);
  }

  function addCard(id, branch, worktree, extra = []) {
    return ok(['add', 'card', '--id', id, '--title', `card ${id}`,
      '--role', 'implement', '--route', 'flash', '--review-route', 'codex-review',
      '--gate', 'true', '--branch', branch, '--worktree', worktree, ...extra]);
  }

  function approve(id = 'WS') {
    writeInbox(id, [{ id: 'm-approve', at: '2026-01-01T00:00:00+00:00', session: 's',
      text: 'approved' }]);
    return ok(['approve', '--message', 'm-approve', '--route', 'flash',
      '--review-route', 'codex-review', '--workstream', id]);
  }

  function attachedCard(name, body = '# card\n') {
    const path = join(root, name);
    writeFileSync(path, body);
    return path;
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

  function processIdentity(pid) {
    return execFileSync(PYTHON3, ['-c',
      'import sys; from delegate_lib.slots import process_identity; print(process_identity(int(sys.argv[1])))',
      String(pid)], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: DELEGATE_ASSETS } }).trim();
  }

  function localMachine() {
    return execFileSync(PYTHON3, ['-c',
      'from delegate_lib.core import local_machine; print(local_machine())'],
    { encoding: 'utf8', env: { ...process.env, PYTHONPATH: DELEGATE_ASSETS } }).trim();
  }

  function states(id) {
    return Object.fromEntries(statusJson(id).items.map((item) => [item.id, item.state]));
  }

  function headNames() {
    return git(repoDir, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
  }

  it('derives every item state from committed events, git facts, runs and inbox', () => {
    init('WS');
    writeInbox('WS', [
      { id: 'm-old', at: '2026-01-01T00:00:00+00:00', session: 's', text: 'older message' },
      { id: 'm-new', at: '2026-01-02T00:00:00+00:00', session: 's', text: 'newer message' },
    ]);

    const wtClean = join(root, 'wt-clean');
    const wtIntegrated = join(root, 'wt-integrated');
    const wtSubject = join(root, 'wt-subject');
    addCard('C-clean', 'feat/clean', wtClean);
    addCard('C-integrated', 'feat/integrated', wtIntegrated);
    addCard('C-subject', 'feat/subject', wtSubject);
    addCard('C-dropped', 'feat/dropped', join(root, 'wt-dropped'));
    addCard('C-written', 'feat/written', join(root, 'wt-written'),
      ['--card', attachedCard('written.md')]);
    addCard('C-draft', 'feat/draft', join(root, 'wt-draft'));
    for (const id of ['C-gate', 'C-executor', 'C-nochanges', 'C-majors',
      'C-noreviewer', 'C-reviewpending', 'C-paused', 'C-passed', 'C-fixed']) {
      addCard(id, `feat/${id.toLowerCase()}`, join(root, `wt-${id}`));
    }
    addCard('C-elsewhere', 'feat/elsewhere', join(root, 'wt-elsewhere'));
    ok(['add', 'inbox', '--id', 'IN1', '--title', 'loose tip', '--text', 'tip']);
    ok(['add', 'inbox', '--id', 'IN2', '--title', 'triaged tip', '--text', 'tip']);
    ok(['add', 'decision', '--id', 'D1', '--title', 'which way',
      '--option', 'alpha', '--option', 'beta', '--recommendation', 'alpha']);
    ok(['add', 'decision', '--id', 'D2', '--title', 'already answered',
      '--option', 'yes', '--option', 'no', '--recommendation', 'yes']);
    ok(['add', 'decision', '--id', 'D3', '--title', 'dropped question',
      '--option', 'yes', '--option', 'no', '--recommendation', 'yes']);
    ok(['add', 'wait', '--id', 'W-date', '--title', 'past date', '--until-date', '2000-01-01']);
    ok(['add', 'wait', '--id', 'W-item', '--title', 'waits for IN2', '--until-item', 'IN2']);
    ok(['add', 'wait', '--id', 'W-future', '--title', 'future date', '--until-date', '2999-01-01']);
    ok(['add', 'wait', '--id', 'W-condition', '--title', 'a condition', '--condition', 'quota']);
    ok(['add', 'wait', '--id', 'W-closed', '--title', 'closed wait', '--until-date', '2999-01-01']);
    ok(['add', 'operator_task', '--id', 'O1', '--title', 'open task']);
    ok(['add', 'operator_task', '--id', 'O2', '--title', 'closed task']);

    worktree('feat/clean', wtClean);
    commitIn(wtClean, 'clean.txt', 'clean work');
    merge('feat/clean', 'merge C-clean');
    git(repoDir, 'worktree', 'remove', wtClean);
    git(repoDir, 'branch', '-d', 'feat/clean');

    worktree('feat/integrated', wtIntegrated);
    commitIn(wtIntegrated, 'integrated.txt', 'integrated work');
    merge('feat/integrated');

    worktree('feat/subject', wtSubject);
    commitIn(wtSubject, 'subject.txt', 'unmerged work');
    writeFileSync(join(repoDir, 'subject-main.txt'), 'main work\n');
    git(repoDir, 'add', 'subject-main.txt');
    git(repoDir, 'commit', '-q', '-m', 'work C-subject is integrated by subject');

    ok(['drop', 'C-dropped', '--reason', 'not needed']);
    ok(['drop', 'D3', '--reason', 'not needed']);
    ok(['triage', 'IN2', '--no-demand']);
    ok(['decide', 'D2', '--answer', 'yes', '--message', 'm-old']);
    ok(['done', 'W-closed', '--note', 'closed']);
    ok(['done', 'O2', '--note', 'closed']);

    writeRuns('WS', [
      { event: 'run_started', item: 'C-gate', token: 't1', pid: 1,
        process_start: 'x', machine: 'other', at: '2026-01-01T00:00:00+00:00' },
      { event: 'run_ended', item: 'C-gate', token: 't1', outcome: 'gate_failed',
        at: '2026-01-01T00:00:01+00:00' },
      { event: 'run_ended', item: 'C-executor', token: 't2', outcome: 'executor_failed',
        at: '2026-01-01T00:00:01+00:00' },
      { event: 'run_ended', item: 'C-nochanges', token: 't3', outcome: 'no_changes',
        at: '2026-01-01T00:00:01+00:00' },
      { event: 'run_ended', item: 'C-majors', token: 't4', outcome: 'open_majors',
        at: '2026-01-01T00:00:01+00:00' },
      { event: 'run_ended', item: 'C-noreviewer', token: 't5', outcome: 'no_reviewer',
        at: '2026-01-01T00:00:01+00:00' },
      { event: 'run_ended', item: 'C-reviewpending', token: 't6', outcome: 'review_pending',
        at: '2026-01-01T00:00:01+00:00' },
      { event: 'run_ended', item: 'C-paused', token: 't7', outcome: 'paused',
        at: '2026-01-01T00:00:01+00:00' },
      { event: 'run_ended', item: 'C-passed', token: 't8', outcome: 'reviewed',
        at: '2026-01-01T00:00:01+00:00' },
      { event: 'run_ended', item: 'C-fixed', token: 't9', outcome: 'fixed',
        at: '2026-01-01T00:00:01+00:00' },
      { event: 'run_started', item: 'C-elsewhere', token: 't10', pid: 2,
        process_start: 'x', machine: 'another-machine', at: '2026-01-01T00:00:00+00:00' },
      '{not json',
    ]);

    const status = statusJson('WS');
    const byId = Object.fromEntries(status.items.map((item) => [item.id, item]));
    assert.equal(byId['C-clean'].state, 'clean');
    assert.equal(byId['C-integrated'].state, 'integrated');
    assert.equal(byId['C-subject'].state, 'integrated');
    assert.equal(byId['C-dropped'].state, 'dropped');
    assert.equal(byId['C-written'].state, 'written');
    assert.equal(byId['C-draft'].state, 'draft');
    assert.equal(byId['C-gate'].state, 'gate_failed');
    assert.equal(byId['C-executor'].state, 'executor_failed');
    assert.equal(byId['C-nochanges'].state, 'no_changes');
    assert.equal(byId['C-majors'].state, 'open_majors');
    assert.equal(byId['C-noreviewer'].state, 'no_reviewer');
    assert.equal(byId['C-reviewpending'].state, 'review_pending');
    assert.equal(byId['C-paused'].state, 'paused');
    assert.equal(byId['C-passed'].state, 'ci');
    assert.equal(byId['C-passed'].ci, 'unknown');
    assert.equal(byId['C-fixed'].state, 'ci');
    assert.equal(byId['C-fixed'].ci, 'unknown');
    assert.equal(byId['C-elsewhere'].state, 'running_elsewhere');
    assert.equal(byId.IN1.state, 'untriaged');
    assert.equal(byId.IN2.state, 'triaged');
    assert.equal(byId.D1.state, 'open');
    assert.equal(byId.D2.state, 'answered');
    assert.equal(byId.D3.state, 'dropped');
    assert.equal(byId['W-date'].state, 'due');
    assert.equal(byId['W-item'].state, 'due');
    assert.equal(byId['W-future'].state, 'waiting');
    assert.equal(byId['W-condition'].state, 'waiting');
    assert.equal(byId['W-closed'].state, 'closed');
    assert.equal(byId.O1.state, 'open');
    assert.equal(byId.O2.state, 'closed');
    assert.deepEqual(status.untriaged_messages, ['m-new']);

    const text = ok(['status', '--workstream', 'WS']).stdout.split('\n');
    assert.equal(text[0], 'goal: ship it');
    assert.equal(text[1], 'done-when: tests pass');
    assert.ok(text.includes('C-integrated\tcard\tcard C-integrated\tintegrated'));
    assert.ok(text.includes('untriaged messages: 1'));
    assert.ok(text.some((line) => /^skipped events: 0\b/.test(line)));

    const statusMd = readFileSync(join(wsFolder('WS'), 'STATUS.md'), 'utf8');
    assert.equal(statusMd.split('\n')[0], '<!-- generated by delegate.py workstream; do not edit -->');
    assert.match(statusMd, /\| C-integrated \| card \| card C-integrated \| draft \|/);
    assert.match(statusMd, /\| C-written \| card \| card C-written \| written \|/);
    assert.match(statusMd, /\| C-dropped \| card \| card C-dropped \| dropped \|/);
    assert.match(statusMd, /\| D1 \| decision \| which way \| open \|/);
    assert.doesNotMatch(statusMd.split('## Open decisions')[1], /\| D2 \|/);
    assert.match(statusMd.split('## Open decisions')[1], /\| D1 \| which way \| alpha \/ beta \| alpha \|/);
  });

  async function runProcessTest() {
    init('WS');
    addCard('C-run', 'feat/run', join(root, 'wt-run'));
    addCard('C-interrupted', 'feat/interrupted', join(root, 'wt-interrupted'));
    addCard('C-elsewhere', 'feat/elsewhere', join(root, 'wt-elsewhere'));

    const live = spawn(PYTHON3, ['-c', 'import time; time.sleep(60)'], { stdio: 'ignore' });
    const liveIdentity = processIdentity(live.pid);
    const reaped = spawn(PYTHON3, ['-c', 'pass'], { stdio: 'ignore' });
    const reapedPid = reaped.pid;
    await once(reaped, 'exit');

    const machine = localMachine();
    writeRuns('WS', [
      { event: 'run_started', item: 'C-run', token: 'live', pid: live.pid,
        process_start: liveIdentity, machine, at: '2026-01-01T00:00:00+00:00' },
      { event: 'run_started', item: 'C-interrupted', token: 'gone', pid: reapedPid,
        process_start: liveIdentity, machine, at: '2026-01-01T00:00:00+00:00' },
      { event: 'run_started', item: 'C-elsewhere', token: 'other', pid: 3,
        process_start: 'x', machine: 'another-machine', at: '2026-01-01T00:00:00+00:00' },
    ]);

    const derived = states('WS');
    assert.equal(derived['C-run'], 'running');
    assert.equal(derived['C-interrupted'], 'interrupted');
    assert.equal(derived['C-elsewhere'], 'running_elsewhere');

    const next = nextJson('WS');
    assert.equal(next.action.item, 'C-interrupted');
    assert.equal(next.action.kind, 'interrupted');
    assert.equal(next.action.text, 'inspect the worktree and resume');

    live.kill('SIGTERM');
    await once(live, 'exit');
    assert.equal(states('WS')['C-run'], 'interrupted');
  }

  it('tells running from interrupted and from another machine', async () => {
    await runProcessTest();
  });

  it('triage is the first action and add --origin marks the message in the same commit', () => {
    init('WS');
    writeInbox('WS', [
      { id: 'm-old', at: '2026-01-01T00:00:00+00:00', session: 's', text: 'older' },
      { id: 'm-new', at: '2026-01-02T00:00:00+00:00', session: 's', text: 'newer' },
    ]);
    const before = nextJson('WS');
    assert.equal(before.action.kind, 'triage');
    assert.equal(before.action.text, 'triage: m-old, m-new');
    assert.equal(before.action.command, null);
    assert.equal(before.idle, null);

    addCard('C1', 'feat/c1', join(root, 'wt-c1'), ['--card', attachedCard('c1.md'),
      '--origin', 'm-old']);
    const names = headNames();
    const itemEvent = eventNames('WS').find((name) => {
      const event = readEvent('WS', name);
      return event.type === 'item_created' && event.data.item.id === 'C1';
    });
    const triagedEvent = eventNames('WS').find((name) => {
      const event = readEvent('WS', name);
      return event.type === 'triaged' && event.data.ids.includes('m-old');
    });
    assert.ok(itemEvent);
    assert.ok(triagedEvent);
    assert.ok(names.includes(`.atomic-skills/workstreams/WS/events/${itemEvent}`));
    assert.ok(names.includes(`.atomic-skills/workstreams/WS/events/${triagedEvent}`));
    assert.ok(names.includes('.atomic-skills/workstreams/WS/STATUS.md'));
    assert.deepEqual(states('WS'), { C1: 'written' });

    assert.equal(nextJson('WS').action.text, 'triage: m-new');
    ok(['triage', 'm-new', '--no-demand']);
    const after = nextJson('WS');
    assert.notEqual(after.action && after.action.kind, 'triage');
  });

  it('does not ask to triage an inbox item that was dropped', () => {
    init('WS');
    ok(['add', 'inbox', '--id', 'IN1', '--title', 'loose tip', '--text', 'tip']);
    assert.equal(nextJson('WS').action.text, 'triage: IN1');
    ok(['drop', 'IN1', '--reason', 'not needed']);
    const after = nextJson('WS');
    assert.equal(after.action, null);
    assert.equal(after.idle, 'all items closed: run workstream close');
  });

  it('next names the unknown pull request and then an integrated card with its worktree present', () => {
    init('WS');
    const wt = join(root, 'wt-c1');
    addCard('C1', 'feat/c1', wt);
    writeRuns('WS', [
      { event: 'run_ended', item: 'C1', token: 't', outcome: 'reviewed',
        at: '2026-01-01T00:00:00+00:00' },
    ]);
    const passed = nextJson('WS');
    assert.equal(passed.action.item, 'C1');
    assert.equal(passed.action.kind, 'ci_unknown');
    assert.equal(passed.action.text, 'the pull request state is unknown');

    worktree('feat/c1', wt);
    commitIn(wt, 'c1.txt', 'c1 work');
    merge('feat/c1');
    const integrated = nextJson('WS');
    assert.equal(integrated.action.kind, 'integrated');
    assert.equal(integrated.action.text,
      `remove worktree ${wt} and branch feat/c1`);
    assert.equal(states('WS').C1, 'integrated');
  });

  it('respects max_parallel when two written cards are ready', () => {
    init('WS2', ['--max-parallel', '2']);
    addCard('C1', 'feat/c1', join(root, 'wt-c1'), ['--workstream', 'WS2',
      '--card', attachedCard('c1.md')]);
    addCard('C2', 'feat/c2', join(root, 'wt-c2'), ['--workstream', 'WS2',
      '--card', attachedCard('c2.md')]);
    approve('WS2');
    const two = nextJson('WS2');
    assert.equal(two.action.item, 'C1');
    assert.equal(two.action.command,
      `python3 ${DELEGATE_PY} pipeline --workstream WS2 --item C1`);
    assert.deepEqual(two.parallel.map((action) => action.item), ['C2']);
    assert.equal(two.parallel[0].command,
      `python3 ${DELEGATE_PY} pipeline --workstream WS2 --item C2`);

    const wt1 = join(root, 'wt-ws1');
    worktree('feat/ws1', wt1);
    init('WS1', ['--max-parallel', '1'], wt1);
    addCard('C1', 'feat/c1', join(root, 'wt-c1'), ['--workstream', 'WS1',
      '--card', attachedCard('c1b.md')]);
    addCard('C2', 'feat/c2', join(root, 'wt-c2'), ['--workstream', 'WS1',
      '--card', attachedCard('c2b.md')]);
    approve('WS1');
    const one = nextJson('WS1');
    assert.equal(one.action.item, 'C1');
    assert.deepEqual(one.parallel, []);
  });

  it('subtracts a running card from max_parallel before offering written cards', async () => {
    init('WS', ['--max-parallel', '1']);
    addCard('C-run', 'feat/run', join(root, 'wt-run'),
      ['--card', attachedCard('run.md')]);
    addCard('C-written', 'feat/written', join(root, 'wt-written'),
      ['--card', attachedCard('written.md')]);
    approve('WS');

    const live = spawn(PYTHON3, ['-c', 'import time; time.sleep(60)'], { stdio: 'ignore' });
    try {
      writeRuns('WS', [
        { event: 'run_started', item: 'C-run', token: 'live', pid: live.pid,
          process_start: processIdentity(live.pid), machine: localMachine(),
          at: '2026-01-01T00:00:00+00:00' },
      ]);
      const one = nextJson('WS');
      assert.equal(one.action, null);
      assert.deepEqual(one.parallel, [], 'the running card uses the only slot');
      assert.equal(one.idle, 'waiting for a running card: C-run');

      const wt2 = join(root, 'wt-ws2');
      worktree('feat/ws2', wt2);
      init('WS2', ['--max-parallel', '2'], wt2);
      addCard('C-run2', 'feat/run2', join(root, 'wt-run2'),
        ['--workstream', 'WS2', '--card', attachedCard('run2.md')]);
      addCard('C-w1', 'feat/w1', join(root, 'wt-w1'),
        ['--workstream', 'WS2', '--card', attachedCard('w1.md')]);
      addCard('C-w2', 'feat/w2', join(root, 'wt-w2'),
        ['--workstream', 'WS2', '--card', attachedCard('w2.md')]);
      writeRuns('WS2', [
        { event: 'run_started', item: 'C-run2', token: 'live', pid: live.pid,
          process_start: processIdentity(live.pid), machine: localMachine(),
          at: '2026-01-01T00:00:00+00:00' },
      ]);
      approve('WS2');
      const two = nextJson('WS2');
      assert.equal(two.action.item, 'C-w1');
      assert.deepEqual(two.parallel, [],
        'one written card is left out because the running one takes a slot of two');
    } finally {
      live.kill('SIGTERM');
      await once(live, 'exit');
    }
  });

  it('unblocks a card when its card dependency integrates', () => {
    init('WS');
    addCard('C-a', 'feat/a', join(root, 'wt-a'), ['--card', attachedCard('a.md')]);
    addCard('C-b', 'feat/b', join(root, 'wt-b'), ['--card', attachedCard('b.md'),
      '--deps', 'C-a']);
    approve('WS');
    const blocked = nextJson('WS');
    assert.equal(blocked.action.item, 'C-a');
    assert.deepEqual(blocked.parallel, []);
    assert.equal(statusJson('WS').items.find((item) => item.id === 'C-b').blocked, true);

    worktree('feat/a', join(root, 'wt-a'));
    commitIn(join(root, 'wt-a'), 'a.txt', 'a work');
    merge('feat/a');
    const ready = nextJson('WS');
    assert.equal(ready.action.item, 'C-a');
    assert.equal(ready.action.kind, 'integrated');
    assert.deepEqual(ready.parallel.map((action) => action.item), ['C-b']);
    assert.equal(statusJson('WS').items.find((item) => item.id === 'C-b').blocked, false);
  });

  it('offers a draft card and then idles on the operator', () => {
    init('WS');
    addCard('C-draft', 'feat/draft', join(root, 'wt-draft'));
    const draft = nextJson('WS');
    assert.equal(draft.action.kind, 'write_card');
    assert.equal(draft.action.text,
      'write the card of C-draft and attach it with `workstream card C-draft --card PATH [--review-card PATH]`');

    ok(['drop', 'C-draft', '--reason', 'not needed']);
    ok(['add', 'decision', '--id', 'D1', '--title', 'first', '--option', 'a',
      '--option', 'b', '--recommendation', 'a']);
    ok(['add', 'decision', '--id', 'D2', '--title', 'second', '--option', 'x',
      '--option', 'y', '--recommendation', 'x']);
    const idle = nextJson('WS');
    assert.equal(idle.action, null);
    assert.equal(idle.idle, 'waiting for the operator: D1, D2');
    assert.deepEqual(idle.operator.map((entry) => entry.item), ['D1', 'D2']);
    assert.deepEqual(idle.operator[0], {
      item: 'D1', kind: 'decision', title: 'first', options: ['a', 'b'], recommendation: 'a',
    });
  });

  it('says everything is closed only when every item is closed', () => {
    init('WS');
    writeInbox('WS', [
      { id: 'm1', at: '2026-01-01T00:00:00+00:00', session: 's', text: 'answer me' },
    ]);
    ok(['add', 'decision', '--id', 'D1', '--title', 'choose', '--option', 'yes',
      '--option', 'no', '--recommendation', 'yes']);
    ok(['add', 'wait', '--id', 'W1', '--title', 'waiting', '--until-date', '2999-01-01']);
    ok(['decide', 'D1', '--answer', 'yes', '--message', 'm1']);
    ok(['done', 'W1', '--note', 'done']);
    const idle = nextJson('WS');
    assert.equal(idle.action, null);
    assert.equal(idle.idle, 'all items closed: run workstream close');
    assert.deepEqual(idle.operator, []);

    const closed = ok(['close']);
    assert.match(closed.stdout, /workstream WS closed/);
    const kinds = eventNames('WS').map((name) => readEvent('WS', name).type);
    assert.ok(kinds.includes('workstream_closed'));
    const statusMd = readFileSync(join(wsFolder('WS'), 'STATUS.md'), 'utf8');
    assert.equal(statusMd.split('\n')[0],
      '<!-- generated by delegate.py workstream; do not edit -->');
  });

  it('close refuses while an item or a message is open, then succeeds', () => {
    init('WS');
    ok(['add', 'decision', '--id', 'D1', '--title', 'choose', '--option', 'a',
      '--option', 'b', '--recommendation', 'a']);
    const before = git(repoDir, 'rev-parse', 'HEAD');
    const refused = ws(['close']);
    assert.equal(refused.status, 1);
    assert.match(refused.stdout + refused.stderr, /D1/);
    assert.equal(git(repoDir, 'rev-parse', 'HEAD'), before);

    writeInbox('WS', [
      { id: 'm1', at: '2026-01-01T00:00:00+00:00', session: 's', text: 'answer' },
      { id: 'm2', at: '2026-01-02T00:00:00+00:00', session: 's', text: 'loose' },
    ]);
    ok(['decide', 'D1', '--answer', 'a', '--message', 'm1']);
    const still = ws(['close']);
    assert.equal(still.status, 1);
    assert.match(still.stdout + still.stderr, /m2/);

    ok(['triage', 'm2', '--no-demand']);
    const succeeded = ws(['close']);
    assert.equal(succeeded.status, 0, succeeded.stderr);
    assert.match(succeeded.stdout, /workstream WS closed/);
  });

  it('decide refuses an unknown message and writes nothing', () => {
    init('WS');
    ok(['add', 'decision', '--id', 'D1', '--title', 'choose', '--option', 'a',
      '--option', 'b', '--recommendation', 'a']);
    const before = { head: git(repoDir, 'rev-parse', 'HEAD'), events: eventNames('WS') };
    const res = ws(['decide', 'D1', '--answer', 'a', '--message', 'm-unknown']);
    assert.equal(res.status, 2);
    assert.equal(res.stderr.trim().split('\n').length, 1);
    assert.equal(git(repoDir, 'rev-parse', 'HEAD'), before.head);
    assert.deepEqual(eventNames('WS'), before.events);
  });

  it('card copies the files and STATUS.md changes in the same commit as the event', () => {
    init('WS');
    const initial = headNames();
    assert.ok(initial.includes('.atomic-skills/workstreams/WS/STATUS.md'));
    addCard('C1', 'feat/c1', join(root, 'wt-c1'));
    const attached = ok(['card', 'C1', '--card', attachedCard('card.md', '# body\n'),
      '--review-card', attachedCard('review.md', '# review\n')]);
    assert.match(attached.stdout, /card C1 attached/);
    const names = headNames();
    assert.ok(names.includes('.atomic-skills/workstreams/WS/STATUS.md'));
    assert.ok(names.includes('.atomic-skills/workstreams/WS/cards/C1.md'));
    assert.ok(names.includes('.atomic-skills/workstreams/WS/cards/C1.review.md'));
    const event = eventNames('WS').map((name) => readEvent('WS', name))
      .find((value) => value.type === 'card_attached');
    assert.equal(event.data.item, 'C1');
    assert.equal(readFileSync(join(wsFolder('WS'), 'cards', 'C1.md'), 'utf8'), '# body\n');
    assert.equal(states('WS').C1, 'written');
  });

  it('a bad argument exits 2 with one line and writes nothing', () => {
    init('WS');
    ok(['add', 'inbox', '--id', 'IN1', '--title', 'tip', '--text', 'x']);
    const before = { head: git(repoDir, 'rev-parse', 'HEAD'), events: eventNames('WS') };
    const cases = [
      ['triage', 'missing', '--no-demand'],
      ['triage', 'IN1'],
      ['triage', 'IN1', '--no-demand', '--other-workstream', 'WS2'],
      ['triage', 'IN1', '--covered-by', 'NOPE'],
      ['done', 'IN1', '--note', 'x'],
      ['drop', 'NOPE', '--reason', 'x'],
      ['card', 'NOPE', '--card', attachedCard('x.md')],
      ['card', 'IN1', '--card', join(root, 'missing.md')],
    ];
    for (const args of cases) {
      const res = ws(args);
      assert.equal(res.status, 2, `${args.join(' ')}\n${res.stderr}`);
      assert.equal(res.stderr.trim().split('\n').length, 1, args.join(' '));
      assert.equal(git(repoDir, 'rev-parse', 'HEAD'), before.head, args.join(' '));
      assert.deepEqual(eventNames('WS'), before.events, args.join(' '));
    }
  });

  it('drops a running card as closed', () => {
    init('WS');
    addCard('C1', 'feat/c1', join(root, 'wt-c1'));
    writeRuns('WS', [
      { event: 'run_started', item: 'C1', token: 't', pid: 1, process_start: 'x',
        machine: 'another-machine', at: '2026-01-01T00:00:00+00:00' },
    ]);
    assert.equal(states('WS').C1, 'running_elsewhere');
    ok(['drop', 'C1', '--reason', 'abandoned']);
    assert.equal(states('WS').C1, 'dropped');
    assert.equal(nextJson('WS').action, null);
  });

  it('makes a due wait the action and prints the text form', () => {
    init('WS');
    ok(['add', 'wait', '--id', 'W1', '--title', 'a date', '--until-date', '2000-01-01']);
    ok(['add', 'operator_task', '--id', 'O1', '--title', 'open task']);
    const next = nextJson('WS');
    assert.equal(next.action.kind, 'wait_due');
    assert.equal(next.action.text,
      'the wait is over: a date; close it with `workstream done`');
    assert.equal(next.operator[0].kind, 'operator_task');
    assert.equal(next.operator[0].recommendation, null);

    const lines = ok(['next']).stdout.trim().split('\n');
    assert.equal(lines[0],
      'action: wait_due W1: the wait is over: a date; close it with `workstream done`');
    assert.ok(lines.includes('  O1 operator_task: open task'));
    assert.equal(lines[lines.length - 1], 'idle: -');
  });

  it('decide hashes the message, omits the text and stores it under the policy', () => {
    init('WS');
    writeInbox('WS', [
      { id: 'm1', at: '2026-01-01T00:00:00+00:00', session: 's', text: 'ship it' },
    ]);
    ok(['add', 'decision', '--id', 'D1', '--title', 'ship?', '--option', 'yes',
      '--option', 'no', '--recommendation', 'yes']);
    ok(['decide', 'D1', '--answer', 'yes', '--message', 'm1']);
    const decided = eventNames('WS').map((name) => readEvent('WS', name))
      .find((value) => value.type === 'decided');
    assert.equal(decided.data.message, 'm1');
    assert.equal(decided.data.message_sha256,
      createHash('sha256').update('ship it').digest('hex'));
    assert.equal('text' in decided.data, false);

    const wt2 = join(root, 'wt-ws2');
    worktree('feat/ws2', wt2);
    init('WS2', [], wt2);
    writeRawEvent('WS2', '20990101T000000000001Z-00000001.json', {
      id: '00000001', at: '2099-01-01T00:00:00+00:00', machine: 'm', session: null,
      type: 'workstream_created',
      data: { goal: 'g', done_when: 'd', integration_ref: 'main',
        policy: { max_parallel: 2, push: 'manual', store_messages: true } },
    });
    writeInbox('WS2', [
      { id: 'm2', at: '2026-01-01T00:00:00+00:00', session: 's', text: 'keep me' },
    ]);
    ok(['add', 'decision', '--id', 'D1', '--title', 'keep?', '--option', 'yes',
      '--option', 'no', '--recommendation', 'yes', '--workstream', 'WS2']);
    ok(['decide', 'D1', '--answer', 'yes', '--message', 'm2', '--workstream', 'WS2']);
    const stored = eventNames('WS2').map((name) => readEvent('WS2', name))
      .find((value) => value.type === 'decided');
    assert.equal(stored.data.text, 'keep me');
  });

  it('refuses to close or answer an item that was dropped', () => {
    init('WS');
    ok(['add', 'decision', '--id', 'D1', '--title', 'never', '--option', 'a',
      '--option', 'b', '--recommendation', 'a']);
    ok(['add', 'inbox', '--id', 'IN1', '--title', 'tip', '--text', 'x']);
    ok(['add', 'wait', '--id', 'W1', '--title', 'wait', '--until-date', '2999-01-01']);
    addCard('C1', 'feat/c1', join(root, 'wt-c1'));
    for (const id of ['D1', 'IN1', 'W1', 'C1']) {
      ok(['drop', id, '--reason', 'not needed']);
    }
    assert.deepEqual(states('WS'),
      { D1: 'dropped', IN1: 'dropped', W1: 'dropped', C1: 'dropped' });
    const cases = [
      ['decide', 'D1', '--answer', 'a', '--message', 'm1'],
      ['triage', 'IN1', '--no-demand'],
      ['done', 'W1', '--note', 'late'],
      ['card', 'C1', '--card', attachedCard('late.md')],
    ];
    for (const args of cases) {
      const res = ws(args);
      assert.equal(res.status, 2, `${args.join(' ')}\n${res.stderr}`);
      assert.match(res.stderr, /already closed/);
    }
  });

  it('triage records the covered-by and other-workstream destinations', () => {
    init('WS');
    ok(['add', 'inbox', '--id', 'IN1', '--title', 'one', '--text', 'one']);
    ok(['add', 'inbox', '--id', 'IN2', '--title', 'two', '--text', 'two']);
    ok(['add', 'operator_task', '--id', 'O1', '--title', 'covers it']);
    ok(['triage', 'IN1', '--covered-by', 'O1']);
    ok(['triage', 'IN2', '--other-workstream', 'ELSEWHERE']);
    const events = eventNames('WS').map((name) => readEvent('WS', name))
      .filter((value) => value.type === 'triaged');
    assert.deepEqual(events[0].data, { ids: ['IN1'], to: { item: 'O1' } });
    assert.deepEqual(events[1].data, { ids: ['IN2'], to: { workstream: 'ELSEWHERE' } });
    const again = ws(['triage', 'IN1', '--no-demand']);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /already (triaged|closed)/);
  });
});

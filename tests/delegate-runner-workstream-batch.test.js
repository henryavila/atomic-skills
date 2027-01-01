import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  chmodSync,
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
import { execFileSync, spawn } from 'node:child_process';
import { PYTHON3, git, initGitRepo, runDelegate, runDelegateAsync } from './helpers/delegate-runner-kit.js';

const GH_SCRIPT = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n');
if (args.slice(0, 2).join(' ') === 'pr list') {
  const pause = process.env.FAKE_GH_PAUSE;
  if (pause) {
    fs.writeFileSync(pause + '.ready', '');
    const tick = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(pause + '.release')) Atomics.wait(tick, 0, 0, 10);
  }
  process.stdout.write((process.env.FAKE_GH_LIST_JSON || '[]') + '\\n');
  process.exit(0);
}
process.exit(1);
`;

const CLOSE_LINE = /^LEVA (\S+) FECHADA\. Agora: \/clear$/m;

function pullRequest(state, checks = []) {
  return { number: 9, state, url: 'https://example.test/pr/9', mergeable: 'MERGEABLE',
    statusCheckRollup: checks };
}

describe('delegate.py workstream batch (leva)', () => {
  let root;
  let atomicHome;
  let repoDir;
  let ghLog;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-batch-')));
    atomicHome = join(root, 'atomic-home');
    const emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    for (const dir of [atomicHome, emptyHome, repoDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    const ghPath = join(root, 'fake-gh');
    ghLog = join(root, 'gh.log');
    writeFileSync(ghPath, GH_SCRIPT);
    chmodSync(ghPath, 0o755);
    baseEnv = {
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      DELEGATE_GH: ghPath,
      FAKE_GH_LOG: ghLog,
      FAKE_GH_LIST_JSON: undefined,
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

  function events(id) {
    const folder = join(repoDir, '.atomic-skills', 'workstreams', id, 'events');
    return readdirSync(folder).sort()
      .map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
  }

  function localDir(id) {
    return join(atomicHome, 'delegate', 'workstreams', 'repo', id);
  }

  function writeRuns(id, lines) {
    mkdirSync(localDir(id), { recursive: true });
    writeFileSync(join(localDir(id), 'runs.jsonl'),
      `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  }

  function ended(item) {
    return { event: 'run_ended', item, token: 't', outcome: 'reviewed',
      at: '2026-01-01T00:00:01+00:00' };
  }

  function usageLog() {
    const path = join(atomicHome, 'delegate', 'runs.jsonl');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line)).filter((rec) => rec.kind === 'usage');
  }

  // Runs `args` until it asks for the workstream lock, runs `between` while it
  // waits there, then lets it take the lock and returns its result.
  async function pausedAtLock(args, between) {
    const siteDir = join(root, 'gate-site');
    const mark = join(root, 'gate-mark');
    const fifo = join(root, 'gate-fifo');
    mkdirSync(siteDir);
    execFileSync('mkfifo', [fifo]);
    writeFileSync(join(siteDir, 'sitecustomize.py'), [
      'import fcntl, os',
      '_real = fcntl.flock',
      '_env = os.environ',
      '_paused = []',
      'def _flock(fd, op):',
      '    number = fd if isinstance(fd, int) else fd.fileno()',
      '    lock = _env.get("WS_GATE_LOCK")',
      '    if (op & fcntl.LOCK_EX and not _paused and lock and os.path.exists(lock)',
      '            and os.fstat(number).st_ino == os.stat(lock).st_ino):',
      '        _paused.append(True)',
      '        open(_env["WS_GATE_MARK"], "w").close()',
      '        with open(_env["WS_GATE_FIFO"]) as gate:',
      '            gate.read()',
      '    return _real(fd, op)',
      'fcntl.flock = _flock',
      '',
    ].join('\n'));
    const env = {
      ...baseEnv,
      PYTHONPATH: [siteDir, process.env.PYTHONPATH].filter(Boolean).join(':'),
      WS_GATE_LOCK: join(repoDir, '.git', 'atomic-skills-ws-WS.lock'),
      WS_GATE_MARK: mark,
      WS_GATE_FIFO: fifo,
    };
    const run = runDelegateAsync(['workstream', ...args], env, repoDir);
    const deadline = Date.now() + 20000;
    while (!existsSync(mark)) {
      assert.ok(Date.now() < deadline, `${args.join(' ')} never asked for the lock`);
      await new Promise((next) => setImmediate(next));
    }
    try {
      between();
    } finally {
      writeFileSync(fifo, 'go');
    }
    return run.done;
  }

  function init(id, home = repoDir) {
    return ok(['init', id, '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
      '--home', home, '--integration-ref', 'main']);
  }

  function addCard(id) {
    return ok(['add', 'card', '--id', id, '--title', `card ${id}`,
      '--role', 'implement', '--route', 'flash', '--review-route', 'codex-review',
      '--gate', 'true', '--branch', `feat/${id}`, '--worktree', join(root, `wt-${id}`)]);
  }

  function open(batch, extra = []) {
    return ok(['batch', 'open', batch, '--state', '/state/ESTADO.md',
      '--weekly-pct', '40', ...extra]);
  }

  function statusJson() {
    return JSON.parse(ok(['status', '--json']).stdout);
  }

  it('opens a batch, links the items added while it is open and closes it with the fixed line', () => {
    init('WS');
    addCard('BEFORE');
    const opened = open('5', ['--context-pct', '12', '--budget-weekly-pct', '10']);
    assert.match(opened.stdout, /batch 5 opened in workstream WS/);
    addCard('C1');

    const created = events('WS').filter((event) => event.type === 'item_created');
    const byId = Object.fromEntries(created.map((event) => [event.data.item.id, event.data.item]));
    assert.equal(byId.C1.batch, '5');
    assert.equal('batch' in byId.BEFORE, false);
    const openEvent = events('WS').find((event) => event.type === 'batch_opened');
    assert.deepEqual(openEvent.data.start, { weekly_pct: 40, context_pct: 12 });
    assert.equal(openEvent.data.state_file, '/state/ESTADO.md');

    const status = statusJson();
    assert.equal(status.batch.id, '5');
    assert.equal(status.batch.open, true);
    assert.deepEqual(status.batch.items, ['C1']);
    assert.equal(status.batch.can_close, false);
    assert.deepEqual(status.batch.pending, ['C1']);

    writeRuns('WS', [ended('C1')]);
    const closed = ok(['batch', 'close', '--weekly-pct', '47']);
    assert.match(closed.stdout, CLOSE_LINE);
    assert.equal(closed.stdout.match(CLOSE_LINE)[1], '5');
    assert.match(closed.stdout, /carried to the next batch: BEFORE/);

    const closeEvent = events('WS').find((event) => event.type === 'batch_closed');
    assert.deepEqual(closeEvent.data.carried, ['BEFORE']);
    assert.equal(closeEvent.data.forced, false);
    assert.deepEqual(usageLog().map((rec) => [rec.batch, rec.point, rec.weekly_pct]),
      [['5', 'start', 40], ['5', 'end', 47]]);

    const after = statusJson();
    assert.equal(after.batch.open, false);
    assert.deepEqual(after.batch.carried, ['BEFORE']);
  });

  it('refuses to close while an item of the batch has no verdict, and --force carries it', () => {
    init('WS');
    open('1');
    addCard('C1');
    const refused = ws(['batch', 'close', '--weekly-pct', '41']);
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /batch 1 cannot close: without verdict: C1/);
    assert.equal(events('WS').some((event) => event.type === 'batch_closed'), false);

    const close = ['batch', 'close', '--weekly-pct', '41', '--force'];
    const kept = capture('a demand for later');
    const yes = capture('close it anyway');
    for (const extra of [[], ['--message', yes], ['--reason', 'the card moved'],
      ['--message', yes, '--reason', '  '], ['--message', 'm-00000000', '--reason', 'the card moved']]) {
      assert.equal(ws([...close, ...extra]).status, 2, extra.join(' '));
    }
    assert.equal(ws(['batch', 'close', '--weekly-pct', '41', '--message', yes]).status, 2);
    assert.equal(events('WS').some((event) => event.type === 'batch_closed'), false);
    const forced = ok([...close, '--message', yes, '--reason', 'the card moved']);
    assert.match(forced.stdout, CLOSE_LINE);
    const closeEvent = events('WS').find((event) => event.type === 'batch_closed');
    assert.deepEqual(closeEvent.data.carried, ['C1']);
    assert.equal(closeEvent.data.forced, true);
    assert.equal(closeEvent.data.reason, 'the card moved');
    assert.equal(closeEvent.data.message.id, yes);
    assert.match(closeEvent.data.message.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(closeEvent.data.carried_messages, [kept]);

    const next = open('2', ['--item', 'C1']);
    assert.match(next.stdout, /adopted: C1/);
    const second = events('WS').filter((event) => event.type === 'batch_opened')[1];
    assert.deepEqual(second.data.items, ['C1']);
    assert.deepEqual(statusJson().batch.items, ['C1']);
    const again = ws([...close, '--message', yes, '--reason', 'again']);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /was already used/);
  });

  it('never refuses to close for items outside the batch or an inbox with untriaged messages', () => {
    init('WS');
    addCard('OUTSIDE');
    const prompt = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1',
      cwd: repoDir, prompt: 'a demand for later' });
    const captured = runDelegate(['workstream', 'hook'], baseEnv, repoDir, prompt);
    const messageId = captured.stdout.match(/captured as (m-[0-9a-f]{8})/)[1];
    open('1');
    const closed = ok(['batch', 'close', '--weekly-pct', '40']);
    assert.match(closed.stdout, CLOSE_LINE);
    const closeEvent = events('WS').find((event) => event.type === 'batch_closed');
    assert.deepEqual(closeEvent.data.carried, ['OUTSIDE']);
    assert.deepEqual(closeEvent.data.carried_messages, [messageId]);
    open('2');
    assert.deepEqual(statusJson().batch.items, ['OUTSIDE']);
  });

  it('shows an exceeded budget in status and next without blocking anything', () => {
    init('WS');
    open('1', ['--budget-weekly-pct', '5', '--budget-tokens', '1000', '--tokens', '200']);
    ok(['batch', 'usage', '--weekly-pct', '48', '--tokens', '900']);
    const status = statusJson();
    assert.deepEqual(status.batch.spent, { tokens: 700, weekly_pct: 8 });
    assert.deepEqual(status.batch.over_budget, ['weekly_pct']);
    const text = ok(['status']).stdout;
    assert.match(text, /batch 1 over budget: weekly_pct spent 8(\.0)? of 5/);
    const next = ok(['next']).stdout;
    assert.match(next, /batch 1 over budget/);
    assert.deepEqual(JSON.parse(ok(['next', '--json']).stdout).batch.over_budget, ['weekly_pct']);
    assert.match(ok(['batch', 'close', '--weekly-pct', '49']).stdout, CLOSE_LINE);
  });

  it('refuses a second open batch, a reused id, usage or close without one, and bad numbers', () => {
    init('WS');
    assert.equal(ws(['batch', 'close', '--weekly-pct', '1']).status, 2);
    assert.equal(ws(['batch', 'usage', '--weekly-pct', '1']).status, 2);
    assert.equal(ws(['batch', 'open', '1', '--state', 's', '--weekly-pct', '140']).status, 2);
    assert.equal(ws(['batch', 'open', '1', '--state', 's', '--weekly-pct', '1',
      '--budget-tokens', '0']).status, 2);
    assert.equal(ws(['batch', 'open', '1', '--state', 's', '--weekly-pct', '1',
      '--item', 'NOPE']).status, 2);
    assert.equal(ws(['batch', 'open', 'bad id', '--state', 's', '--weekly-pct', '1']).status, 2);
    open('1');
    const again = ws(['batch', 'open', '2', '--state', 's', '--weekly-pct', '1']);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /batch "1" is still open/);
    assert.equal(ws(['batch', 'close', '9', '--weekly-pct', '1']).status, 2);
    ok(['batch', 'close', '--weekly-pct', '41']);
    assert.match(ws(['batch', 'open', '1', '--state', 's', '--weekly-pct', '1']).stderr,
      /already used/);
  });

  it('leaves status and next of a workstream without batches as they were', () => {
    init('WS');
    addCard('C1');
    assert.equal('batch' in statusJson(), false);
    assert.equal('batch' in JSON.parse(ok(['next', '--json']).stdout), false);
    assert.doesNotMatch(ok(['status']).stdout, /batch/);
  });

  it('asks gh for the package PR and refuses to close until it is open or merged', () => {
    init('WS');
    open('1', ['--package-branch', 'semana/pacote-1']);
    const refused = ws(['batch', 'close', '--weekly-pct', '41']);
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /package PR of semana\/pacote-1: no_pr/);
    const asked = readFileSync(ghLog, 'utf8');
    assert.match(asked, /semana\/pacote-1/);

    const merged = JSON.stringify([pullRequest('MERGED')]);
    const status = statusJson();
    assert.equal(status.batch.package_pr.ci, 'no_pr');
    const closed = ok(['batch', 'close', '--weekly-pct', '41'], { FAKE_GH_LIST_JSON: merged });
    assert.match(closed.stdout, CLOSE_LINE);
  });

  it('counts an open package PR with failing checks as open', () => {
    init('WS');
    open('1', ['--package-branch', 'pkg']);
    const failing = JSON.stringify([pullRequest('OPEN',
      [{ status: 'COMPLETED', conclusion: 'FAILURE' }])]);
    const status = JSON.parse(ok(['status', '--json'], { FAKE_GH_LIST_JSON: failing }).stdout);
    assert.equal(status.batch.package_pr.ci, 'ci_failed');
    assert.equal(status.batch.can_close, true);
  });

  function stop(extra = {}, env = {}) {
    const res = runDelegate(['workstream', 'hook'], { ...baseEnv, ...env }, repoDir,
      JSON.stringify({ hook_event_name: 'Stop', session_id: 'sess-1', cwd: repoDir,
        background_tasks: [], session_crons: [], ...extra }));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    return res.stdout.trim() ? JSON.parse(res.stdout) : null;
  }

  function capture(text) {
    const res = runDelegate(['workstream', 'hook'], baseEnv, repoDir, JSON.stringify({
      hook_event_name: 'UserPromptSubmit', session_id: 'sess-1', cwd: repoDir, prompt: text }));
    return res.stdout.match(/captured as (m-[0-9a-f]{8})/)[1];
  }

  it('Stop shows the open batch as a non-blocking notice once per session, then the fixed line', () => {
    init('WS');
    open('3');
    addCard('C1');
    const first = stop();
    assert.equal('decision' in first, false);
    assert.match(first.systemMessage, /^leva 3: 0\/1 items with verdict; cannot close yet: without verdict: C1$/m);
    assert.match(first.systemMessage, /living state: \/state\/ESTADO\.md/);
    assert.equal(stop(), null);
    assert.match(stop({ session_id: 'sess-2' }).systemMessage, /^leva 3: /);

    writeRuns('WS', [ended('C1')]);
    assert.deepEqual(stop(), { systemMessage: 'LEVA 3 FECHADA. Agora: /clear' });
    assert.equal(stop(), null);
  });

  it('Stop says nothing about the batch while a background task, a cron or a card run is alive', () => {
    init('WS');
    open('1');
    addCard('C1');
    writeRuns('WS', [ended('C1')]);
    assert.equal(stop({ background_tasks: [{ id: 'b1', type: 'shell', status: 'running' }] }), null);
    assert.equal(stop({ session_crons: [{ id: 'c1', cron: '*/5 * * * *' }] }), null);

    addCard('C2');
    writeRuns('WS', [ended('C1'), { event: 'run_started', item: 'C2', machine: 'another-machine',
      at: '2026-01-01T00:00:02+00:00' }]);
    assert.equal(stop(), null);

    writeRuns('WS', [ended('C1'), ended('C2')]);
    assert.deepEqual(stop(), { systemMessage: 'LEVA 1 FECHADA. Agora: /clear' });
  });

  it('the inbox block comes first and the batch notice follows once the chain is active', () => {
    init('WS');
    open('1');
    capture('a demand to triage');
    const blocked = stop();
    assert.equal(blocked.decision, 'block');
    assert.equal('systemMessage' in blocked, false);
    const notice = stop({ stop_hook_active: true });
    assert.equal('decision' in notice, false);
    assert.deepEqual(notice, { systemMessage: 'LEVA 1 FECHADA. Agora: /clear' });
  });

  it('Stop reads the package PR only from the fact a command cached, never from gh', () => {
    init('WS');
    open('1', ['--package-branch', 'pkg']);
    assert.match(stop().systemMessage, /package PR of pkg: not read yet/);
    ok(['status'], { FAKE_GH_LIST_JSON: JSON.stringify([pullRequest('OPEN')]) });
    const calls = readFileSync(ghLog, 'utf8');
    assert.deepEqual(stop({ session_id: 'sess-2' }), { systemMessage: 'LEVA 1 FECHADA. Agora: /clear' });
    assert.equal(readFileSync(ghLog, 'utf8'), calls);
  });

  it('Stop without an open batch keeps its old silence', () => {
    init('WS');
    assert.equal(stop(), null);
    open('1');
    ok(['batch', 'close', '--weekly-pct', '41']);
    assert.equal(stop(), null);
    assert.equal(stop({ stop_hook_active: true }), null);
  });

  function sessionStart(session, source) {
    const res = runDelegate(['workstream', 'hook'], baseEnv, repoDir, JSON.stringify({
      hook_event_name: 'SessionStart', session_id: session, cwd: repoDir, source }));
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  }

  it('SessionStart names the living state of the open or last batch and the skill to call, for any source', () => {
    init('WS');
    assert.doesNotMatch(sessionStart('s0', 'startup'), /leva/);
    open('4');
    for (const source of ['startup', 'resume', 'clear']) {
      assert.match(sessionStart(`new-${source}`, source),
        /^leva 4 open; living state: \/state\/ESTADO\.md; resume with \/atomic-skills:batch$/m);
    }
    ok(['batch', 'close', '--weekly-pct', '41']);
    assert.match(sessionStart('after-close', 'clear'),
      /^leva 4 closed; living state: \/state\/ESTADO\.md; next leva: \/atomic-skills:workstream start$/m);
  });

  it('SessionStart of an unbound session with several workstreams still names each batch', () => {
    const wt1 = join(root, 'wt1');
    const wt2 = join(root, 'wt2');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/ws1', wt1);
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/ws2', wt2);
    init('WS1', wt1);
    init('WS2', wt2);
    ok(['batch', 'open', '7', '--state', '/state/WS1.md', '--weekly-pct', '1',
      '--workstream', 'WS1']);
    const out = sessionStart('fresh-after-clear', 'clear');
    assert.match(out, /^open workstreams: WS1, WS2$/m);
    assert.match(out, /^WS1: leva 7 open; living state: \/state\/WS1\.md; resume with \/atomic-skills:batch$/m);
    assert.doesNotMatch(out, /^WS2: /m);
  });

  it('close reads the events again after gh, so an item added meanwhile blocks it', async () => {
    init('WS');
    open('1', ['--package-branch', 'pkg']);
    const pause = join(root, 'gh-pause');
    const close = runDelegateAsync(['workstream', 'batch', 'close', '--weekly-pct', '41'],
      { ...baseEnv, FAKE_GH_PAUSE: pause,
        FAKE_GH_LIST_JSON: JSON.stringify([pullRequest('MERGED')]) }, repoDir);
    try {
      const deadline = Date.now() + 20000;
      while (!existsSync(`${pause}.ready`)) {
        assert.ok(Date.now() < deadline, 'gh was never asked');
        await new Promise((next) => setImmediate(next));
      }
      addCard('C1');
    } finally {
      writeFileSync(`${pause}.release`, '');
    }
    const res = await close.done;
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /batch 1 cannot close: without verdict: C1/);
    assert.equal(events('WS').some((event) => event.type === 'batch_closed'), false);
  });

  it('an unreadable event file keeps the batch open, even forced, and Stop never says FECHADA', () => {
    init('WS');
    open('1');
    addCard('C1');
    writeRuns('WS', [ended('C1')]);
    const folder = join(repoDir, '.atomic-skills', 'workstreams', 'WS', 'events');
    const created = readdirSync(folder).sort()
      .find((name) => readFileSync(join(folder, name), 'utf8').includes('item_created'));
    writeFileSync(join(folder, created), '{');
    const notice = stop();
    assert.doesNotMatch(notice.systemMessage, /FECHADA/);
    assert.match(notice.systemMessage, /unreadable events: /);
    for (const extra of [[], ['--force', '--message', 'm-1', '--reason', 'x']]) {
      const refused = ws(['batch', 'close', '--weekly-pct', '41', ...extra]);
      assert.equal(refused.status, 1);
      assert.match(refused.stdout, /batch 1 cannot close: unreadable events: /);
    }
    assert.equal(statusJson().batch.can_close, false);
  });

  it('a dropped card whose run is still alive keeps the batch from closing', () => {
    init('WS');
    open('1');
    addCard('C1');
    writeRuns('WS', [{ event: 'run_started', item: 'C1', machine: 'another-machine',
      at: '2026-01-01T00:00:02+00:00' }]);
    ok(['drop', 'C1', '--reason', 'cancel this card']);
    assert.deepEqual(statusJson().batch.running, ['C1']);
    assert.equal(stop(), null);
    const refused = ws(['batch', 'close', '--weekly-pct', '41']);
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /running: C1/);
  });

  it('carries an outside card whose run failed', () => {
    init('WS');
    addCard('OUTSIDE');
    writeRuns('WS', [{ ...ended('OUTSIDE'), outcome: 'executor_failed' }]);
    open('1');
    ok(['batch', 'close', '--weekly-pct', '41']);
    const closeEvent = events('WS').find((event) => event.type === 'batch_closed');
    assert.deepEqual(closeEvent.data.carried, ['OUTSIDE']);
    open('2');
    assert.deepEqual(statusJson().batch.items, ['OUTSIDE']);
  });

  it('keeps each budget dimension from its latest reading', () => {
    init('WS');
    open('1', ['--budget-tokens', '1000', '--tokens', '0']);
    ok(['batch', 'usage', '--tokens', '1200']);
    ok(['batch', 'usage', '--weekly-pct', '41']);
    const status = statusJson();
    assert.deepEqual(status.batch.spent, { tokens: 1200, weekly_pct: 1 });
    assert.deepEqual(status.batch.over_budget, ['tokens']);
  });

  it('next with an open batch acts only inside it and lists the rest as outside', () => {
    init('WS');
    addCard('OUTSIDE');
    open('1');
    addCard('INSIDE');
    const next = JSON.parse(ok(['next', '--json']).stdout);
    assert.equal(next.action.item, 'INSIDE');
    assert.equal(next.parallel.some((entry) => entry.item === 'OUTSIDE'), false);
    assert.ok(next.outside.some((entry) => entry.item === 'OUTSIDE'));
    assert.match(ok(['next']).stdout, /outside the batch \(information, not an action\):\n {2}\S+ OUTSIDE: /);
  });

  it('next with an open batch whose items all closed points at batch close', () => {
    init('WS');
    addCard('OUTSIDE');
    open('1');
    addCard('C1');
    ok(['drop', 'C1', '--reason', 'not needed']);
    const next = JSON.parse(ok(['next', '--json']).stdout);
    assert.equal(next.action, null);
    assert.match(next.idle, /run workstream batch close/);
  });

  it('close of a batch without a package branch says the PR was not checked', () => {
    init('WS');
    open('1');
    const closed = ok(['batch', 'close', '--weekly-pct', '41']);
    assert.match(closed.stdout,
      /package PR not checked: batch 1 was opened without --package-branch/);
    assert.match(closed.stdout, CLOSE_LINE);
  });
  it('next inside a batch acts first on the triage that blocks the close or the Stop', () => {
    init('WS');
    open('1');
    ok(['add', 'inbox', '--id', 'IN', '--title', 'tip', '--text', 'a tip']);
    let next = JSON.parse(ok(['next', '--json']).stdout);
    assert.equal(next.action.kind, 'triage');
    assert.equal(next.action.item, 'IN');
    assert.equal(ws(['batch', 'close', '--weekly-pct', '41']).status, 1);
    ok(['triage', 'IN', '--no-demand']);
    const message = capture('one more thing');
    next = JSON.parse(ok(['next', '--json']).stdout);
    assert.equal(next.action.kind, 'triage');
    assert.equal(next.action.item, message);
    assert.equal(next.idle, null);
    assert.equal(stop().decision, 'block');
    const pendingDir = join(atomicHome, 'delegate', 'pending', 'repo');
    mkdirSync(pendingDir, { recursive: true });
    writeFileSync(join(pendingDir, 'T1.json'), JSON.stringify({ id: 'T1', project: 'repo', cwd: repoDir }));
    next = JSON.parse(ok(['next', '--json']).stdout);
    assert.equal(next.action.kind, 'triage_loose');
    assert.equal(next.action.item, 'pending:T1');
  });

  it('next inside a batch lists the triage and operator entries outside it as outside', () => {
    init('WS');
    ok(['add', 'inbox', '--id', 'OUTIN', '--title', 'old tip', '--text', 'a tip']);
    ok(['add', 'decision', '--id', 'OUT', '--title', 'ship?', '--option', 'yes', '--option', 'no',
      '--recommendation', 'yes']);
    open('1');
    addCard('C1');
    ok(['drop', 'C1', '--reason', 'not needed']);
    const next = JSON.parse(ok(['next', '--json']).stdout);
    assert.equal(next.action, null);
    assert.deepEqual(next.operator, []);
    assert.match(next.idle, /run workstream batch close/);
    assert.ok(next.outside.some((entry) => entry.kind === 'triage' && entry.item === 'OUTIN'));
    assert.ok(next.outside.some((entry) => entry.kind === 'decision' && entry.item === 'OUT'));
    assert.match(ok(['batch', 'close', '--weekly-pct', '41']).stdout, CLOSE_LINE);
  });

  it('next never points at batch close while the close would refuse', () => {
    init('WS');
    open('1', ['--package-branch', 'pkg/leva-1']);
    addCard('C1');
    ok(['drop', 'C1', '--reason', 'not needed']);
    const next = JSON.parse(ok(['next', '--json']).stdout);
    assert.equal(next.action, null);
    assert.doesNotMatch(next.idle, /run workstream batch close/);
    assert.match(next.idle, /batch close would refuse: package PR of pkg\/leva-1/);
    assert.equal(ws(['batch', 'close', '--weekly-pct', '41']).status, 1);
  });

  it('two concurrent batch opens leave one batch: the check runs under the lock', async () => {
    init('WS');
    const lockFile = join(repoDir, '.git', 'atomic-skills-ws-WS.lock');
    const siteDir = join(root, 'site');
    const marks = join(root, 'marks');
    mkdirSync(siteDir);
    mkdirSync(marks);
    writeFileSync(join(siteDir, 'sitecustomize.py'), [
      'import fcntl, os',
      '_real = fcntl.flock',
      'def _flock(fd, op):',
      '    try:',
      '        return _real(fd, op | fcntl.LOCK_NB)',
      '    except BlockingIOError:',
      `        open(os.path.join(${JSON.stringify(marks)}, str(os.getpid())), "w").close()`,
      '        return _real(fd, op)',
      'fcntl.flock = _flock',
      '',
    ].join('\n'));
    const holder = spawn(PYTHON3, ['-c', [
      'import fcntl, sys',
      `handle = open(${JSON.stringify(lockFile)}, "a")`,
      'fcntl.flock(handle.fileno(), fcntl.LOCK_EX)',
      'print("held", flush=True)',
      'sys.stdin.read()',
    ].join('\n')], { stdio: ['pipe', 'pipe', 'inherit'] });
    await new Promise((held) => holder.stdout.once('data', held));
    const env = { ...baseEnv, PYTHONPATH: [siteDir, process.env.PYTHONPATH].filter(Boolean).join(':') };
    const args = ['workstream', 'batch', 'open', '--state', '/state/ESTADO.md', '--weekly-pct', '40'];
    let first;
    let second;
    try {
      first = runDelegateAsync([...args.slice(0, 3), '1', ...args.slice(3)], env, repoDir);
      second = runDelegateAsync([...args.slice(0, 3), '2', ...args.slice(3)], env, repoDir);
      const deadline = Date.now() + 20000;
      while (readdirSync(marks).length < 2) {
        assert.ok(Date.now() < deadline, 'the opens never waited for the lock');
        await new Promise((next) => setImmediate(next));
      }
    } finally {
      holder.stdin.end();
    }
    const results = [await first.done, await second.done];
    assert.deepEqual(results.map((res) => res.status).sort(), [0, 2], JSON.stringify(results));
    assert.equal(events('WS').filter((event) => event.type === 'batch_opened').length, 1);
  });
  it('a batch open that waits for the lock while the workstream closes refuses it', async () => {
    init('WS');
    const opened = await pausedAtLock(
      ['batch', 'open', '1', '--state', '/state/ESTADO.md', '--weekly-pct', '40'],
      () => ok(['close']));
    assert.equal(opened.status, 2, JSON.stringify(opened));
    assert.match(opened.stderr, /workstream "WS" is closed/);
    assert.equal(events('WS').filter((event) => event.type === 'batch_opened').length, 0);
  });

  it('a batch close that waits for the lock while the workstream closes refuses it', async () => {
    init('WS');
    open('1');
    const closed = await pausedAtLock(['batch', 'close', '--weekly-pct', '41'], () => ok(['close']));
    assert.equal(closed.status, 2, JSON.stringify(closed));
    assert.match(closed.stderr, /workstream "WS" is closed/);
    assert.equal(events('WS').filter((event) => event.type === 'batch_closed').length, 0);
  });

  it('a batch usage that waits for the lock while the batch closes refuses it', async () => {
    init('WS');
    open('1');
    const used = await pausedAtLock(['batch', 'usage', '--weekly-pct', '41'],
      () => ok(['batch', 'close', '--weekly-pct', '41']));
    assert.equal(used.status, 2, JSON.stringify(used));
    assert.match(used.stderr, /no open batch/);
    assert.equal(events('WS').filter((event) => event.type === 'batch_usage').length, 0);
  });

  it('workstream close checks under the lock: an item added while it waits keeps it open', async () => {
    init('WS');
    const closed = await pausedAtLock(['close'],
      () => ok(['add', 'inbox', '--id', 'LATE', '--title', 'late', '--text', 'a late tip']));
    assert.equal(closed.status, 1, JSON.stringify(closed));
    assert.match(closed.stdout, /open items: LATE/);
    assert.equal(events('WS').filter((event) => event.type === 'workstream_closed').length, 0);
  });

  function sayId(text) {
    return JSON.parse(ok(['say', '--text', text, '--json']).stdout).id;
  }

  function addDecision(id) {
    return ok(['add', 'decision', '--id', id, '--title', id, '--option', 'a',
      '--option', 'b', '--recommendation', 'a']);
  }

  it('one message answers once: a decide waiting for the lock refuses a consumed id', async () => {
    init('WS');
    for (const id of ['D1', 'D2']) addDecision(id);
    const first = sayId('pick a');
    const decided = await pausedAtLock(['decide', 'D1', '--answer', 'a', '--message', first],
      () => ok(['decide', 'D2', '--answer', 'a', '--message', first]));
    assert.equal(decided.status, 2, JSON.stringify(decided));
    assert.match(decided.stderr, /was already used/);
    assert.equal(events('WS').filter((event) => event.type === 'decided').length, 1);
  });

  it('an approve waiting for the lock refuses a message a decide consumed meanwhile', async () => {
    init('WS');
    addDecision('D1');
    const message = sayId('yes');
    const approved = await pausedAtLock(
      ['approve', '--message', message, '--route', 'flash', '--review-route', 'codex-review'],
      () => ok(['decide', 'D1', '--answer', 'a', '--message', message]));
    assert.equal(approved.status, 2, JSON.stringify(approved));
    assert.match(approved.stderr, /was already used/);
    assert.equal(events('WS').filter((event) => event.type === 'approved').length, 0);
  });

  it('a say waiting for the lock while the workstream closes is refused and not captured', async () => {
    init('WS');
    const said = await pausedAtLock(['say', '--text', 'late words'], () => ok(['close']));
    assert.equal(said.status, 2, JSON.stringify(said));
    assert.match(said.stderr, /workstream "WS" is closed/);
    assert.deepEqual(JSON.parse(ok(['inbox', '--all', '--json']).stdout).messages, []);
  });
});

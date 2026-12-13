import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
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
  PYTHON3,
  REPO_ROOT,
  git,
  initGitRepo,
  makeFakeBin,
  readLogRecords,
  runDelegate,
  setCreatedAt,
} from './helpers/delegate-runner-kit.js';

const DELEGATE_ASSETS = join(REPO_ROOT, 'skills/shared/delegate-assets');
const REVIEWED = 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n';

describe('delegate.py pipeline from a workstream card', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let fakeBin;
  let cardPath;
  let reviewCardPath;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-pipe-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const fakes = makeFakeBin(root);
    fakeBin = fakes.binDir;
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# card C1\nDo the work.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath,
      '# Review\nReview the diff `git diff {{DIFF_RANGE}}`\nTOTAL major=0 medium=0 minor=0\n');

    baseEnv = {
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      DELEGATE_GH: join(root, 'gh-not-installed'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      FAKE_STDOUT: REVIEWED,
      FAKE_LAST_MESSAGE: REVIEWED,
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

  function pipeline(args, env = {}) {
    return runDelegate(['pipeline', ...args], { ...baseEnv, ...env }, repoDir);
  }

  function init(id = 'WS', extra = []) {
    return ok(['init', id, '--goal', 'ship it', '--done-when', 'tests pass',
      '--home', repoDir, '--integration-ref', 'main', ...extra]);
  }

  function addCard(id, branch, worktree, extra = []) {
    return ok(['add', 'card', '--id', id, '--title', `card ${id}`,
      '--role', 'implement', '--route', 'flash', '--review-route', 'codex-review',
      '--gate', 'true', '--branch', branch, '--worktree', worktree,
      '--card', cardPath, '--review-card', reviewCardPath, ...extra]);
  }

  function approve(id = 'WS') {
    const folder = join(atomicHome, 'delegate', 'workstreams', 'repo', id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'inbox.jsonl'),
      `${JSON.stringify({ id: 'm-approve', at: '2026-01-01T00:00:00+00:00', session: 's', text: 'approved' })}\n`);
    return ok(['approve', '--message', 'm-approve', '--route', 'flash',
      '--review-route', 'codex-review', '--workstream', id]);
  }

  function steps(configs) {
    const dir = mkdtempSync(join(root, 'seq-'));
    configs.forEach((cfg, index) => writeFileSync(join(dir, `step_${index}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: dir };
  }

  function statusJson(id = 'WS') {
    return JSON.parse(ok(['status', '--workstream', id, '--json']).stdout);
  }

  function nextJson(id = 'WS') {
    return JSON.parse(ok(['next', '--workstream', id, '--json']).stdout);
  }

  function eventsDir(id = 'WS') {
    return join(repoDir, '.atomic-skills', 'workstreams', id, 'events');
  }

  function runsFile(id = 'WS') {
    return join(atomicHome, 'delegate', 'workstreams', 'repo', id, 'runs.jsonl');
  }

  function writeRuns(id, events) {
    const path = runsFile(id);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  }

  function readRuns(id = 'WS') {
    if (!existsSync(runsFile(id))) return [];
    return readFileSync(runsFile(id), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  }

  function logFile() {
    return join(atomicHome, 'delegate', 'runs.jsonl');
  }

  function appendLog(records) {
    mkdirSync(join(atomicHome, 'delegate'), { recursive: true });
    const body = records.map((record) => JSON.stringify(record)).join('\n');
    writeFileSync(logFile(), `${body}\n`);
  }

  function pythonValue(code, argument) {
    const args = ['-c', code];
    if (argument !== undefined) args.push(String(argument));
    return execFileSync(PYTHON3, args, {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: DELEGATE_ASSETS },
    }).trim();
  }

  function identity(cwd) {
    return pythonValue('import sys; from delegate_lib.core import repo_identity; '
      + 'print(repo_identity(sys.argv[1]))', cwd);
  }

  function localMachine() {
    return pythonValue('from delegate_lib.core import local_machine; print(local_machine())');
  }

  function processIdentity(pid) {
    return pythonValue('import sys; from delegate_lib.slots import process_identity; '
      + 'print(process_identity(int(sys.argv[1])))', pid);
  }

  function outcomeOf(id) {
    const records = readLogRecords(atomicHome).filter(
      (record) => record.kind === 'pipeline' && record.id === id);
    assert.ok(records.length > 0, `pipeline record for ${id}`);
    return records.at(-1).outcome;
  }

  function runOutcomeEvents(id = 'WS') {
    return readdirSync(eventsDir(id)).map((name) => ({
      name,
      event: JSON.parse(readFileSync(join(eventsDir(id), name), 'utf8')),
    })).filter((entry) => entry.event.type === 'run_outcome');
  }

  it('a card refused by the pipeline cap leaves no run behind (L4-REV F06)', () => {
    init();
    addCard('C1', 'feat/c1', join(root, 'wt-c1'));
    approve();
    const pipelines = join(atomicHome, 'delegate', 'pipelines');
    mkdirSync(pipelines, { recursive: true });
    writeFileSync(join(pipelines, 'other__P-OTHER.json'), JSON.stringify({
      id: 'P-OTHER', project: 'other', cwd: join(root, 'elsewhere'), orchestrator: 'ws-test' }));
    const res = pipeline(['--workstream', 'WS', '--item', 'C1', '--confirmed', '--out', join(root, 'out-cap')],
      { ...steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]), DELEGATE_MAX_PIPELINES: '1',
        DELEGATE_ORCHESTRATOR: 'ws-test' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /pipelines of this orchestrator \(ws-test\) are running: P-OTHER/);
    assert.deepEqual(readRuns(), []);
    // The card is not left interrupted by a run that never started.
    assert.doesNotMatch(JSON.stringify(statusJson()), /interrupted/);
  });

  it('runs the card from the item, appends the run events and commits one run_outcome', () => {
    init();
    addCard('C1', 'feat/c1', join(root, 'wt-c1'));
    approve();

    const explicitWorktree = join(root, 'wt-exp');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/exp', explicitWorktree);
    const explicit = pipeline(['--id', 'EXP1', '--task', 'explicit', '--role', 'implement',
      '--cwd', explicitWorktree, '--card', cardPath, '--route', 'flash', '--gate', 'true',
      '--review-card', reviewCardPath, '--review-route', 'codex-review',
      '--out', join(root, 'out-exp'), '--confirmed'],
    steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(outcomeOf('EXP1'), 'reviewed');
    assert.equal(existsSync(runsFile()), false, 'the explicit form writes no run events');
    assert.deepEqual(runOutcomeEvents(), []);

    const res = pipeline(['--workstream', 'WS', '--item', 'C1', '--confirmed',
      '--out', join(root, 'out-ws')],
    steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(outcomeOf('C1'), 'reviewed');
    assert.match(readFileSync(join(root, 'out-ws', 'C1.summary.md'), 'utf8'),
      /# Pipeline C1: card C1 — reviewed/);

    const worktree = join(root, 'wt-c1');
    assert.ok(existsSync(join(worktree, 'feature.txt')));
    assert.equal(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/c1');

    const runs = readRuns();
    assert.equal(runs[0].event, 'run_started');
    assert.equal(runs[0].item, 'C1');
    assert.match(runs[0].token, /^[0-9a-f]{16}$/);
    assert.equal(typeof runs[0].pid, 'number');
    assert.ok(runs[0].process_start);
    assert.equal(runs[0].machine, localMachine());
    assert.deepEqual(runs.filter((run) => run.event === 'step_done').map((run) => run.step),
      ['executor', 'commit', 'gate', 'review']);
    const ended = runs.at(-1);
    assert.equal(ended.event, 'run_ended');
    assert.equal(ended.outcome, 'reviewed');
    assert.equal(ended.token, runs[0].token);

    const outcomes = runOutcomeEvents();
    assert.equal(outcomes.length, 1);
    assert.deepEqual(outcomes[0].event.data, {
      item: 'C1',
      outcome: 'reviewed',
      head: git(worktree, 'rev-parse', 'HEAD'),
      findings: { major: 0, medium: 0, minor: 0 },
    });
    const touched = git(repoDir, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
    assert.ok(touched.includes(
      `.atomic-skills/workstreams/WS/events/${outcomes[0].name}`),
    'the run_outcome is committed in the home worktree');
    assert.deepEqual(statusJson().loose_ends, [],
      'the pipeline record closes the runs it launched');
  });

  it('creates a worktree on an existing branch and resolves a relative worktree', () => {
    init();
    const seeded = join(root, 'wt-seed');
    git(repoDir, 'branch', 'feat/existing');
    git(repoDir, 'worktree', 'add', '-q', seeded, 'feat/existing');
    writeFileSync(join(seeded, 'seed.txt'), 'seed\n');
    git(seeded, 'add', 'seed.txt');
    git(seeded, 'commit', '-q', '-m', 'seed the branch');
    git(repoDir, 'worktree', 'remove', seeded);

    addCard('C2', 'feat/existing', join(root, 'wt-c2'));
    addCard('C3', 'feat/rel', '../rel-wt');
    approve();

    const first = pipeline(['--workstream', 'WS', '--item', 'C2', '--confirmed'],
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));
    assert.equal(first.status, 0, first.stderr);
    assert.equal(git(join(root, 'wt-c2'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/existing');
    assert.ok(existsSync(join(root, 'wt-c2', 'seed.txt')));

    const second = pipeline(['--workstream', 'WS', '--item', 'C3', '--confirmed'],
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));
    assert.equal(second.status, 0, second.stderr);
    const relative = join(root, 'rel-wt');
    assert.ok(existsSync(relative));
    assert.equal(git(relative, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/rel');
  });

  it('turns a git worktree failure and a missing review card into exit 2', () => {
    init();
    writeFileSync(join(root, 'blocker'), 'not a directory\n');
    addCard('C4', 'feat/fail', join(root, 'blocker', 'wt-c4'));
    approve();
    const failed = pipeline(['--workstream', 'WS', '--item', 'C4', '--confirmed']);
    assert.equal(failed.status, 2, failed.stderr);
    assert.equal(failed.stderr.trim().split('\n').length, 1);
    assert.equal(existsSync(join(root, 'blocker', 'wt-c4')), false);

    ok(['add', 'card', '--id', 'C5', '--title', 'no review card', '--role', 'implement',
      '--route', 'flash', '--review-route', 'codex-review', '--gate', 'true',
      '--branch', 'feat/c5', '--worktree', join(root, 'wt-c5'), '--card', cardPath]);
    const missing = pipeline(['--workstream', 'WS', '--item', 'C5', '--confirmed']);
    assert.equal(missing.status, 2, missing.stderr);
    assert.match(missing.stderr, /review card file not found/);
    assert.equal(existsSync(join(root, 'wt-c5')), false);
    assert.equal(existsSync(logFile()), false);
  });

  it('records the fix step and ends a failed gate with its outcome', () => {
    init();
    addCard('C-fix', 'feat/fix', join(root, 'wt-fix'));
    addCard('C-gate', 'feat/gate', join(root, 'wt-gate'), ['--gate', 'false']);
    approve();

    const major = 'R01 | major | feature.txt:1 | bug | test | fix it\n'
      + 'TOTAL major=1 medium=0 minor=0\n';
    const followUp = 'MAJOR R01 fixed | feature.txt:1 now does it\nFINDINGS 0\n';
    const fixed = pipeline(['--workstream', 'WS', '--item', 'C-fix', '--confirmed'],
      steps([
        { FAKE_COMMIT_FILE: 'feature.txt' },
        { FAKE_STDOUT: major, FAKE_LAST_MESSAGE: major },
        { FAKE_COMMIT_FILE: 'fix.txt' },
        { FAKE_STDOUT: followUp, FAKE_LAST_MESSAGE: followUp },
      ]));
    assert.equal(fixed.status, 0, fixed.stderr);
    const fixedRuns = readRuns('WS').filter((run) => run.item === 'C-fix');
    assert.deepEqual(fixedRuns.filter((run) => run.event === 'step_done').map((run) => run.step),
      ['executor', 'commit', 'gate', 'review', 'fix']);
    assert.equal(fixedRuns.at(-1).outcome, 'fixed');

    const failed = pipeline(['--workstream', 'WS', '--item', 'C-gate', '--confirmed'],
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));
    assert.equal(failed.status, 1, failed.stderr);
    const gateRuns = readRuns('WS').filter((run) => run.item === 'C-gate');
    assert.deepEqual(gateRuns.filter((run) => run.event === 'step_done').map((run) => run.step),
      ['executor', 'commit', 'gate']);
    assert.equal(gateRuns.at(-1).event, 'run_ended');
    assert.equal(gateRuns.at(-1).outcome, 'gate_failed');
    const outcomes = runOutcomeEvents().map((entry) => entry.event.data);
    assert.deepEqual(outcomes.map((data) => [data.item, data.outcome]),
      [['C-fix', 'fixed'], ['C-gate', 'gate_failed']]);
  });

  it('records step_done only for the steps that completed', () => {
    init();
    addCard('C-exec-fail', 'feat/exec-fail', join(root, 'wt-exec-fail'));
    addCard('C-nochange', 'feat/nochange', join(root, 'wt-nochange'));
    addCard('C-review-fail', 'feat/review-fail', join(root, 'wt-review-fail'));
    approve();
    const doneSteps = (item) => readRuns('WS')
      .filter((run) => run.item === item && run.event === 'step_done')
      .map((run) => run.step);

    const execFailed = pipeline(['--workstream', 'WS', '--item', 'C-exec-fail', '--confirmed'],
      steps([{ FAKE_EXIT: 1 }]));
    assert.equal(execFailed.status, 1, execFailed.stderr);
    assert.deepEqual(doneSteps('C-exec-fail'), [], 'a failed executor is not a completed step');
    assert.equal(readRuns('WS').at(-1).outcome, 'executor_failed');

    const noChange = pipeline(['--workstream', 'WS', '--item', 'C-nochange', '--confirmed'],
      steps([{}]));
    assert.equal(noChange.status, 1, noChange.stderr);
    assert.deepEqual(doneSteps('C-nochange'), ['executor'], 'a refused empty commit is not a completed step');

    const reviewFailed = pipeline(['--workstream', 'WS', '--item', 'C-review-fail', '--confirmed'],
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, { FAKE_EXIT: 1 }]));
    assert.equal(reviewFailed.status, 1, reviewFailed.stderr);
    assert.deepEqual(doneSteps('C-review-fail'), ['executor', 'commit', 'gate'],
      'a review that found no reviewer is not a completed step');
    assert.equal(readRuns('WS').at(-1).outcome, 'no_reviewer');
  });

  it('writes run_ended when a run is paused, the executor fails or the commit fails', () => {
    init();
    addCard('C-paused', 'feat/paused', join(root, 'wt-paused'));
    addCard('C-exec', 'feat/exec', join(root, 'wt-exec'));
    addCard('C-commit', 'feat/commit', join(root, 'wt-commit'));
    approve();
    const runsFor = (item) => readRuns('WS').filter((run) => run.item === item);

    const pausedFile = join(atomicHome, 'delegate', 'PAUSED');
    mkdirSync(join(atomicHome, 'delegate'), { recursive: true });
    writeFileSync(pausedFile, 'paused\n');
    const paused = pipeline(['--workstream', 'WS', '--item', 'C-paused', '--confirmed']);
    assert.equal(paused.status, 3, paused.stderr);
    assert.deepEqual(runsFor('C-paused').map((run) => run.event),
      ['run_started', 'run_ended']);
    assert.equal(runsFor('C-paused').at(-1).outcome, 'paused');
    rmSync(pausedFile);

    const execFailed = pipeline(['--workstream', 'WS', '--item', 'C-exec', '--confirmed'],
      steps([{ FAKE_EXIT: 1 }]));
    assert.equal(execFailed.status, 1, execFailed.stderr);
    assert.equal(runsFor('C-exec').at(-1).event, 'run_ended');
    assert.equal(runsFor('C-exec').at(-1).outcome, 'executor_failed');

    git(repoDir, 'config', 'commit.gpgsign', 'true');
    git(repoDir, 'config', 'gpg.program', join(root, 'missing-gpg'));
    const commitFailed = pipeline(['--workstream', 'WS', '--item', 'C-commit', '--confirmed'],
      steps([{ FAKE_TOUCH_FILE: 'dirty.txt' }]));
    assert.equal(commitFailed.status, 1, commitFailed.stderr);
    assert.deepEqual(runsFor('C-commit').filter((run) => run.event === 'step_done')
      .map((run) => run.step), ['executor']);
    assert.equal(runsFor('C-commit').at(-1).event, 'run_ended');
    assert.equal(runsFor('C-commit').at(-1).outcome, 'executor_failed');
  });

  it('refuses every card that must not run, before launching anything', async () => {
    init();
    ok(['add', 'inbox', '--id', 'IN1', '--title', 'a tip', '--text', 'tip']);
    ok(['add', 'operator_task', '--id', 'O1', '--title', 'open work']);
    ok(['add', 'card', '--id', 'C-draft', '--title', 'no card file', '--role', 'implement',
      '--route', 'flash', '--review-route', 'codex-review', '--gate', 'true',
      '--branch', 'feat/draft', '--worktree', join(root, 'wt-draft')]);
    addCard('C-blocked', 'feat/blocked', join(root, 'wt-blocked'), ['--deps', 'O1']);
    addCard('C-running', 'feat/running', join(root, 'wt-running'));
    addCard('C-elsewhere', 'feat/elsewhere', join(root, 'wt-elsewhere'));
    addCard('C-interrupted', 'feat/interrupted', join(root, 'wt-interrupted'));
    addCard('C-dropped', 'feat/dropped', join(root, 'wt-dropped'));
    ok(['drop', 'C-dropped', '--reason', 'not needed']);

    const live = spawn(PYTHON3, ['-c', 'import time; time.sleep(60)'], { stdio: 'ignore' });
    const liveIdentity = processIdentity(live.pid);
    const reaped = spawn(PYTHON3, ['-c', 'pass'], { stdio: 'ignore' });
    const reapedPid = reaped.pid;
    await once(reaped, 'exit');
    const machine = localMachine();
    writeRuns('WS', [
      { event: 'run_started', item: 'C-running', token: 'live', pid: live.pid,
        process_start: liveIdentity, machine, at: '2026-01-01T00:00:00+00:00' },
      { event: 'run_started', item: 'C-elsewhere', token: 'other', pid: 3,
        process_start: 'x', machine: 'another-machine', at: '2026-01-01T00:00:00+00:00' },
      { event: 'run_started', item: 'C-interrupted', token: 'gone', pid: reapedPid,
        process_start: liveIdentity, machine, at: '2026-01-01T00:00:00+00:00' },
    ]);

    const cases = [
      ['NOPE', /names no item/],
      ['IN1', /not a card/],
      ['C-draft', /is a draft/],
      ['C-blocked', /blocked by open deps: O1/],
      ['C-running', /is running$/m],
      ['C-elsewhere', /running on another machine/],
      ['C-interrupted', /is interrupted/],
      ['C-dropped', /is dropped/],
    ];
    try {
      for (const [item, reason] of cases) {
        const before = existsSync(runsFile()) ? readFileSync(runsFile(), 'utf8') : '';
        const res = pipeline(['--workstream', 'WS', '--item', item, '--confirmed']);
        assert.equal(res.status, 2, `${item}\n${res.stderr}`);
        assert.match(res.stderr, reason, item);
        assert.match(res.stderr, /^action: /m, `${item} prints the next text`);
        assert.equal(existsSync(logFile()), false, `${item} writes no log record`);
        assert.equal(existsSync(join(atomicHome, 'delegate', 'running')), false,
          `${item} takes no slot`);
        const after = existsSync(runsFile()) ? readFileSync(runsFile(), 'utf8') : '';
        assert.equal(after, before, `${item} appends no run event`);
      }
      for (const item of ['C-blocked', 'C-running', 'C-elsewhere', 'C-interrupted', 'C-dropped']) {
        const names = statusJson().items.filter((entry) => entry.id === item);
        assert.equal(names.length, 1);
      }
    } finally {
      live.kill('SIGTERM');
      await once(live, 'exit');
    }
  });

  it('refuses an interrupted card and resumes it only with --resume-interrupted', async () => {
    init();
    const worktree = join(root, 'wt-resume');
    addCard('C-int', 'feat/resume', worktree);
    approve();
    // The runner died after creating the worktree but before the executor
    // committed: the branch is still at the integration ref.
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/resume', worktree);
    const reaped = spawn(PYTHON3, ['-c', 'pass'], { stdio: 'ignore' });
    const reapedPid = reaped.pid;
    await once(reaped, 'exit');
    writeRuns('WS', [
      { event: 'run_started', item: 'C-int', token: 'dead', pid: reapedPid,
        process_start: 'not-this-pid', machine: localMachine(), at: '2026-01-01T00:00:00+00:00' },
    ]);
    assert.equal(
      statusJson().items.find((entry) => entry.id === 'C-int').state, 'interrupted');

    const refused = pipeline(['--workstream', 'WS', '--item', 'C-int', '--confirmed']);
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /pass --resume-interrupted/);
    assert.equal(readRuns().length, 1, 'nothing was appended');

    const resumed = pipeline(['--workstream', 'WS', '--item', 'C-int', '--confirmed',
      '--resume-interrupted'], steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, {}]));
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(existsSync(worktree), true);
    const runs = readRuns();
    const started = runs.filter((run) => run.event === 'run_started');
    assert.equal(runs[0].token, 'dead');
    assert.equal(started.length, 2);
    assert.match(started[1].token, /^[0-9a-f]{16}$/);
    assert.notEqual(started[1].token, 'dead');
    assert.equal(runs.at(-1).event, 'run_ended');
    assert.equal(runs.at(-1).outcome, 'reviewed');
    const resumedCard = statusJson().items.find((entry) => entry.id === 'C-int');
    assert.equal(resumedCard.state, 'ci');
    assert.equal(resumedCard.ci, 'unknown');
  });

  it('computes loose ends from the log and the pending files, and closes them by triage', () => {
    init();
    const repo = identity(repoDir);
    const otherRepo = join(root, 'other-repo');
    mkdirSync(otherRepo, { recursive: true });
    initGitRepo(otherRepo);
    const started = '2099-01-01T00:00:00+00:00';
    const run = (id, extra = {}) => ({
      kind: 'run', id, repo, started, role: 'implement', ...extra,
    });
    appendLog([
      run('RUN-OLD', { started: '2000-01-01T00:00:00+00:00' }),
      run('RUN-NOREPO', { repo: undefined }),
      run('RUN-OTHER', { repo: 'other/repo' }),
      { ...run('RUN-BAD', { started: 'not-a-time' }) },
      run('RUN1'),
      run('RUN2'),
      run('RUN3'),
      run('RUN4'),
      { kind: 'pipeline', id: 'RUN4', outcome: 'reviewed' },
      run('RUN5'),
      { kind: 'verdict', id: 'RUN5', gate_host: 'pass' },
    ]);
    const pendingDir = join(atomicHome, 'delegate', 'pending');
    mkdirSync(join(pendingDir, 'proj'), { recursive: true });
    mkdirSync(join(pendingDir, 'proj2'), { recursive: true });
    mkdirSync(join(pendingDir, 'other'), { recursive: true });
    writeFileSync(join(pendingDir, 'proj', 'P1.json'),
      JSON.stringify({ id: 'P1', project: 'proj', cwd: repoDir }));
    writeFileSync(join(pendingDir, 'proj2', 'P1.json'),
      JSON.stringify({ id: 'P1', project: 'proj2', cwd: repoDir }));
    writeFileSync(join(pendingDir, 'other', 'P2.json'),
      JSON.stringify({ id: 'P2', project: 'other', cwd: otherRepo }));
    writeFileSync(join(pendingDir, 'proj', 'BAD.json'), '{not json');
    writeFileSync(join(pendingDir, 'proj', 'EMPTY.json'), '{}');

    const inbox = join(atomicHome, 'delegate', 'workstreams', 'repo', 'WS', 'inbox.jsonl');
    mkdirSync(join(inbox, '..'), { recursive: true });
    writeFileSync(inbox,
      `${JSON.stringify({ id: 'm1', at: '2026-01-01T00:00:00+00:00', session: 's', text: 'hi' })}\n`);

    const keys = (status) => status.loose_ends.map((entry) => entry.key);
    const status = statusJson();
    assert.deepEqual(keys(status), [
      'pending:P1',
      `run:RUN1:${started}`,
      `run:RUN2:${started}`,
      `run:RUN3:${started}`,
    ]);
    assert.equal(status.loose_ends[0].kind, 'pending');
    assert.match(status.loose_ends[0].text, /pending review P1 of project proj/);
    assert.equal(status.loose_ends[1].kind, 'run');
    assert.match(status.loose_ends[1].text, /run RUN1 started .* has no verdict/);

    const text = ok(['status', '--workstream', 'WS']).stdout;
    assert.match(text, /^loose ends: 4$/m);
    assert.ok(text.includes(`pending:P1\tpending review P1 of project proj`));

    const next = nextJson();
    assert.equal(next.action.kind, 'triage_loose');
    assert.match(next.action.text, /^triage loose ends: /);
    for (const key of keys(status)) assert.ok(next.action.text.includes(key), key);

    const before = git(repoDir, 'rev-parse', 'HEAD');
    const close = ws(['close']);
    assert.equal(close.status, 1);
    assert.match(close.stdout, /loose ends: pending:P1/);
    assert.equal(git(repoDir, 'rev-parse', 'HEAD'), before);

    const recorded = runDelegate(['record', '--id', 'RUN1', '--gate-host', 'pass',
      '--delivered', 'yes'], baseEnv, repoDir);
    assert.equal(recorded.status, 0, recorded.stderr);
    assert.ok(!keys(statusJson()).includes(`run:RUN1:${started}`));

    ok(['triage', `run:RUN2:${started}`, '--no-demand']);
    assert.ok(!keys(statusJson()).includes(`run:RUN2:${started}`));
    const again = ws(['triage', `run:RUN2:${started}`, '--no-demand']);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /already triaged/);

    ok(['add', 'operator_task', '--id', 'O3', '--title', 'covered by the run',
      '--origin', `run:RUN3:${started}`]);
    assert.ok(!keys(statusJson()).includes(`run:RUN3:${started}`));

    ok(['triage', 'pending:P1', '--no-demand']);
    assert.deepEqual(keys(statusJson()), []);
    assert.deepEqual(nextJson().action.kind, 'triage');

    const unknown = ws(['triage', 'no-such-loose-end', '--no-demand']);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /names no inbox message, inbox item or loose end/);
  });

  it('keeps a run written in the same second as the workstream and drops an older one', () => {
    init();
    const repo = identity(repoDir);
    setCreatedAt(repoDir, '2026-03-04T05:06:07.654321+00:00');
    const run = (id, started) => ({ kind: 'run', id, repo, started, role: 'implement' });
    appendLog([
      run('RUN-SAME', '2026-03-04T05:06:07+00:00'),
      run('RUN-OLDER', '2026-03-04T05:06:06+00:00'),
    ]);

    assert.deepEqual(statusJson().loose_ends.map((entry) => entry.key),
      ['run:RUN-SAME:2026-03-04T05:06:07+00:00']);
  });

  it('keeps the explicit pipeline form and refuses a missing or a doubled option', () => {
    init();
    addCard('C1', 'feat/c1', join(root, 'wt-c1'));

    const missing = pipeline(['--task', 'no id', '--role', 'implement', '--cwd', repoDir,
      '--card', cardPath, '--route', 'flash', '--gate', 'true',
      '--review-card', reviewCardPath, '--review-route', 'codex-review', '--confirmed']);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /the following arguments are required: --id/);
    assert.equal(existsSync(logFile()), false);

    const doubled = pipeline(['--workstream', 'WS', '--item', 'C1', '--id', 'OTHER',
      '--confirmed']);
    assert.equal(doubled.status, 2);
    assert.match(doubled.stderr, /--id cannot be given with --workstream/);
    assert.equal(existsSync(logFile()), false);

    // The item fills --files from its `files`: an explicit one would be lost.
    const withFiles = pipeline(['--workstream', 'WS', '--item', 'C1', '--files', 'src/*',
      '--confirmed']);
    assert.equal(withFiles.status, 2);
    assert.match(withFiles.stderr, /--files cannot be given with --workstream/);
    assert.equal(existsSync(logFile()), false);

    const noItem = pipeline(['--workstream', 'WS', '--confirmed']);
    assert.equal(noItem.status, 2);
    assert.match(noItem.stderr, /--workstream needs --item/);

    const noWorkstream = pipeline(['--item', 'C1', '--confirmed']);
    assert.equal(noWorkstream.status, 2);
    assert.match(noWorkstream.stderr, /--item needs --workstream/);

    const unknownWorkstream = pipeline(['--workstream', 'NOPE', '--item', 'C1', '--confirmed']);
    assert.equal(unknownWorkstream.status, 2);
    assert.match(unknownWorkstream.stderr, /not registered/);
    assert.match(unknownWorkstream.stderr, /^action: /m,
      'an unknown workstream still prints the next of the open one');
  });

  it('keeps the usage message of a pipeline with no --workstream and no --confirmed', () => {
    const bare = pipeline([]);
    assert.equal(bare.status, 2);
    assert.match(bare.stderr,
      /^delegate: the following arguments are required: --id, --task, --role, --cwd, --card, --route, --gate, --review-card, --review-route$/m);

    const noConfirmed = pipeline(['--id', 'C1', '--task', 'no confirmation',
      '--role', 'implement', '--cwd', repoDir, '--card', cardPath, '--route', 'flash',
      '--gate', 'true', '--review-card', reviewCardPath, '--review-route', 'codex-review']);
    assert.equal(noConfirmed.status, 2);
    assert.match(noConfirmed.stderr, /^delegate: the following arguments are required: --confirmed$/m);
  });
});

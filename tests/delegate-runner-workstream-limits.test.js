import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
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
  makeFakeBin,
  readLogRecords,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

const DELEGATE_ASSETS = join(REPO_ROOT, 'skills/shared/delegate-assets');
const REVIEWED = 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n';

describe('delegate.py workstream limits: files, max_parallel and the bound session', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let fakeBin;
  let cardPath;
  let reviewCardPath;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-limits-')));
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
    writeFileSync(cardPath, '# card\nDo the work.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath,
      '# Review\nReview the diff\nTOTAL major=0 medium=0 minor=0\n');

    baseEnv = {
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      ATOMIC_SKILLS_SESSION: undefined,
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

  function explicitPipeline(env = {}, cwd = repoDir) {
    return runDelegate(['pipeline', '--id', 'EXT1', '--task', 'explicit',
      '--role', 'implement', '--cwd', cwd, '--card', cardPath,
      '--route', 'flash', '--gate', 'true', '--review-card', reviewCardPath,
      '--review-route', 'codex-review', '--confirmed'], { ...baseEnv, ...env }, repoDir);
  }

  function run(args, env = {}) {
    return runDelegate(['run', ...args], { ...baseEnv, ...env }, repoDir);
  }

  function init(id = 'WS', extra = []) {
    return ok(['init', id, '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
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

  function bind(id, session) {
    return ok(['bind', id, '--session', session]);
  }

  function steps(configs) {
    const dir = mkdtempSync(join(root, 'seq-'));
    configs.forEach((cfg, index) => writeFileSync(join(dir, `step_${index}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: dir };
  }

  function statusJson(id = 'WS') {
    return JSON.parse(ok(['status', '--workstream', id, '--json']).stdout);
  }

  function nextJson(id = 'WS', env = {}) {
    return JSON.parse(ok(['next', '--workstream', id, '--json'], env).stdout);
  }

  function logFile() {
    return join(atomicHome, 'delegate', 'runs.jsonl');
  }

  function logRecords() {
    return existsSync(logFile()) ? readLogRecords(atomicHome) : [];
  }

  function outcomesOf(id) {
    return logRecords().filter((record) => record.kind === 'pipeline' && record.id === id);
  }

  function runsFile(id = 'WS') {
    return join(atomicHome, 'delegate', 'workstreams', 'repo', id, 'runs.jsonl');
  }

  function writeRuns(id, events) {
    const path = runsFile(id);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  }

  function pythonValue(code, argument) {
    const args = ['-c', code];
    if (argument !== undefined) args.push(String(argument));
    return execFileSync(PYTHON3, args, {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: DELEGATE_ASSETS },
    }).trim();
  }

  function localMachine() {
    return pythonValue('from delegate_lib.core import local_machine; print(local_machine())');
  }

  function processIdentity(pid) {
    return pythonValue('import sys; from delegate_lib.slots import process_identity; '
      + 'print(process_identity(int(sys.argv[1])))', pid);
  }

  function merge(branch) {
    git(repoDir, 'merge', '--no-ff', '-q', '-m', `merge ${branch}`, branch);
  }

  it('blocks a written card on colliding files until the delivered card integrates', () => {
    init();
    mkdirSync(join(repoDir, 'src/a'), { recursive: true });
    writeFileSync(join(repoDir, 'src/a/keep.txt'), 'keep\n');
    git(repoDir, 'add', 'src/a/keep.txt');
    git(repoDir, 'commit', '-q', '-m', 'add src/a');
    addCard('C-first', 'feat/first', join(root, 'wt-first'),
      ['--files', 'src/a/*']);
    addCard('C-second', 'feat/second', join(root, 'wt-second'),
      ['--files', 'src/a/b.py']);
    addCard('C-other', 'feat/other', join(root, 'wt-other'),
      ['--files', 'docs/']);
    approve();

    const delivered = pipeline(['--workstream', 'WS', '--item', 'C-first', '--confirmed'],
      steps([{ FAKE_COMMIT_FILE: 'src/a/feature.txt' }, {}]));
    assert.equal(delivered.status, 0, delivered.stderr);
    assert.equal(outcomesOf('C-first').at(-1).outcome, 'reviewed');
    assert.deepEqual(outcomesOf('C-first').at(-1).scope,
      { files: ['src/a/*'], forbidden_paths: [], outside: [], forbidden: [] });
    assert.equal(statusJson().items.find((item) => item.id === 'C-first').state, 'ci');

    const next = nextJson();
    assert.deepEqual(next.blocked.map((entry) => entry.item), ['C-second']);
    assert.equal(next.blocked[0].kind, 'files');
    assert.deepEqual(next.blocked[0].blocked_by, ['C-first']);
    assert.match(next.blocked[0].reason, /C-first/);
    assert.deepEqual(next.parallel.map((entry) => entry.item), ['C-other'],
      'a card whose files do not collide is still offered');

    const text = ok(['next', '--workstream', 'WS']).stdout;
    assert.match(text, /^blocked:$/m);
    assert.match(text, /^  C-second: .*C-first$/m);

    const executorLog = join(root, 'executor.argv');
    const refused = pipeline(['--workstream', 'WS', '--item', 'C-second', '--confirmed'],
      { FAKE_ARGV_FILE: executorLog });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /card "C-second" collides with "C-first" on files/);
    assert.match(refused.stderr, /^action: /m, 'the refusal prints the next text');
    assert.match(refused.stderr, /^blocked:$/m);
    assert.equal(existsSync(executorLog), false, 'the fake executor never started');
    assert.equal(existsSync(join(root, 'wt-second')), false, 'no worktree was created');
    assert.equal(outcomesOf('C-second').length, 0);

    merge('feat/first');
    assert.equal(statusJson().items.find((item) => item.id === 'C-first').state, 'integrated');
    assert.deepEqual(nextJson().blocked, []);

    const freed = pipeline(['--workstream', 'WS', '--item', 'C-second', '--confirmed'],
      steps([{ FAKE_COMMIT_FILE: 'src/a/b.py' }, {}]));
    assert.equal(freed.status, 0, freed.stderr);
    assert.equal(outcomesOf('C-second').at(-1).outcome, 'reviewed');
    assert.ok(existsSync(join(root, 'wt-second')));
  });

  it('treats equal, directory-prefix and fnmatch patterns as collisions', () => {
    init();
    const pairs = [
      ['E1', 'E2', 'src/same.py', 'src/same.py'],
      ['P1', 'P2', 'src/a/', 'src/a/b.py'],
      ['P3', 'P4', 'src/a/b.py', 'src/a/'],
      ['F1', 'F2', '*.md', 'README.md'],
      ['F3', 'F4', 'docs/guide.md', 'docs/*.md'],
      ['D1', 'D2', 'src/a', 'src/a/b.py'],
      ['G1', 'G2', 'src/*/', 'src/a/b.py'],
    ];
    const branches = [];
    for (const [first, second, firstPattern, secondPattern] of pairs) {
      addCard(first, `feat/${first.toLowerCase()}`, join(root, `wt-${first}`),
        ['--files', firstPattern]);
      addCard(second, `feat/${second.toLowerCase()}`, join(root, `wt-${second}`),
        ['--files', secondPattern]);
      branches.push([first, `feat/${first.toLowerCase()}`]);
    }
    addCard('N1', 'feat/n1', join(root, 'wt-n1'), ['--files', 'tools/e/']);
    addCard('N2', 'feat/n2', join(root, 'wt-n2'), ['--files', 'other/x.txt']);
    addCard('NO1', 'feat/no1', join(root, 'wt-no1'));

    const machine = localMachine();
    const runs = [];
    for (const [first, branch] of branches) {
      const worktree = join(root, `wt-${first}`);
      git(repoDir, 'worktree', 'add', '-q', '-b', branch, worktree);
      writeFileSync(join(worktree, `${first}.txt`), `${first}\n`);
      git(worktree, 'add', `${first}.txt`);
      git(worktree, 'commit', '-q', '-m', `work ${first}`);
      runs.push({ event: 'run_ended', item: first, token: `t-${first}`,
        outcome: 'reviewed', at: '2026-01-01T00:00:01+00:00' });
    }
    runs.push({ event: 'run_started', item: 'NO1', token: 'n', pid: 999999,
      process_start: 'gone', machine, at: '2026-01-01T00:00:00+00:00' });
    writeRuns('WS', runs);

    const blocked = nextJson().blocked.map((entry) => entry.item);
    assert.deepEqual(blocked, ['E2', 'P2', 'P4', 'F2', 'F4', 'D2', 'G2']);
    assert.equal(blocked.includes('N2'), false, 'different directories do not collide');
  });

  it('does not collide a directory name with a sibling that only shares its prefix', () => {
    init();
    addCard('A-first', 'feat/a-first', join(root, 'wt-a-first'),
      ['--files', 'src/a']);
    addCard('A-second', 'feat/a-second', join(root, 'wt-a-second'),
      ['--files', 'src/ab.py']);
    approve();
    const next = nextJson();
    assert.equal(next.action.item, 'A-first');
    assert.deepEqual(next.parallel.map((entry) => entry.item), ['A-second']);
    assert.deepEqual(next.blocked, []);
  });

  it('offers only the first of two written cards whose files collide', () => {
    init();
    addCard('C-first', 'feat/first', join(root, 'wt-first'),
      ['--files', 'src/a/']);
    addCard('C-second', 'feat/second', join(root, 'wt-second'),
      ['--files', 'src/a/b.py']);
    approve();

    const next = nextJson();
    assert.equal(next.action.item, 'C-first');
    assert.deepEqual(next.parallel, [], 'the second written card is held back');
    assert.deepEqual(next.blocked.map((entry) => entry.item), ['C-second']);
    assert.deepEqual(next.blocked[0].blocked_by, ['C-first']);
    assert.match(next.blocked[0].reason, /C-first/);
  });

  it('treats a delivered card with a pull request as still colliding, without taking a slot', () => {
    init('WS', ['--max-parallel', '1']);
    addCard('C-first', 'feat/first', join(root, 'wt-first'),
      ['--files', 'src/a/']);
    addCard('C-second', 'feat/second', join(root, 'wt-second'),
      ['--files', 'src/a/b.py']);
    addCard('C-other', 'feat/other', join(root, 'wt-other'),
      ['--files', 'docs/']);
    approve();
    writeRuns('WS', [
      { event: 'run_ended', item: 'C-first', token: 't', outcome: 'reviewed',
        at: '2026-01-01T00:00:01+00:00' },
    ]);

    const next = nextJson();
    assert.equal(next.action.item, 'C-first');
    assert.equal(next.action.kind, 'ci_unknown');
    assert.deepEqual(next.blocked.map((entry) => entry.item), ['C-second']);
    assert.deepEqual(next.parallel.map((entry) => entry.item), ['C-other'],
      'a ci card does not count as running against max_parallel');
  });

  it('refuses a pipeline over max_parallel before launching', async () => {
    init('WS', ['--max-parallel', '1']);
    addCard('C-run', 'feat/run', join(root, 'wt-run'));
    addCard('C-second', 'feat/second', join(root, 'wt-second'));
    approve();

    const live = spawn(PYTHON3, ['-c', 'import time; time.sleep(60)'], { stdio: 'ignore' });
    try {
      writeRuns('WS', [
        { event: 'run_started', item: 'C-run', token: 'live', pid: live.pid,
          process_start: processIdentity(live.pid), machine: localMachine(),
          at: '2026-01-01T00:00:00+00:00' },
      ]);
      const next = nextJson();
      assert.equal(next.action, null);
      assert.deepEqual(next.parallel, [], 'the running card takes the only slot');

      const executorLog = join(root, 'executor.argv');
      const refused = pipeline(['--workstream', 'WS', '--item', 'C-second', '--confirmed'],
        { FAKE_ARGV_FILE: executorLog });
      assert.equal(refused.status, 2, refused.stderr);
      assert.match(refused.stderr, /max_parallel is 1/);
      assert.match(refused.stderr, /^action: /m);
      assert.equal(existsSync(executorLog), false, 'the fake executor never started');
      assert.equal(existsSync(logFile()), false, 'the pipeline wrote no record');
      assert.equal(existsSync(join(root, 'wt-second')), false);
    } finally {
      live.kill('SIGTERM');
      await once(live, 'exit');
    }
  });

  it('refuses a run outside the workstream of a bound session and warns an unbound one', () => {
    init();
    addCard('C-ws', 'feat/ws', join(root, 'wt-ws'));
    approve();
    bind('WS', 'sess-1');

    const inside = pipeline(['--workstream', 'WS', '--item', 'C-ws', '--confirmed'],
      { ...steps([{ FAKE_COMMIT_FILE: 'inside.txt' }, {}]), ATOMIC_SKILLS_SESSION: 'sess-1' });
    assert.equal(inside.status, 0, inside.stderr);
    const afterInside = logRecords().length;

    const bound = explicitPipeline({ ATOMIC_SKILLS_SESSION: 'sess-1' });
    assert.equal(bound.status, 2, bound.stderr);
    assert.match(bound.stderr, /session sess-1 is bound to workstream WS/);
    assert.match(bound.stderr, /workstream add card/);
    assert.match(bound.stderr, /pipeline --workstream WS/);
    assert.equal(logRecords().length, afterInside, 'nothing was launched');

    const refusedRun = run(['--id', 'R1', '--task', 'outside', '--role', 'implement',
      '--profile', 'flash', '--cwd', repoDir, '--card', cardPath, '--confirmed'],
    { ATOMIC_SKILLS_SESSION: 'sess-1' });
    assert.equal(refusedRun.status, 2, refusedRun.stderr);
    assert.match(refusedRun.stderr, /session sess-1 is bound to workstream WS/);
    assert.equal(logRecords().length, afterInside, 'the run never started');

    const reviewRun = run(['--id', 'R2', '--task', 'review', '--role', 'review', '--author-family', 'anthropic',
      '--profile', 'flash', '--cwd', repoDir, '--card', cardPath, '--confirmed'],
    { ATOMIC_SKILLS_SESSION: 'sess-1' });
    assert.equal(reviewRun.status, 0, reviewRun.stderr);
    assert.ok(logRecords().some((record) => record.kind === 'run' && record.id === 'R2'),
      'a review run is never refused');

    rmSync(join(atomicHome, 'delegate', 'runs.jsonl'), { force: true });
    const unbound = explicitPipeline(steps([{ FAKE_COMMIT_FILE: 'unbound.txt' }, {}]));
    assert.equal(unbound.status, 0, unbound.stderr);
    assert.match(unbound.stderr, /warning: this repository has open workstream WS/);
    assert.equal(unbound.stderr.trim().split('\n').length, 1, 'one warning line only');
    assert.equal(logRecords().at(-1).id, 'EXT1');

    const plainRepo = join(root, 'plain-repo');
    mkdirSync(plainRepo, { recursive: true });
    initGitRepo(plainRepo);
    const silent = explicitPipeline(
      steps([{ FAKE_COMMIT_FILE: 'plain.txt' }, {}]), plainRepo);
    assert.equal(silent.status, 0, silent.stderr);
    assert.equal(silent.stderr, '', 'no workstream in the repository: no warning');
  });
});

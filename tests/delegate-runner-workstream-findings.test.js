import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  PYTHON3,
  REPO_ROOT,
  approveWorkstreamRoute,
  captureWorkstreamMessage,
  initGitRepo,
  makeFakeBin,
  readLogRecords,
  runDelegate,
  setCreatedAt,
} from './helpers/delegate-runner-kit.js';

const DELEGATE_ASSETS = join(REPO_ROOT, 'skills/shared/delegate-assets');
const CLEAN = 'Reviewed the diff; no findings.\nFINDINGS 0\n';
const MEDIUM = 'F02 | feature.txt:2 | origin=diff | dup=none | card=none | kind=upkeep '
  + '| reach=- | proof=shown | a duplicated helper | feature.txt:2\nFINDINGS 1\n';
const MINOR = 'F03 | feature.txt:3 | origin=diff | dup=none | card=none | kind=style '
  + '| reach=- | proof=shown | a vague name | feature.txt:3\nFINDINGS 1\n';
const MAJOR = 'F01 | feature.txt:1 | origin=diff | dup=none | card=none | kind=behaviour '
  + '| reach=normal | proof=shown | the flag is ignored | ran the cli: no effect\n'
  + 'RAN | node feature.js | exit 1, the flag is ignored\nFINDINGS 1\n';
const STILL_OPEN = 'MAJOR F01 open | the flag is still ignored\nFINDINGS 0\n';
const COLLIDING = 'R01 | feature.txt:1 | origin=diff | dup=none | card=none | kind=behaviour '
  + '| reach=normal | proof=shown | the flag is ignored | ran the cli: no effect\n'
  + 'F01 | feature.txt:2 | origin=diff | dup=none | card=none | kind=upkeep '
  + '| reach=- | proof=shown | a duplicated helper | feature.txt:2\n'
  + 'RAN | node feature.js | exit 1, the flag is ignored\nFINDINGS 2\n';
const COLLIDING_FOLLOWUP = 'MAJOR R01 fixed | the flag now works\n'
  + 'F01 | feature.txt:3 | origin=diff | dup=none | card=none | kind=upkeep '
  + '| reach=- | proof=shown | another duplicated helper | feature.txt:3\nFINDINGS 1\n';
const UNCLASSIFIED = 'R01 | high | feature.txt:1 | a label outside the rubric\n'
  + 'TOTAL major=0 medium=0 minor=0\n';
const LONG_TEXT = `a long finding ${'x'.repeat(140)}`;
const NO_LINE = `F01 | feature.txt | origin=diff | dup=none | card=none | kind=upkeep `
  + `| reach=- | proof=shown | ${LONG_TEXT} | proof\nFINDINGS 1\n`;

describe('delegate.py workstream findings left by a pipeline', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let cardPath;
  let reviewCardPath;
  let outDir;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-ws-find-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    for (const dir of [atomicHome, emptyHome, repoDir, outDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);

    const { binDir } = makeFakeBin(root);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# card C1\nDo the work.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath,
      '# Review\nReview the diff `git diff {{DIFF_RANGE}}`\nTOTAL major=0 medium=0 minor=0\n');

    baseEnv = {
      PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      DELEGATE_GH: join(root, 'gh-not-installed'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      FAKE_STDOUT: CLEAN,
      FAKE_LAST_MESSAGE: CLEAN,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function ok(args, env = {}, cwd = repoDir) {
    const res = runDelegate(['workstream', ...args], { ...baseEnv, ...env }, cwd);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res;
  }

  function init() {
    return ok(['init', 'WS', '--goal', 'ship it', '--done-when', 'tests pass', '--plan-review', 'off',
      '--home', repoDir, '--integration-ref', 'main']);
  }

  function addCard(id, branch, worktree, extra = []) {
    return ok(['add', 'card', '--id', id, '--title', `card ${id}`,
      '--role', 'implement', '--route', 'flash', '--review-route', 'codex-review',
      '--gate', 'true', '--branch', branch, '--worktree', worktree,
      '--card', cardPath, '--review-card', reviewCardPath, ...extra]);
  }

  function approve(route = 'flash', reviewRoute = 'codex-review') {
    const message = captureWorkstreamMessage(baseEnv, repoDir, 'approved');
    const res = approveWorkstreamRoute(baseEnv, repoDir, message, { route, reviewRoute });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  }

  function steps(configs) {
    const dir = mkdtempSync(join(root, 'seq-'));
    configs.forEach((cfg, index) => writeFileSync(join(dir, `step_${index}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: dir };
  }

  function pipeline(item, reviewText, configs) {
    return runDelegate(['pipeline', '--workstream', 'WS', '--item', item, '--confirmed',
      '--out', join(outDir, item)],
    steps(configs || [{ FAKE_COMMIT_FILE: 'feature.txt' },
      { FAKE_STDOUT: reviewText, FAKE_LAST_MESSAGE: reviewText }]), repoDir);
  }

  const LIMIT = { FAKE_EXIT: '1', FAKE_STDERR: 'ERROR: usage limit reached. Resets in 2h0m0s.\n' };

  // A review outside a pipeline, as review-code and review-plan ask for it.
  let commits = 0;
  function review(id, configs, extra = []) {
    commits += 1;
    writeFileSync(join(repoDir, 'feature.txt'), `one\ntwo\nthree ${commits}\n`);
    execFileSync('git', ['-C', repoDir, 'add', 'feature.txt']);
    execFileSync('git', ['-C', repoDir, 'commit', '-qm', `work ${id}`],
      { env: { ...process.env, ...baseEnv } });
    return runDelegate(['review', '--kind', 'code', '--id', id, '--cwd', repoDir,
      '--diff-range', 'HEAD~1...HEAD', '--author-family', 'anthropic',
      '--review-route', 'codex-review', '--out', join(outDir, id), '--confirmed', ...extra],
    steps(configs), repoDir);
  }
  const answers = (text) => [{ FAKE_STDOUT: text, FAKE_LAST_MESSAGE: text }];
  const looseKeys = () => statusJson().loose_ends.map((loose) => loose.key);

  function pipelineRecord(id) {
    const records = readLogRecords(atomicHome).filter(
      (record) => record.kind === 'pipeline' && record.id === id);
    assert.ok(records.length > 0, `pipeline record for ${id}`);
    return records.at(-1);
  }

  function statusJson() {
    return JSON.parse(ok(['status', '--workstream', 'WS', '--json']).stdout);
  }

  function nextJson() {
    return JSON.parse(ok(['next', '--workstream', 'WS', '--json']).stdout);
  }

  function identity(cwd) {
    return execFileSync(PYTHON3, ['-c', 'import sys; from delegate_lib.core import repo_identity; '
      + 'print(repo_identity(sys.argv[1]))', cwd], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: DELEGATE_ASSETS },
    }).trim();
  }

  function appendLog(records) {
    const logFile = join(atomicHome, 'delegate', 'runs.jsonl');
    mkdirSync(join(logFile, '..'), { recursive: true });
    writeFileSync(logFile, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  }

  it('keeps a medium finding as a loose end until its triage', () => {
    init();
    addCard('C1', 'feat/c1', join(root, 'wt-c1'));
    approve();

    const res = pipeline('C1', MEDIUM);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(pipelineRecord('C1').findings_left, [{
      id: 'F02', severity: 'medium', file: 'feature.txt', line: 2,
      text: 'a duplicated helper',
    }]);

    const status = statusJson();
    const entry = status.loose_ends.find((loose) => loose.key === 'finding:C1:F02');
    assert.ok(entry, `finding:C1:F02 among ${status.loose_ends.map((loose) => loose.key)}`);
    assert.equal(entry.kind, 'finding');
    assert.match(entry.text, /^medium feature\.txt:2 a duplicated helper/);

    ok(['add', 'inbox', '--id', 'IN1', '--title', 'a tip', '--text', 'tip']);
    const next = nextJson();
    assert.equal(next.action.kind, 'triage_loose');
    assert.equal(next.action.item, 'finding:C1:F02');
    assert.match(next.action.text, /finding:C1:F02/);

    ok(['triage', 'finding:C1:F02', '--no-demand']);
    assert.ok(!statusJson().loose_ends.some((loose) => loose.key === 'finding:C1:F02'));
    assert.notEqual(nextJson().action.kind, 'triage_loose');
  });

  it('keeps a major that the fix round left open as a loose end', () => {
    init();
    addCard('C-major', 'feat/major', join(root, 'wt-major'));
    approve();

    const res = pipeline('C-major', MAJOR, [
      { FAKE_COMMIT_FILE: 'feature.txt' },
      { FAKE_STDOUT: MAJOR, FAKE_LAST_MESSAGE: MAJOR },
      { FAKE_COMMIT_FILE: 'fix.txt' },
      { FAKE_STDOUT: STILL_OPEN, FAKE_LAST_MESSAGE: STILL_OPEN },
    ]);
    assert.equal(res.status, 1, res.stderr);
    assert.deepEqual(pipelineRecord('C-major').findings_left, [{
      id: 'F01', severity: 'major', file: 'feature.txt', line: 1,
      text: 'the flag is ignored',
    }]);

    const entry = statusJson().loose_ends.find((loose) => loose.key === 'finding:C-major:F01');
    assert.ok(entry);
    assert.match(entry.text, /^major feature\.txt:1 the flag is ignored/);
  });

  it('keeps both F01 findings of a run whose follow-up review numbers from F01 again', () => {
    init();
    addCard('C-collide', 'feat/collide', join(root, 'wt-collide'));
    approve();

    const res = pipeline('C-collide', COLLIDING, [
      { FAKE_COMMIT_FILE: 'feature.txt' },
      { FAKE_STDOUT: COLLIDING, FAKE_LAST_MESSAGE: COLLIDING },
      { FAKE_COMMIT_FILE: 'fix.txt' },
      { FAKE_STDOUT: COLLIDING_FOLLOWUP, FAKE_LAST_MESSAGE: COLLIDING_FOLLOWUP },
    ]);
    assert.equal(res.status, 0, res.stderr);

    const findings = pipelineRecord('C-collide').findings_left;
    assert.deepEqual(findings.map((finding) => finding.id), ['F01', 'R2-F01']);
    assert.deepEqual(findings.map((finding) => finding.text),
      ['a duplicated helper', 'another duplicated helper']);

    const keys = statusJson().loose_ends.map((loose) => loose.key);
    assert.deepEqual(keys, ['finding:C-collide:F01', 'finding:C-collide:R2-F01']);
  });

  it('keeps an unclassified finding as a loose end, counted as medium', () => {
    init();
    addCard('C-unclassified', 'feat/unclassified', join(root, 'wt-unclassified'));
    approve();

    const res = pipeline('C-unclassified', UNCLASSIFIED);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(pipelineRecord('C-unclassified').findings_left, [{
      id: 'R01', severity: 'unclassified', file: 'feature.txt', line: 1,
      text: 'R01 | high | feature.txt:1 | a label outside the rubric',
    }]);

    const entry = statusJson().loose_ends.find(
      (loose) => loose.key === 'finding:C-unclassified:R01');
    assert.ok(entry, JSON.stringify(statusJson().loose_ends));
    assert.match(entry.text, /^unclassified feature\.txt:1 R01 \| high /);
  });

  it('cuts the loose-end text at 120 characters and keeps a finding with no line', () => {
    init();
    addCard('C-noline', 'feat/noline', join(root, 'wt-noline'));
    approve();

    const res = pipeline('C-noline', NO_LINE);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(pipelineRecord('C-noline').findings_left, [{
      id: 'F01', severity: 'medium', file: 'feature.txt', line: '',
      text: LONG_TEXT,
    }]);

    const entry = statusJson().loose_ends.find((loose) => loose.key === 'finding:C-noline:F01');
    assert.ok(entry);
    assert.equal(entry.text, `medium feature.txt: ${LONG_TEXT.slice(0, 120)}`);
  });

  it('writes an empty list for a clean run and no loose end for a minor', () => {
    init();
    addCard('C-clean', 'feat/clean', join(root, 'wt-clean'));
    addCard('C-minor', 'feat/minor', join(root, 'wt-minor'));
    approve();

    const clean = pipeline('C-clean', CLEAN);
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(pipelineRecord('C-clean').findings_left, []);

    const minor = pipeline('C-minor', MINOR);
    assert.equal(minor.status, 0, minor.stderr);
    assert.deepEqual(pipelineRecord('C-minor').findings_left, [{
      id: 'F03', severity: 'minor', file: 'feature.txt', line: 3,
      text: 'a vague name',
    }]);
    assert.deepEqual(statusJson().loose_ends, []);
    assert.notEqual(nextJson().action.kind, 'triage_loose');
  });

  it('ignores findings of another repository and of a run before the workstream', () => {
    init();
    const repo = identity(repoDir);
    const finding = (id) => ({
      id, severity: 'medium', file: 'feature.txt', line: 1, text: `old ${id}`,
    });
    const logFile = join(atomicHome, 'delegate', 'runs.jsonl');
    mkdirSync(join(logFile, '..'), { recursive: true });
    writeFileSync(logFile, `${[
      { kind: 'pipeline', id: 'OLD', repo, at: '2000-01-01T00:00:00+00:00',
        outcome: 'reviewed', findings_left: [finding('F01')] },
      { kind: 'pipeline', id: 'OTHER', repo: 'other/repo', at: '2099-01-01T00:00:00+00:00',
        outcome: 'reviewed', findings_left: [finding('F02')] },
      { kind: 'pipeline', id: 'NEW', repo, at: '2099-01-01T00:00:00+00:00',
        outcome: 'reviewed', findings_left: [finding('F03')] },
    ].map((record) => JSON.stringify(record)).join('\n')}\n`);

    assert.deepEqual(statusJson().loose_ends.map((loose) => loose.key), ['finding:NEW:F03']);
  });

  it('keeps a finding written in the same second as the workstream and drops an older one', () => {
    init();
    const repo = identity(repoDir);
    setCreatedAt(repoDir, '2026-03-04T05:06:07.654321+00:00');
    const finding = (id) => ({
      id, severity: 'medium', file: 'feature.txt', line: 1, text: `text ${id}`,
    });
    appendLog([
      { kind: 'pipeline', id: 'SAME', repo, at: '2026-03-04T05:06:07+00:00',
        outcome: 'reviewed', findings_left: [finding('F01')] },
      { kind: 'pipeline', id: 'OLDER', repo, at: '2026-03-04T05:06:06+00:00',
        outcome: 'reviewed', findings_left: [finding('F02')] },
    ]);

    assert.deepEqual(statusJson().loose_ends.map((loose) => loose.key), ['finding:SAME:F01']);
  });

  it('records the repository of the verdict and omits it outside git', () => {
    const recorded = runDelegate(['record', '--id', 'X', '--gate-host', 'pass',
      '--delivered', 'yes', '--cwd', repoDir], baseEnv, repoDir);
    assert.equal(recorded.status, 0, recorded.stderr);
    const withRepo = readLogRecords(atomicHome).at(-1);
    assert.equal(withRepo.repo, identity(repoDir));

    const plain = join(root, 'plain');
    mkdirSync(plain);
    const outside = runDelegate(['record', '--id', 'Y', '--gate-host', 'pass',
      '--delivered', 'yes'], baseEnv, plain);
    assert.equal(outside.status, 0, outside.stderr);
    const withoutRepo = readLogRecords(atomicHome).at(-1);
    assert.equal(withoutRepo.id, 'Y');
    assert.ok(!Object.hasOwn(withoutRepo, 'repo'), JSON.stringify(withoutRepo));
  });

  it('keeps the major of a delegated review as a loose end that stops close until its triage', () => {
    init();
    const res = review('RV1', answers(MAJOR));
    assert.equal(res.status, 0, res.stderr);

    const records = readLogRecords(atomicHome);
    const repo = identity(repoDir);
    const run = records.find((record) => record.kind === 'run' && record.id === 'RV1');
    assert.equal(run.repo, repo);
    const record = records.find((entry) => entry.kind === 'review' && entry.id === 'RV1');
    assert.equal(record.repo, repo);
    assert.deepEqual(record.findings_left, [{
      id: 'F01', severity: 'major', file: 'feature.txt', line: 1, text: 'the flag is ignored',
    }]);

    assert.deepEqual(looseKeys(), ['finding:RV1:F01']);
    const refused = runDelegate(['workstream', 'close', '--workstream', 'WS'], baseEnv, repoDir);
    assert.equal(refused.status, 1, refused.stderr || refused.stdout);
    assert.match(refused.stderr + refused.stdout, /finding:RV1:F01/);

    ok(['triage', 'finding:RV1:F01', '--no-demand']);
    ok(['close', '--workstream', 'WS']);
  });

  it('keeps medium and unclassified findings of a review, and nothing for a clean or minor one', () => {
    init();
    assert.equal(review('RV-clean', answers(CLEAN)).status, 0);
    assert.equal(review('RV-minor', answers(MINOR)).status, 0);
    assert.deepEqual(looseKeys(), []);

    assert.equal(review('RV-medium', answers(MEDIUM)).status, 0);
    assert.equal(review('RV-odd', answers(UNCLASSIFIED)).status, 0);
    assert.deepEqual(looseKeys(), ['finding:RV-medium:F02', 'finding:RV-odd:R01']);
  });

  it('does not hide a finding of a second review behind the triage of the first with the same id', () => {
    init();
    assert.equal(review('RV1', answers(MAJOR)).status, 0);
    ok(['triage', 'finding:RV1:F01', '--no-demand']);
    assert.deepEqual(looseKeys(), []);

    assert.equal(review('RV1', answers(MAJOR)).status, 0);
    assert.deepEqual(looseKeys(), ['finding:RV1:R2-F01']);
  });

  it('leaves one loose end for a review nobody finished, closed by a later review of its id', () => {
    init();
    const pending = review('RV1', [LIMIT]);
    assert.equal(pending.status, 1, pending.stderr);
    const loose = statusJson().loose_ends;
    assert.equal(loose.length, 1, JSON.stringify(loose));
    assert.match(loose[0].key, /^review:RV1:/);
    assert.match(loose[0].text, /review_pending/);

    const later = { DELEGATE_NOW: new Date(Date.now() + 86400000).toISOString() };
    baseEnv = { ...baseEnv, ...later };
    const done = review('RV1', answers(CLEAN));
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual(looseKeys(), []);
  });

  it('lists a review with no reviewer once and drops reviews of another repository or before the workstream', () => {
    init();
    const none = review('RV-none', [], ['--author-family', 'openai']);
    assert.equal(none.status, 1, none.stderr);
    assert.equal(statusJson().loose_ends.length, 1);
    assert.match(looseKeys()[0], /^review:RV-none:/);

    const repo = identity(repoDir);
    const at = '2099-01-01T00:00:00+00:00';
    const finding = { id: 'F01', severity: 'major', file: 'a', line: 1, text: 'x' };
    const base = { kind: 'review', outcome: 'reviewed', findings_left: [finding] };
    appendLog([
      { ...base, id: 'OLD', repo, completed: '2000-01-01T00:00:00+00:00' },
      { ...base, id: 'OTHER', repo: 'other/repo', completed: at },
      { ...base, id: 'NOREPO', completed: at },
      { kind: 'review', outcome: 'empty_diff', id: 'EMPTY', repo, completed: at },
      { ...base, id: 'NEW', repo, completed: at },
    ]);
    assert.deepEqual(looseKeys(), ['finding:NEW:F01']);
  });

  it('keeps the loose end of an implementation run that only a review followed', () => {
    init();
    const repo = identity(repoDir);
    const started = '2099-01-01T00:00:00+00:00';
    appendLog([
      { kind: 'run', role: 'implement', id: 'C1', repo, started },
      { kind: 'run', role: 'review', id: 'C1', repo, started: '2099-01-01T00:01:00+00:00' },
      { kind: 'review', id: 'C1', repo, outcome: 'reviewed', findings_left: [],
        completed: '2099-01-01T00:02:00+00:00' },
    ]);
    assert.deepEqual(looseKeys(), [`run:C1:${started}`]);
  });

  it('is not closed by a review of another repository, or of none, under the same id', () => {
    init();
    const repo = identity(repoDir);
    const started = '2099-01-01T00:00:00+00:00';
    const pending = '2099-01-01T00:01:00+00:00';
    const mine = [
      { kind: 'review', id: 'RV1', repo, outcome: 'review_pending', completed: pending },
      { kind: 'run', role: 'review', id: 'RV2', repo, started },
    ];
    const elsewhere = { kind: 'review', outcome: 'reviewed', findings_left: [], completed: '2099-01-01T00:02:00+00:00' };
    for (const other of [{ repo: 'other/repo' }, {}]) {
      appendLog([...mine, { ...elsewhere, ...other, id: 'RV1' }, { ...elsewhere, ...other, id: 'RV2' }]);
      assert.deepEqual(looseKeys(), [`review:RV1:${pending}`, `run:RV2:${started}`]);
    }
  });

  it('keeps the findings of a pipeline apart from those of an earlier review of its id', () => {
    init();
    const repo = identity(repoDir);
    const left = (id, file) => ({ id, severity: 'major', file, line: 1, text: 'x' });
    const review1 = { kind: 'review', id: 'C1', repo, outcome: 'reviewed',
      completed: '2099-01-01T00:00:00+00:00', findings_left: [left('F01', 'a')] };
    const piped = { kind: 'pipeline', id: 'C1', repo, review_rounds: 2, at: '2099-01-01T00:01:00+00:00',
      findings_left: [left('F01', 'b'), left('R2-F01', 'c')] };
    appendLog([review1, piped, { ...review1, findings_left: [left('F01', 'd')] }]);
    const found = statusJson().loose_ends.map((loose) => `${loose.key} ${loose.text.split(' ')[1]}`);
    assert.deepEqual(found, ['finding:C1:F01 a:1', 'finding:C1:R2-F01 b:1',
      'finding:C1:R3-F01 c:1', 'finding:C1:R4-F01 d:1']);

    // With no review before it, a pipeline keeps the ids its summary shows.
    appendLog([piped]);
    assert.deepEqual(looseKeys(), ['finding:C1:F01', 'finding:C1:R2-F01']);
  });

  it('is neither closed nor renumbered by a review asked for in another workstream', () => {
    init();
    const base = { kind: 'review', repo: identity(repoDir) };
    const finding = { id: 'F01', severity: 'major', file: 'a', line: 1, text: 'x' };
    const at = (minute) => `2099-01-01T00:0${minute}:00+00:00`;
    const pending = { ...base, id: 'RV1', outcome: 'review_pending' };
    appendLog([
      { ...pending, workstream: 'WS', completed: at(1) },
      { ...pending, workstream: 'OTHER', completed: at(2) },
      { ...base, id: 'RV1', workstream: 'OTHER', outcome: 'reviewed', findings_left: [finding], completed: at(3) },
      { ...base, id: 'RV2', workstream: 'OTHER', outcome: 'reviewed', findings_left: [finding], completed: at(4) },
      { ...base, id: 'RV2', workstream: 'WS', outcome: 'reviewed', findings_left: [finding], completed: at(5) },
      // Asked for outside a workstream: any later review of its id closes it.
      { ...pending, id: 'RV3', completed: at(6) },
      { ...base, id: 'RV3', workstream: 'OTHER', outcome: 'reviewed', findings_left: [], completed: at(7) },
    ]);
    assert.deepEqual(looseKeys(), ['finding:RV2:F01', `review:RV1:${at(1)}`]);
  });
});

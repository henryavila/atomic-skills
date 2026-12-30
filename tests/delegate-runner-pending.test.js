import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync, execFileSync, spawn } from 'node:child_process';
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
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT,
  DELEGATE_PY,
  PYTHON3,
  git,
  initGitRepo,
  makeFakeBin,
  runDelegate,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

const RUBRIC = readFileSync(join(REPO_ROOT, 'skills/shared/delegate-assets/severity-rubric.md'), 'utf8');
// The section every review prompt carries immediately before the rubric; its
// exact text is pinned in tests/delegate-runner-severity-run.test.js.
const REVIEW_CHECKS = execFileSync(PYTHON3, ['-c', 'import sys; sys.path.insert(0, sys.argv[1]); '
  + 'from delegate_lib.config import REVIEW_CHECKS; sys.stdout.write(REVIEW_CHECKS)',
  join(REPO_ROOT, 'skills/shared/delegate-assets')], { encoding: 'utf8' });

describe('delegate.py pending reviews', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let fakeBin;
  let fakePaths;
  let cardPath;
  let reviewCardPath;
  let seqDir;
  let argvFile;
  let stdinFile;
  let outDir;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const fakes = makeFakeBin(root);
    fakeBin = fakes.binDir;
    fakePaths = fakes.paths;

    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task CARD-1\nImplement feature X.\n');

    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(
      reviewCardPath,
      '# Review CARD-1\nReview the diff `git diff {{DIFF_RANGE}}`\nTOTAL major=0 medium=0 minor=0\n',
    );

    seqDir = join(root, 'seq');
    mkdirSync(seqDir, { recursive: true });

    argvFile = join(root, 'captured.argv.json');
    stdinFile = join(root, 'captured.stdin.txt');

    baseEnv = {
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      FAKE_ARGV_FILE: argvFile,
      FAKE_STDIN_FILE: stdinFile,
      FAKE_STDOUT: 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n',
      FAKE_LAST_MESSAGE: 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const LIMIT = { FAKE_EXIT: '1', FAKE_STDERR: 'ERROR: usage limit reached. Resets in 2h0m0s.\n' };
  // A medium opens no fix round, so these pipelines end at the review.
  const REVIEW = 'R01 | medium | feature.txt:1 | bug | test | fix it\nTOTAL major=0 medium=1 minor=0\n';
  const OK = { FAKE_STDOUT: REVIEW, FAKE_LAST_MESSAGE: REVIEW };

  function pipelineArgs(extra = []) {
    return ['pipeline', '--id', 'P1', '--task', 'pending case', '--role', 'implement',
      '--cwd', repoDir, '--card', cardPath, '--route', 'flash', '--gate', 'true',
      '--review-card', reviewCardPath, '--review-route', 'codex-review,agy-review',
      '--out', outDir, '--confirmed', ...extra];
  }
  function steps(configs) {
    rmSync(seqDir, { recursive: true, force: true });
    mkdirSync(seqDir, { recursive: true });
    configs.forEach((cfg, i) => writeFileSync(join(seqDir, `step_${i}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: seqDir, DELEGATE_CODEX_MODEL: undefined };
  }
  function pendingFile() { return join(atomicHome, 'delegate', 'pending', 'repo', 'P1.json'); }
  function summary() { return readFileSync(join(outDir, 'P1.summary.md'), 'utf8'); }
  function leavePending() {
    const res = runDelegate(pipelineArgs(), steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT, LIMIT]));
    assert.equal(res.status, 1, res.stderr);
    return res;
  }

  it('a review route exhausted by provider limits ends review_pending and writes what is left', () => {
    const base = git(repoDir, 'rev-parse', 'HEAD');
    leavePending();
    const pipeRec = readLogRecords(atomicHome).at(-1);
    assert.equal(pipeRec.outcome, 'review_pending');
    assert.equal(pipeRec.failed_step, 'review');
    assert.equal(pipeRec.pending, pendingFile());
    const pending = JSON.parse(readFileSync(pendingFile(), 'utf8'));
    assert.equal(pending.id, 'P1');
    assert.equal(pending.cwd, repoDir);
    assert.equal(pending.base, base);
    assert.equal(pending.head, git(repoDir, 'rev-parse', 'HEAD'));
    assert.equal(pending.executor_profile, 'flash');
    assert.deepEqual(pending.review_route, ['codex-review', 'agy-review']);
    assert.ok(existsSync(pending.review_card));
    assert.deepEqual(pending.attachments, [cardPath]);
    assert.match(summary(),
      /review pending: codex-review \(provider_limit\), agy-review \(provider_limit\)/);
    assert.doesNotMatch(summary(), /every reviewer was out of quota or had no free slot/);
    assert.match(summary(), /review-pending --id P1 --confirmed/);
  });

  it('a reviewer that fails for another reason still ends no_reviewer and leaves nothing pending', () => {
    const res = runDelegate(pipelineArgs(['--review-route', 'codex-review']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, { FAKE_EXIT: '1', FAKE_STDERR: 'boom\n' }]));
    assert.equal(res.status, 1, res.stderr);
    assert.equal(readLogRecords(atomicHome).at(-1).outcome, 'no_reviewer');
    assert.equal(existsSync(pendingFile()), false);
  });

  it('review-pending lists what is pending, and status counts it', () => {
    let res = runDelegate(['review-pending'], baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), 'no pending reviews');
    leavePending();
    res = runDelegate(['review-pending'], baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^P1 \| repo \| written by flash \| since \S+ \| first back: (codex|agy)-review at \S+$/m);
    const status = runDelegate(['status'], baseEnv);
    assert.match(status.stdout, /^pending reviews: 1 \(list them with review-pending\)$/m);
  });

  it('review-pending says when the route holds only the executor family', () => {
    leavePending();
    const pending = JSON.parse(readFileSync(pendingFile(), 'utf8'));
    pending.review_route = ['flash-review'];
    writeFileSync(pendingFile(), JSON.stringify(pending));
    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'], baseEnv);
    assert.notEqual(res.status, 0, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.outcome, 'no_reviewer');
    assert.match(rec.error, /^no reviewer of another family in the route \(flash-review\)$/);
  });

  it('review-pending names a not-offered --reviewer outside the stored route', () => {
    leavePending();
    const pending = JSON.parse(readFileSync(pendingFile(), 'utf8'));
    pending.review_route = ['flash-review'];
    writeFileSync(pendingFile(), JSON.stringify(pending));
    const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('delegate', sys.argv[1])
sys.path.insert(0, str(__import__('pathlib').Path(spec.origin).parent))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)
a = type('A', (), {})()
a.id, a.project, a.confirmed = 'P1', None, True
a.reviewer, a.allow_claude_review, a.review_timeout, a.wait = 'agy-argon-review', False, None, 0
a.drop, a.reason = None, None
try:
    d.cmd_review_pending(a)
except SystemExit as exc:
    code = exc.code
else:
    code = None
rec = json.loads(d.LOG.read_text().splitlines()[-1])
print(json.dumps({'code': code, 'outcome': rec.get('outcome'), 'error': rec.get('error')}))
`;
    const res = spawnSync(PYTHON3, ['-B', '-c', script, DELEGATE_PY], {
      env: {
        ...process.env, ...baseEnv,
        FAKE_AGY_MODELS: 'Fetching available models...\ngemini-4-hydrogen-high\tlabel\n',
      },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const result = JSON.parse(res.stdout.trim().split('\n').at(-1));
    assert.equal(result.code, 1);
    assert.equal(result.outcome, 'review_pending');
    assert.equal(result.error, 'reviewers of another family not offered: agy-argon-review');
  });

  it('review-pending drops a not-offered reviewer from Hy4 flash, Savant and Haiku routes', () => {
    // The route of a pending review after the catalogue: the dropped profile is
    // recorded, the others keep the order of their availability, and the cheap
    // Claude reviewer stays last.
    const script = `
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location('delegate', sys.argv[1])
sys.path.insert(0, str(__import__('pathlib').Path(spec.origin).parent))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)
import delegate_lib.pending_review as pr
def entry(found=True, cooling=None, offered=True):
    return {'found': found, 'cooling_until': cooling, 'offered': offered, 'executor': 'x'}
avail = {name: entry() for name in pr.MODELS}
avail['agy-argon-review'] = entry(offered=False)
avail['savant-review'] = entry(cooling='2099-01-01T00:00:00+00:00')
pr.availability = lambda: avail
pr.check_claude_login = lambda: None
a = types.SimpleNamespace(reviewer=None, allow_claude_review=True)
out = {}
for family, route in (
        ('deepseek', ['hy4-flash-review', 'savant-review', 'agy-argon-review', 'agy-review',
                      'claude-haiku-review']),
        ('tencent', ['claude-haiku-review', 'flash-review', 'savant-review', 'agy-argon-review'])):
    ctx = types.SimpleNamespace(p={'review_route': route, 'host': None}, executor_family=family)
    out[family] = {'route': pr.pending_route(a, ctx),
                   'dropped': [e['profile'] for e in ctx.skipped_not_offered]}
print(json.dumps(out))
`;
    const res = spawnSync(PYTHON3, ['-B', '-c', script, DELEGATE_PY], {
      env: { ...process.env, ...baseEnv }, encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim().split('\n').at(-1));
    assert.deepEqual(out.deepseek, {
      route: ['hy4-flash-review', 'agy-review', 'savant-review', 'claude-haiku-review'],
      dropped: ['agy-argon-review'],
    });
    assert.deepEqual(out.tencent, {
      route: ['flash-review', 'savant-review', 'claude-haiku-review'],
      dropped: ['agy-argon-review'],
    });
  });

  it('a flaky gate stays flaky, and the record names its worktree, after review-pending (L4-REV F05, F09)', () => {
    const runs = join(root, 'gate-runs.txt');
    const flaky = `n=$(cat ${runs} 2>/dev/null | wc -l); echo ran >> ${runs}; test "$n" -ge 1`;
    const res = runDelegate(pipelineArgs(['--gate', flaky]),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT, LIMIT]));
    assert.equal(res.status, 1, res.stderr);
    assert.equal(readLogRecords(atomicHome).at(-1).gate_flaky, true);
    const done = runDelegate(['review-pending', '--id', 'P1', '--confirmed'], steps([OK]));
    assert.equal(done.status, 0, done.stderr);
    const recs = readLogRecords(atomicHome);
    const pipeRec = recs.at(-1);
    assert.equal(pipeRec.resumed_from, 'review_pending');
    assert.equal(pipeRec.gate_flaky, true);
    assert.equal(pipeRec.gate_first_run.exit, 1);
    assert.equal(pipeRec.cwd, repoDir);
    assert.equal(recs.filter((r) => r.kind === 'verdict').at(-1).gate_flaky, true);
    assert.match(summary(), /^- gate flaky: failed with exit 1 /m);
  });

  it('review-pending finishes the review, records it and removes the pending file', () => {
    leavePending();
    const before = readLogRecords(atomicHome).length;
    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'], steps([LIMIT, OK]));
    assert.equal(res.status, 0, res.stderr);
    const recs = readLogRecords(atomicHome).slice(before);
    assert.deepEqual(recs.map(r => r.kind), ['run', 'run', 'verdict', 'pipeline']);
    assert.equal(recs[0].failure, 'provider_limit');
    assert.equal(recs[0].pipeline_step, 4);
    assert.equal(recs[1].failure, 'none');
    assert.equal(recs[1].role, 'review');
    assert.equal(recs[1].pipeline_step, 5);
    assert.equal(recs[1].attempt, 1);
    assert.match(recs[1].stdout, /P1\.step5\.out\.md$/);
    assert.ok(existsSync(recs[1].stdout));
    const pipeRec = recs[3];
    assert.equal(pipeRec.outcome, 'reviewed');
    assert.equal(pipeRec.resumed_from, 'review_pending');
    assert.equal(pipeRec.executor_profile, 'flash');
    assert.ok(['codex-review', 'agy-review'].includes(pipeRec.reviewer_profile));
    assert.deepEqual(pipeRec.findings, { major: 0, medium: 1, minor: 0 });
    assert.deepEqual(pipeRec.findings_left, [{
      id: 'R01', severity: 'medium', file: 'feature.txt', line: 1,
      text: 'bug | test | fix it',
    }]);
    assert.equal(existsSync(pendingFile()), false);
    assert.match(summary(), /^# Pipeline P1: pending case — reviewed/);
    assert.match(summary(), /R01 \| medium/);
    assert.equal(res.stdout.trim(), summary().trim());
    // The reviewer got the diff of the gated work and the author's card.
    const stdin = readFileSync(join(seqDir, 'stdin_1.txt'), 'utf8');
    assert.match(stdin, /feature\.txt/);
    assert.match(stdin, /Implement feature X/);
  });

  it('gives the resumed review the checks section and the summary the reviewer ran line', () => {
    leavePending();
    const answer = 'RAN | npm run test:delegate | exit 0, 231 tests pass\n' + REVIEW;
    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'],
      steps([LIMIT, { FAKE_STDOUT: answer, FAKE_LAST_MESSAGE: answer }]));
    assert.equal(res.status, 0, res.stderr);
    const reviewRun = readLogRecords(atomicHome)
      .filter((rec) => rec.kind === 'run' && rec.role === 'review').at(-1);
    assert.equal(reviewRun.failure, 'none');
    assert.deepEqual(reviewRun.review_ran, ['npm run test:delegate']);
    const prompt = readFileSync(reviewRun.prompt, 'utf8');
    assert.equal(prompt.split(REVIEW_CHECKS).length - 1, 1, 'the section appears once');
    assert.ok(prompt.trimEnd().endsWith(`${REVIEW_CHECKS}\n${RUBRIC.trimEnd()}`),
      'nothing sits between the checks section and the rubric');
    assert.match(summary(), /^- reviewer ran: 1 command$/m);
  });

  it('review-pending keeps the file when the reviewers are still out', () => {
    leavePending();
    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'], steps([LIMIT, LIMIT]));
    assert.equal(res.status, 1, res.stderr);
    assert.ok(existsSync(pendingFile()));
    assert.equal(readLogRecords(atomicHome).at(-1).outcome, 'review_pending');
    assert.match(res.stdout, /still pending/);
  });

  it('review-pending refuses a worktree that moved since the gate and launches nothing', () => {
    leavePending();
    writeFileSync(join(repoDir, 'later.txt'), 'x\n');
    const before = readLogRecords(atomicHome).length;
    let res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'], steps([OK]));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /worktree changed since the gate/);
    git(repoDir, 'add', 'later.txt');
    git(repoDir, 'commit', '-m', 'later');
    res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'], steps([OK]));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /worktree changed since the gate/);
    assert.equal(readLogRecords(atomicHome).length, before);
    assert.ok(existsSync(pendingFile()));
  });

  it('a pipeline records its milestone and repository on every run and on its own record', () => {
    git(repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
    const res = runDelegate(pipelineArgs(['--milestone', 'M4']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT, OK]));
    assert.equal(res.status, 0, res.stderr);
    const recs = readLogRecords(atomicHome);
    assert.deepEqual(recs.map(r => [r.kind, r.role || null]),
      [['run', 'implement'], ['run', 'review'], ['run', 'review'], ['verdict', null], ['pipeline', null]]);
    for (const rec of recs) {
      assert.equal(rec.milestone, 'M4', JSON.stringify(rec));
      assert.equal(rec.repo, 'acme/widgets', JSON.stringify(rec));
    }
    const plain = runDelegate(pipelineArgs(['--id', 'P2']), steps([{ FAKE_COMMIT_FILE: 'more.txt' }, OK]));
    assert.equal(plain.status, 0, plain.stderr);
    for (const rec of readLogRecords(atomicHome).slice(recs.length)) {
      assert.equal(rec.milestone, null, JSON.stringify(rec));
      assert.equal(rec.repo, 'acme/widgets', JSON.stringify(rec));
    }
  });

  it('a pipeline refuses an invalid --milestone with exit 2 and launches and logs nothing', () => {
    const res = runDelegate(pipelineArgs(['--milestone', 'not valid']), steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, OK]));
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /milestone/);
    assert.equal(existsSync(join(atomicHome, 'delegate', 'runs.jsonl')), false);
    assert.equal(existsSync(join(seqDir, 'count')), false);
    assert.equal(existsSync(outDir), false);
  });

  it('review-pending keeps the milestone of the pending task', () => {
    const left = runDelegate(pipelineArgs(['--milestone', 'M5']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT, LIMIT]));
    assert.equal(left.status, 1, left.stderr);
    assert.equal(JSON.parse(readFileSync(pendingFile(), 'utf8')).milestone, 'M5');
    const before = readLogRecords(atomicHome).length;
    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'], steps([LIMIT, OK]));
    assert.equal(res.status, 0, res.stderr);
    const recs = readLogRecords(atomicHome).slice(before);
    assert.deepEqual(recs.map(r => r.kind), ['run', 'run', 'verdict', 'pipeline']);
    for (const rec of recs) {
      assert.equal(rec.milestone, 'M5', JSON.stringify(rec));
      assert.equal(rec.repo, 'repo', JSON.stringify(rec));
    }
  });

  it('review-pending of a task left by a runner that knew no milestone records null', () => {
    leavePending();
    const pending = JSON.parse(readFileSync(pendingFile(), 'utf8'));
    delete pending.milestone;
    writeFileSync(pendingFile(), JSON.stringify(pending));
    const before = readLogRecords(atomicHome).length;
    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'], steps([OK]));
    assert.equal(res.status, 0, res.stderr);
    for (const rec of readLogRecords(atomicHome).slice(before)) {
      assert.equal(rec.milestone, null, JSON.stringify(rec));
    }
  });

  it('review-pending keeps the scope rules of the pending task for its fix round', () => {
    mkdirSync(join(repoDir, 'src'), { recursive: true });
    mkdirSync(join(repoDir, 'docs'), { recursive: true });
    const major = 'RAN | node --test x.test.js | exit 1, the flag is ignored\n'
      + 'F01 | a.js:1 | origin=diff | dup=none | card=none | kind=behaviour | '
      + 'reach=normal | proof=shown | the flag is ignored | ran the cli: no effect\nFINDINGS 1\n';
    const left = runDelegate(
      pipelineArgs(['--files', 'src/*', '--files', 'docs/*', '--forbidden-path', 'docs/*']),
      steps([{ FAKE_COMMIT_FILE: 'src/a.js' }, LIMIT, LIMIT]));
    assert.equal(left.status, 1, left.stderr);
    const pending = JSON.parse(readFileSync(pendingFile(), 'utf8'));
    assert.deepEqual(pending.files, ['src/*', 'docs/*']);
    assert.deepEqual(pending.forbidden_path, ['docs/*']);

    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'],
      steps([{ FAKE_STDOUT: major, FAKE_LAST_MESSAGE: major },
        { FAKE_COMMIT_FILE: 'docs/b.md' }]));
    assert.equal(res.status, 1, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.outcome, 'scope_violation');
    assert.equal(rec.fix_round.state, 'scope_violation');
    assert.deepEqual(rec.scope.forbidden, ['docs/b.md']);
    assert.equal(existsSync(join(outDir, 'P1.fix-gate.log')), false);
    assert.match(summary(), /^- final: not delivered \(scope_violation\)$/m);
    assert.match(summary(), /^- scope: forbidden files changed: docs\/b\.md$/m);
  });

  it('review-pending of work outside the card ends scope_violation with the findings', () => {
    mkdirSync(join(repoDir, 'docs'), { recursive: true });
    const major = 'RAN | node --test x.test.js | exit 1, the flag is ignored\n'
      + 'F01 | a.js:1 | origin=diff | dup=none | card=none | kind=behaviour | '
      + 'reach=normal | proof=shown | the flag is ignored | ran the cli: no effect\nFINDINGS 1\n';
    const left = runDelegate(pipelineArgs(['--files', 'src/*']),
      steps([{ FAKE_COMMIT_FILE: 'docs/b.md' }, LIMIT, LIMIT]));
    assert.equal(left.status, 1, left.stderr);
    assert.equal(readLogRecords(atomicHome).at(-1).outcome, 'review_pending');
    assert.match(summary(), /^- scope: files outside the card: docs\/b\.md$/m);

    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'],
      steps([{ FAKE_STDOUT: major, FAKE_LAST_MESSAGE: major }]));
    assert.equal(res.status, 1, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.outcome, 'scope_violation');
    assert.equal(rec.failed_step, 'scope');
    assert.equal(rec.fix_round, undefined);
    assert.equal(rec.findings.major, 1);
    assert.equal(readLogRecords(atomicHome).filter((r) => r.kind === 'verdict').at(-1).delivered, 'no');
  });

  it('review-pending needs --confirmed and a known id', () => {
    leavePending();
    let res = runDelegate(['review-pending', '--id', 'P1'], baseEnv);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--confirmed required/);
    res = runDelegate(['review-pending', '--id', 'NOPE', '--confirmed'], baseEnv);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /no pending review for NOPE/);
  });

  it('a review that writes ends no_reviewer and drops the pending file', () => {
    leavePending();
    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'],
      steps([{ ...OK, FAKE_TOUCH_FILE: 'written-by-reviewer.txt' }]));
    assert.equal(res.status, 1, res.stderr);
    assert.equal(readLogRecords(atomicHome).at(-1).outcome, 'no_reviewer');
    assert.equal(existsSync(pendingFile()), false);
  });

  it('review-pending --drop removes the pending review and logs why, launching nothing', () => {
    leavePending();
    const runsBefore = readLogRecords(atomicHome).filter((r) => r.kind === 'run').length;
    const res = runDelegate(['review-pending', '--drop', 'P1', '--reason', 'superseded  by\nP2'], baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), 'dropped the pending review of P1 (repo): superseded by P2');
    assert.equal(existsSync(pendingFile()), false);
    const recs = readLogRecords(atomicHome);
    assert.equal(recs.filter((r) => r.kind === 'run').length, runsBefore, 'no reviewer ran');
    const dropped = recs.at(-1);
    assert.equal(dropped.kind, 'pending_dropped');
    assert.equal(dropped.id, 'P1');
    assert.equal(dropped.project, 'repo');
    assert.equal(dropped.reason, 'superseded by P2');
    assert.equal(dropped.executor_profile, 'flash');
    assert.deepEqual(dropped.review_route, ['codex-review', 'agy-review']);
    assert.equal(dropped.file, pendingFile());
    assert.equal(runDelegate(['review-pending'], baseEnv).stdout.trim(), 'no pending reviews');
  });

  it('review-pending --drop needs a reason and a known id, and does not go with --id', () => {
    leavePending();
    const cases = [
      [['--drop', 'P1'], /--drop needs --reason/],
      [['--drop', 'P1', '--reason', '   '], /--drop needs --reason/],
      [['--drop', 'NOPE', '--reason', 'gone'], /no pending review for NOPE/],
      [['--drop', 'P1', '--id', 'P1', '--reason', 'gone'], /--drop and --id do not go together/],
      [['--reason', 'gone'], /--reason goes with --drop/],
      [['--reason', ''], /--reason goes with --drop/],
    ];
    for (const [extra, message] of cases) {
      const res = runDelegate(['review-pending', ...extra], baseEnv);
      assert.equal(res.status, 2, `${extra.join(' ')}: ${res.stdout}`);
      assert.match(res.stderr, message);
    }
    assert.equal(existsSync(pendingFile()), true, 'the pending review is still there');
  });
});

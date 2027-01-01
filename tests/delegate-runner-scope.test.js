import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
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
  REPO_ROOT,
  PYTHON3,
  git,
  initGitRepo,
  makeFakeBin,
  runDelegate,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

// The runner owns the card's file rules: after the commit step it reads
// `git diff --name-only <base>..HEAD` and refuses a changed file that matches
// no `--files` pattern, or one that matches a `--forbidden-path`.
const CLEAN = 'RAN | node --test x.test.js | exit 0\nRead the diff and ran the tests; nothing wrong.\nFINDINGS 0\n';
const MAJOR_LINE = 'F01 | a.js:1 | origin=diff | dup=none | card=none | kind=behaviour | reach=normal | proof=shown | the flag is ignored | ran the cli: no effect';
const WITH_MAJOR = ['RAN | node --test x.test.js | exit 1, the flag is ignored', MAJOR_LINE, 'FINDINGS 1'].join('\n') + '\n';

describe('delegate.py pipeline scope check', () => {
  let root;
  let atomicHome;
  let repoDir;
  let outDir;
  let cardPath;
  let reviewCardPath;
  let seqDir;
  let gateRuns;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-scope-')));
    atomicHome = join(root, 'atomic-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    seqDir = join(root, 'seq');
    for (const dir of [atomicHome, join(root, 'empty-home'), repoDir, seqDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    for (const dir of ['src', 'docs']) mkdirSync(join(repoDir, dir), { recursive: true });
    const { binDir } = makeFakeBin(root);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task CARD-1\nImplement feature X in src/a.js.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath, '# Review CARD-1\nReview the diff below against the attached card.\n');
    gateRuns = join(root, 'gate-runs.txt');
    baseEnv = {
      PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'empty-home'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_CODEX_MODEL: undefined,
      FAKE_STDOUT: CLEAN,
      FAKE_LAST_MESSAGE: CLEAN,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function pipelineArgs(extra = []) {
    return ['pipeline', '--id', 'F1', '--task', 'scope case', '--role', 'implement',
      '--cwd', repoDir, '--card', cardPath, '--route', 'flash', '--gate', `echo ran >> ${gateRuns}`,
      '--review-card', reviewCardPath, '--review-route', 'codex-review',
      '--out', outDir, '--confirmed', ...extra];
  }
  function review(text) { return { FAKE_STDOUT: text, FAKE_LAST_MESSAGE: text }; }
  function steps(configs) {
    rmSync(seqDir, { recursive: true, force: true });
    mkdirSync(seqDir, { recursive: true });
    configs.forEach((cfg, i) => writeFileSync(join(seqDir, `step_${i}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: seqDir };
  }
  function summary() { return readFileSync(join(outDir, 'F1.summary.md'), 'utf8'); }
  function records() { return readLogRecords(atomicHome); }
  function runs() { return records().filter((r) => r.kind === 'run'); }
  function pipeRec() { return records().filter((r) => r.kind === 'pipeline').at(-1); }
  function verdicts() { return records().filter((r) => r.kind === 'verdict'); }
  function gateCount() { return existsSync(gateRuns) ? readFileSync(gateRuns, 'utf8').trim().split('\n').length : 0; }

  it('lets the gate and the review run when every changed file matches --files', () => {
    const res = runDelegate(pipelineArgs(['--files', 'src/*']),
      steps([{ FAKE_COMMIT_FILE: 'src/a.js' }, review(CLEAN)]));
    assert.equal(res.status, 0, res.stderr);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'reviewed');
    assert.deepEqual(rec.scope.outside, []);
    assert.deepEqual(rec.scope.files, ['src/*']);
    assert.deepEqual(runs().map((r) => r.role), ['implement', 'review']);
    assert.equal(gateCount(), 1);
    assert.equal(verdicts()[0].delivered, 'yes');
  });

  it('still runs the gate and the review for a file outside --files, and ends scope_violation', () => {
    const res = runDelegate(pipelineArgs(['--files', 'src/*']),
      steps([{ FAKE_TOUCH_FILE: 'docs/b.md', FAKE_COMMIT_FILE: 'src/a.js' }, review(CLEAN)]));
    assert.equal(res.status, 1, res.stderr);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'scope_violation');
    assert.deepEqual(rec.scope.outside, ['docs/b.md']);
    assert.deepEqual(rec.scope.forbidden, []);
    assert.equal(rec.failed_step, 'scope');
    assert.equal(rec.gate_exit, 0);
    assert.equal(rec.reviewer_profile, 'codex-review');
    assert.equal(gateCount(), 1);
    assert.deepEqual(runs().map((r) => r.role), ['implement', 'review']);
    assert.equal(verdicts()[0].delivered, 'no');
    assert.equal(verdicts()[0].gate_host, 'pass');
    assert.match(summary(), /^- final: not delivered \(scope_violation\)$/m);
    assert.match(summary(), /^- scope: files outside the card: docs\/b\.md$/m);
    assert.match(summary(), /^- gate: .* \| exit 0 \|/m);
  });

  it('keeps the majors of an out-of-scope run and opens no fix round', () => {
    const res = runDelegate(pipelineArgs(['--files', 'src/*']),
      steps([{ FAKE_COMMIT_FILE: 'docs/b.md' }, review(WITH_MAJOR)]));
    assert.equal(res.status, 1, res.stderr);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'scope_violation');
    assert.equal(rec.findings.major, 1);
    assert.deepEqual(rec.findings_left.map((f) => f.severity), ['major']);
    assert.deepEqual(runs().map((r) => r.role), ['implement', 'review']);
    assert.match(summary(), /F01/);
    assert.match(summary(), /^TOTAL major=1 medium=0 minor=0$/m);
  });

  it('names a failed gate as gate_failed and still lists the files outside the card', () => {
    const args = pipelineArgs(['--files', 'src/*', '--gate-retries', '0']);
    args[args.indexOf('--gate') + 1] = 'false';
    const res = runDelegate(args, steps([{ FAKE_COMMIT_FILE: 'docs/b.md' }]));
    assert.equal(res.status, 1, res.stderr);
    assert.equal(pipeRec().outcome, 'gate_failed');
    assert.match(summary(), /^- scope: files outside the card: docs\/b\.md$/m);
  });

  it('never passes an out-of-scope run no reviewer could read for a partial delivery', () => {
    const res = runDelegate(pipelineArgs(['--files', 'src/*']),
      steps([{ FAKE_COMMIT_FILE: 'docs/b.md' }, { FAKE_EXIT: '1' }]));
    assert.equal(res.status, 1, res.stderr);
    assert.equal(pipeRec().outcome, 'scope_violation');
    assert.equal(verdicts()[0].delivered, 'no');
  });

  it('takes several patterns with commas and a file name with an accent', () => {
    const res = runDelegate(pipelineArgs(['--files', 'src/*, docs/ação.md', '--forbidden-path', 'a.txt,b.txt']),
      steps([{ FAKE_TOUCH_FILE: 'docs/ação.md', FAKE_COMMIT_FILE: 'src/a.js' }, review(CLEAN)]));
    assert.equal(res.status, 0, res.stderr);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'reviewed');
    assert.deepEqual(rec.scope.files, ['src/*', 'docs/ação.md']);
    assert.deepEqual(rec.scope.forbidden_paths, ['a.txt', 'b.txt']);
  });

  it('ends scope_violation for a changed file that matches --forbidden-path', () => {
    const res = runDelegate(pipelineArgs(['--files', 'src/*', '--forbidden-path', 'src/a.js']),
      steps([{ FAKE_COMMIT_FILE: 'src/a.js' }, review(CLEAN)]));
    assert.equal(res.status, 1, res.stderr);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'scope_violation');
    assert.deepEqual(rec.scope.forbidden, ['src/a.js']);
    assert.deepEqual(rec.scope.forbidden_paths, ['src/a.js']);
    assert.equal(gateCount(), 0);
  });

  it('records no scope key when neither option is given', () => {
    const res = runDelegate(pipelineArgs(),
      steps([{ FAKE_COMMIT_FILE: 'src/a.js' }, review(CLEAN)]));
    assert.equal(res.status, 0, res.stderr);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'reviewed');
    assert.equal('scope' in rec, false);
  });

  it('ends the fix round with scope_violation and runs no fix gate', () => {
    const res = runDelegate(pipelineArgs(['--files', 'src/*', '--forbidden-path', 'docs/*']),
      steps([
        { FAKE_COMMIT_FILE: 'src/a.js' },
        review(WITH_MAJOR),
        { FAKE_COMMIT_FILE: 'docs/b.md' },
        review(CLEAN),
      ]));
    assert.equal(res.status, 1, res.stderr);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'scope_violation');
    assert.equal(rec.fix_round.state, 'scope_violation');
    assert.deepEqual(rec.scope.forbidden, ['docs/b.md']);
    assert.equal(gateCount(), 1);
    assert.deepEqual(runs().map((r) => r.role), ['implement', 'review', 'fix']);
    assert.match(summary(), /^- final: not delivered \(scope_violation\)$/m);
  });

  it('lists a deleted file in scope_violations', () => {
    writeFileSync(join(repoDir, 'gone.txt'), 'remove me\n');
    git(repoDir, 'add', 'gone.txt');
    git(repoDir, 'commit', '-m', 'add gone.txt');
    const base = git(repoDir, 'rev-parse', 'HEAD');
    rmSync(join(repoDir, 'gone.txt'));
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-m', 'delete gone.txt');
    const script = 'import json, sys; sys.path.insert(0, sys.argv[1]); '
      + 'from delegate_lib.scope import scope_violations; '
      + 'print(json.dumps(scope_violations(sys.argv[2], sys.argv[3], [], [])))';
    const out = execFileSync(PYTHON3, ['-c', script,
      join(REPO_ROOT, 'skills/shared/delegate-assets'), repoDir, base], { encoding: 'utf8' });
    const result = JSON.parse(out);
    assert.deepEqual(result.changed, ['gone.txt']);
    assert.deepEqual(result.outside, []);
    assert.deepEqual(result.forbidden, []);
  });
});

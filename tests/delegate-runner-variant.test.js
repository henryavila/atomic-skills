import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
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
  DELEGATE_PY,
  PYTHON3,
  git,
  initGitRepo,
  makeFakeBin,
  readLogRecords,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

// Muse Spark never runs below `high`: a review runs at `xhigh`, every other
// role at `high`. OpenCode takes the level as a model variant, so the bare
// model name stays in the record and only the argv carries `#<level>`.
const MUSE = 'opencode-go/muse-spark-1.3-contributor';
const FLASH = 'opencode-go/deepseek-v4.1-flash';
const CLEAN = 'Reviewed the work; no findings.\nFINDINGS 0\n';
// A Muse reviewer of family `meta` gets the measured method before the diff;
// every other family gets the plain card.
const METHOD_FIRST = [
  '## Method — follow it in this order and write each step in the report',
  '',
  '1. INVENTORY: every function, handler, command or script block the diff adds or changes, one per line with `file:line`, and its callers (open the files; do not rely on the diff alone).',
  '2. CONTRACT: for each item, the sentence of the card it implements, quoted.',
  '3. HOSTILE CASES: for each item, at least three concrete cases taken from: a dependency fails or returns its unusual value; two calls interleave or an event arrives late; another path changed the state between the read and the write; input at the boundary (empty, missing, other type, stale version); the resource is unavailable; two paths reach the same effect and only one enforces the rule.',
  '4. TRACE: walk each case through the code line by line, quoting `file:line`, and mark it `BREAKS` or `HOLDS`.',
  '5. TESTS: for each test the diff adds, name the wrong implementation that would still pass it, or write `none`.',
  '6. Only then the findings: one per case marked `BREAKS` and one per test of step 5 that proves nothing.',
].join('\n') + '\n';

describe('delegate.py fixed reasoning level for Muse Spark', () => {
  let root;
  let atomicHome;
  let repoDir;
  let outDir;
  let cardPath;
  let reviewCardPath;
  let argvFile;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-variant-')));
    atomicHome = join(root, 'atomic-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    for (const dir of [atomicHome, join(root, 'empty-home'), repoDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    const { binDir } = makeFakeBin(root);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task VARIANT-1\nImplement feature X.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath, '# Review VARIANT-1\nReview the work.\n');
    argvFile = join(root, 'captured.argv.json');
    baseEnv = {
      PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'empty-home'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      FAKE_ARGV_FILE: argvFile,
      FAKE_STDOUT: CLEAN,
      FAKE_LAST_MESSAGE: CLEAN,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function implementArgs(extra = []) {
    return ['run', '--id', 'V1', '--task', 'muse implement', '--role', 'implement',
      '--profile', 'muse', '--allow-muse', '--cwd', repoDir, '--card', cardPath,
      '--out', outDir, '--confirmed', ...extra];
  }

  function reviewArgs(extra = []) {
    return ['run', '--id', 'V2', '--task', 'muse review', '--role', 'review',
      '--profile', 'muse', '--allow-muse', '--author-family', 'deepseek',
      '--cwd', repoDir, '--card', reviewCardPath,
      '--out', outDir, '--confirmed', ...extra];
  }

  function modelArg() {
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
    return argv[argv.indexOf('-m') + 1];
  }

  function commitFeature() {
    writeFileSync(join(repoDir, 'feature.txt'), 'feature\n');
    git(repoDir, 'add', 'feature.txt');
    git(repoDir, 'commit', '-m', 'feature');
    return 'HEAD~1...HEAD';
  }

  // A runner killed outright leaves only its slot: record_lost_runner writes
  // that run's record, and it names a known Muse model and role.
  function lostRunnerRecord(slot) {
    const prelude = `import importlib.util, pathlib, os, sys, json
spec = importlib.util.spec_from_file_location('delegate', ${JSON.stringify(DELEGATE_PY)})
sys.path.insert(0, str(pathlib.Path(spec.origin).parent))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)
`;
    const code = `d.record_lost_runner(pathlib.Path('lost-opencode.json'), ${JSON.stringify(slot)})\n`;
    const res = spawnSync(PYTHON3, ['-B', '-c', prelude + code], {
      env: { ...process.env, ...baseEnv }, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(res.status, 0, res.stderr);
  }

  it('launches a Muse implement run at high', () => {
    const res = runDelegate(implementArgs(), baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(modelArg(), `${MUSE}#high`);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.model, MUSE);
    assert.equal(rec.variant, 'high');
  });

  it('launches a Muse review at xhigh', () => {
    const res = runDelegate(reviewArgs(), baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(modelArg(), `${MUSE}#xhigh`);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.role, 'review');
    assert.equal(rec.model, MUSE);
    assert.equal(rec.variant, 'xhigh');
  });

  it('keeps the bare model name for a Flash run and records no variant', () => {
    const res = runDelegate([
      'run', '--id', 'V3', '--task', 'flash implement', '--role', 'implement',
      '--profile', 'flash', '--cwd', repoDir, '--card', cardPath,
      '--out', outDir, '--confirmed',
    ], baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(modelArg(), FLASH);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.model, FLASH);
    assert.equal('variant' in rec, false);
  });

  it('refuses a --model carrying a level on an OpenCode profile, before launch or record', () => {
    const res = runDelegate(implementArgs(['--model', `${MUSE}#low`]), baseEnv);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /the level of Muse is fixed \(xhigh to review, high otherwise\)/);
    assert.equal(existsSync(argvFile), false);
    assert.equal(existsSync(join(atomicHome, 'delegate', 'runs.jsonl')), false);
  });

  it('records the variant on a run refused before the executor starts', () => {
    const hugeCard = join(root, 'huge-card.md');
    writeFileSync(hugeCard, '# Task VARIANT-BIG\n' + 'x'.repeat(140 * 1024) + '\n');
    const res = runDelegate([
      'run', '--id', 'V4', '--task', 'muse implement', '--role', 'implement',
      '--profile', 'muse', '--allow-muse', '--cwd', repoDir, '--card', hugeCard,
      '--out', outDir, '--confirmed',
    ], baseEnv);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(existsSync(argvFile), false);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.failure, 'input_too_large');
    assert.equal(rec.model, MUSE);
    assert.equal(rec.variant, 'high');
  });

  it('records the variant on a run whose runner was lost', () => {
    lostRunnerRecord({
      id: 'LOST-MUSE-REVIEW', project: 'proj', role: 'review', profile: 'muse-review',
      started: '2026-11-29T10:00:00+00:00', machine: 'here',
    });
    lostRunnerRecord({
      id: 'LOST-MUSE-IMPL', project: 'proj', role: 'implement', profile: 'muse',
      started: '2026-11-29T10:00:00+00:00', machine: 'here',
    });
    const records = readLogRecords(atomicHome);
    const review = records.find(rec => rec.id === 'LOST-MUSE-REVIEW');
    const implement = records.find(rec => rec.id === 'LOST-MUSE-IMPL');
    assert.equal(review.failure, 'runner_lost');
    assert.equal(review.model, MUSE);
    assert.equal(review.variant, 'xhigh');
    assert.equal(implement.failure, 'runner_lost');
    assert.equal(implement.model, MUSE);
    assert.equal(implement.variant, 'high');
  });

  it('puts the method before the diff and after the attachment in a Muse review prompt', () => {
    const range = commitFeature();
    const notes = join(root, 'notes.md');
    writeFileSync(notes, 'context for the review\n');
    const res = runDelegate(reviewArgs(['--diff-range', range, '--attach', notes]), baseEnv);
    assert.equal(res.status, 0, res.stderr);
    const [rec] = readLogRecords(atomicHome);
    const prompt = readFileSync(rec.prompt, 'utf8');
    assert.equal(prompt.split(METHOD_FIRST).length - 1, 1, 'the method appears once');
    assert.ok(prompt.indexOf('## Attached: notes.md') < prompt.indexOf(METHOD_FIRST),
      'the method goes after the attachments');
    assert.ok(prompt.indexOf(METHOD_FIRST) < prompt.indexOf('## Diff '),
      'the method goes before the diff');
    assert.equal(rec.review_method, 'first');
    assert.equal(rec.prompt_bytes, Buffer.byteLength(prompt));
  });

  it('puts the method at the end of the card when the Muse review has no diff', () => {
    const res = runDelegate(reviewArgs(), baseEnv);
    assert.equal(res.status, 0, res.stderr);
    const [rec] = readLogRecords(atomicHome);
    const prompt = readFileSync(rec.prompt, 'utf8');
    assert.ok(prompt.indexOf('# Review VARIANT-1') < prompt.indexOf(METHOD_FIRST));
    assert.ok(prompt.indexOf(METHOD_FIRST) < prompt.indexOf('## Checks you run'));
    assert.equal(prompt.includes('## Diff '), false);
    assert.equal(rec.review_method, 'first');
  });

  it('leaves the method and the key out of a codex or flash review', () => {
    let res = runDelegate([
      'run', '--id', 'V5', '--task', 'codex review', '--role', 'review',
      '--profile', 'codex-review', '--author-family', 'deepseek',
      '--cwd', repoDir, '--card', reviewCardPath, '--out', outDir, '--confirmed',
    ], baseEnv);
    assert.equal(res.status, 0, res.stderr);
    res = runDelegate([
      'run', '--id', 'V6', '--task', 'flash review', '--role', 'review',
      '--profile', 'flash-review', '--author-family', 'meta',
      '--cwd', repoDir, '--card', reviewCardPath, '--out', outDir, '--confirmed',
    ], baseEnv);
    assert.equal(res.status, 0, res.stderr);
    for (const id of ['V5', 'V6']) {
      const rec = readLogRecords(atomicHome).find((r) => r.id === id);
      assert.equal(readFileSync(rec.prompt, 'utf8').includes(METHOD_FIRST), false, id);
      assert.equal('review_method' in rec, false, id);
    }
  });

  it('leaves the method and the key out of a non-review Muse run', () => {
    const res = runDelegate(implementArgs(), baseEnv);
    assert.equal(res.status, 0, res.stderr);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(readFileSync(rec.prompt, 'utf8').includes(METHOD_FIRST), false);
    assert.equal('review_method' in rec, false);
  });

  it('records the method on a lost Muse reviewer, not on another role', () => {
    lostRunnerRecord({
      id: 'LOST-METHOD-REVIEW', project: 'proj', role: 'review', profile: 'muse-review',
      started: '2026-11-29T10:00:00+00:00', machine: 'here',
    });
    lostRunnerRecord({
      id: 'LOST-METHOD-IMPL', project: 'proj', role: 'implement', profile: 'muse',
      started: '2026-11-29T10:00:00+00:00', machine: 'here',
    });
    const records = readLogRecords(atomicHome);
    assert.equal(records.find((r) => r.id === 'LOST-METHOD-REVIEW').review_method, 'first');
    assert.equal('review_method' in records.find((r) => r.id === 'LOST-METHOD-IMPL'), false);
  });

  it('records the second method on a lost second review pass', () => {
    lostRunnerRecord({
      id: 'LOST-SECOND', project: 'proj', role: 'review', profile: 'muse-review',
      started: '2026-11-29T10:00:00+00:00', machine: 'here', review_method: 'second',
    });
    const records = readLogRecords(atomicHome);
    assert.equal(records.find((r) => r.id === 'LOST-SECOND').review_method, 'second');
  });

  it('records the method on a Muse review refused before the executor starts', () => {
    const hugeCard = join(root, 'huge-review-card.md');
    writeFileSync(hugeCard, '# Review VARIANT-BIG\n' + 'x'.repeat(140 * 1024) + '\n');
    const res = runDelegate([
      'run', '--id', 'V7', '--task', 'muse review', '--role', 'review',
      '--profile', 'muse', '--allow-muse', '--author-family', 'deepseek',
      '--cwd', repoDir, '--card', hugeCard, '--out', outDir, '--confirmed',
    ], baseEnv);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(existsSync(argvFile), false);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.failure, 'review_input_too_large');
    assert.equal(rec.review_method, 'first');
  });
});

import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  git,
  initGitRepo,
  makeFakeBin,
  runDelegate,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

// `delegate.py review` is the one way review-code and review-plan reach a
// reviewer: it walks the review route of the delegate with the review cards of
// the skills. These tests drive it through fake CLIs, as the other runner
// suites do, and judge only what the command prints, writes and logs.

const FINDING_A = 'F01 | feature.txt:1 | origin=diff | dup=none | card=none | kind=behaviour | '
  + 'reach=normal | proof=shown | off by one on the first line | ran node --test, it fails';
const FINDING_B = 'F01 | feature.txt:2 | origin=diff | dup=none | card=none | kind=behaviour | '
  + 'reach=normal | proof=shown | second line is never read | ran node --test, it fails';
const answer = (...lines) => `${lines.join('\n')}\nRAN node --test\nFINDINGS ${lines.length}\n`;
const ok = (...lines) => ({ FAKE_STDOUT: answer(...lines), FAKE_LAST_MESSAGE: answer(...lines) });
const LIMIT = { FAKE_EXIT: '1', FAKE_STDERR: 'ERROR: usage limit reached. Resets in 2h0m0s.\n' };
const COMMIT_MESSAGE = 'commit-intent-marker: make the feature safe';
const PLAN_MARKER = 'plan-marker-line-for-the-prompt';

describe('delegate.py review (review-code and review-plan through the delegate)', () => {
  let root;
  let atomicHome;
  let repoDir;
  let planPath;
  let seqDir;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-skill-review-')));
    atomicHome = join(root, 'atomic-home');
    const emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    seqDir = join(root, 'seq');
    for (const dir of [atomicHome, emptyHome, repoDir, seqDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    planPath = join(repoDir, 'plan.md');
    writeFileSync(planPath, ['# Plan', PLAN_MARKER, ...Array.from({ length: 10 }, (_, i) => `- task ${i + 1}`)]
      .join('\n') + '\n');
    writeFileSync(join(repoDir, 'feature.txt'), 'one\ntwo\n');
    git(repoDir, 'add', 'plan.md', 'feature.txt');
    git(repoDir, 'commit', '-m', COMMIT_MESSAGE);

    const fakes = makeFakeBin(root, ['opencode', 'codex', 'agy', 'claude']);
    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_CODEX_MODEL: undefined,
      DELEGATE_OPENCODE_MODEL: undefined,
      DELEGATE_NO_FALLBACK_PATHS: '1',
      TZ: 'UTC',
      DELEGATE_NOW: '2026-11-20T15:00:00Z',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function steps(configs) {
    rmSync(seqDir, { recursive: true, force: true });
    mkdirSync(seqDir, { recursive: true });
    configs.forEach((cfg, i) => writeFileSync(join(seqDir, `step_${i}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: seqDir };
  }
  function codeArgs(extra = []) {
    return ['review', '--kind', 'code', '--id', 'RV1', '--cwd', repoDir,
      '--diff-range', 'HEAD~1...HEAD', '--author-family', 'anthropic',
      '--review-route', 'codex-review,agy-review', '--confirmed', ...extra];
  }
  function planArgs(extra = [], artifact = planPath) {
    return ['review', '--kind', 'plan', '--id', 'RV1', '--cwd', repoDir,
      '--artifact', artifact, '--author-family', 'openai', '--confirmed', ...extra];
  }
  const logged = () => (existsSync(join(atomicHome, 'delegate', 'runs.jsonl')) ? readLogRecords(atomicHome) : []);
  const reviewRuns = () => logged()
    .filter((rec) => rec.kind === 'run' && rec.role === 'review' && rec.id !== 'OLD');
  const reviewRecord = () => readLogRecords(atomicHome).filter((rec) => rec.kind === 'review').at(-1);
  const prompt = (step) => readFileSync(join(seqDir, `stdin_${step}.txt`), 'utf8');
  function writeCodexCooling() {
    const logDir = join(atomicHome, 'delegate');
    mkdirSync(logDir, { recursive: true });
    const errFile = join(root, 'cooling.err');
    writeFileSync(errFile, 'ERROR: usage limit. Resets in 5h0m0s.\n');
    // One minute before DELEGATE_NOW, so the limit is still in force then.
    const completed = '2026-11-20T14:59:00+00:00';
    writeFileSync(join(logDir, 'runs.jsonl'), JSON.stringify({
      kind: 'run', id: 'OLD', role: 'review', executor: 'codex', model: 'gpt-6.1-sol',
      completed, started: completed, duration_s: 1, failure: 'provider_limit', stderr: errFile,
    }) + '\n');
  }

  it('reviews a code diff with the first reviewer of the route and writes its findings', () => {
    // Prepare
    const env = steps([ok(FINDING_A)]);

    // Execute
    const res = runDelegate(codeArgs(), env);

    // Validate
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.outcome, 'reviewed');
    assert.deepEqual(out.reviewers, ['codex-review']);
    assert.match(readFileSync(out.review_file, 'utf8'), /feature\.txt:1/);
    assert.deepEqual(reviewRuns().map((rec) => rec.executor), ['codex']);
    const rec = reviewRecord();
    assert.equal(rec.outcome, 'reviewed');
    assert.equal(rec.review_kind, 'code');
    assert.equal(rec.review_file, out.review_file);
  });

  it('with --reviewers 2 runs two families and merges a repeated finding once', () => {
    // Prepare
    const env = steps([ok(FINDING_A), ok(FINDING_A, FINDING_B.replace('F01', 'F02'))]);

    // Execute
    const res = runDelegate(codeArgs(['--reviewers', '2']), env);

    // Validate
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.reviewers, ['codex-review', 'agy-review']);
    const merged = readFileSync(out.review_file, 'utf8');
    assert.equal(merged.match(/feature\.txt:1/g).length, 1);
    assert.equal(merged.match(/feature\.txt:2/g).length, 1);
    assert.match(merged, /^FINDINGS 2$/m);
    assert.deepEqual(reviewRuns().map((rec) => rec.executor), ['codex', 'agy']);
  });

  it('never launches a reviewer of the author family and lists it as skipped', () => {
    // Prepare
    const env = steps([ok(FINDING_A)]);

    // Execute
    const res = runDelegate(codeArgs(['--review-route', 'agy-sonnet-review,codex-review']), env);

    // Validate
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.skipped_family, ['agy-sonnet-review']);
    assert.deepEqual(out.reviewers, ['codex-review']);
    assert.deepEqual(reviewRuns().map((rec) => rec.executor), ['codex']);
  });

  it('skips a reviewer that is cooling and reviews with the next one', () => {
    // Prepare
    writeCodexCooling();
    const env = steps([ok(FINDING_A)]);

    // Execute
    const res = runDelegate(codeArgs(), env);

    // Validate
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.skipped_cooling.map((entry) => entry.profile), ['codex-review']);
    assert.deepEqual(out.reviewers, ['agy-review']);
    assert.deepEqual(reviewRuns().map((rec) => rec.executor), ['agy']);
  });

  it('moves to the next reviewer when the first hits a provider limit', () => {
    // Prepare
    const env = steps([LIMIT, ok(FINDING_A)]);

    // Execute
    const res = runDelegate(codeArgs(), env);

    // Validate
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.reviewers, ['agy-review']);
    assert.deepEqual(reviewRuns().map((rec) => [rec.executor, rec.failure]),
      [['codex', 'provider_limit'], ['agy', 'none']]);
  });

  it('ends review_pending with no findings file when every reviewer is out of quota', () => {
    // Prepare
    const env = steps([LIMIT, LIMIT]);

    // Execute
    const res = runDelegate(codeArgs(), env);

    // Validate
    assert.equal(res.status, 1, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.outcome, 'review_pending');
    assert.equal(out.review_file, null);
    assert.equal(reviewRecord().outcome, 'review_pending');
  });

  it('ends no_reviewer and names the reason when the route has only the author family', () => {
    // Prepare
    const env = steps([ok(FINDING_A)]);

    // Execute
    const res = runDelegate(codeArgs(['--author-family', 'openai', '--review-route', 'codex-review']), env);

    // Validate
    assert.equal(res.status, 1, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.outcome, 'no_reviewer');
    assert.match(out.error, /author.*openai/);
    assert.equal(reviewRuns().length, 0);
  });

  it('reviews a plan on Antigravity with the plan in the prompt and no diff', () => {
    // Prepare
    const env = steps([ok(FINDING_A.replace('feature.txt', 'plan.md'))]);

    // Execute
    const res = runDelegate(planArgs(['--review-route', 'agy-review']), env);

    // Validate
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).outcome, 'reviewed');
    assert.match(prompt(0), new RegExp(PLAN_MARKER));
    assert.doesNotMatch(prompt(0), /## Diff /);
    assert.deepEqual(reviewRuns().map((rec) => rec.executor), ['agy']);
  });

  it('reviews a plan with the cheap Claude reviewer when the operator allowed it', () => {
    // Prepare
    const env = steps([ok(FINDING_A.replace('feature.txt', 'plan.md'))]);

    // Execute
    const res = runDelegate(planArgs(['--review-route', 'claude-review', '--allow-claude-review']), env);

    // Validate
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).reviewers, ['claude-review']);
    assert.match(prompt(0), new RegExp(PLAN_MARKER));
    assert.deepEqual(reviewRuns().map((rec) => rec.executor), ['claude']);
  });

  it('refuses a code review without --diff-range before launching anything', () => {
    // Prepare
    const args = codeArgs().filter((arg, i, all) => arg !== '--diff-range' && all[i - 1] !== '--diff-range');

    // Execute
    const res = runDelegate(args, steps([ok(FINDING_A)]));

    // Validate
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--diff-range/);
    assert.equal(reviewRuns().length, 0);
  });

  it('reviews uncommitted work from the diff the skill captured, given as --artifact', () => {
    // Prepare
    const captured = join(root, 'captured.diff');
    writeFileSync(captured, 'diff --git a/feature.txt b/feature.txt\n+uncommitted-marker-line\n');
    const args = codeArgs(['--review-route', 'codex-review', '--artifact', captured])
      .filter((arg, i, all) => arg !== '--diff-range' && all[i - 1] !== '--diff-range');
    const env = steps([ok(FINDING_A)]);

    // Execute
    const res = runDelegate(args, env);

    // Validate
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).outcome, 'reviewed');
    assert.match(prompt(0), /uncommitted-marker-line/);
    assert.match(prompt(0), /# Adversarial code review of `the attached diff`/);
  });

  it('refuses a plan that does not exist or has fewer than 10 lines', () => {
    // Prepare
    const shortPlan = join(repoDir, 'short.md');
    writeFileSync(shortPlan, '# Plan\n- one task\n');
    const env = steps([ok(FINDING_A)]);

    // Execute
    const missing = runDelegate(planArgs(['--review-route', 'codex-review'], join(repoDir, 'missing.md')), env);
    const short = runDelegate(planArgs(['--review-route', 'codex-review'], shortPlan), env);

    // Validate
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /missing\.md/);
    assert.equal(short.status, 2);
    assert.match(short.stderr, /10 lines/);
    assert.equal(reviewRuns().length, 0);
  });

  it('ends empty_diff without launching a reviewer when the range has no change', () => {
    // Prepare
    const args = codeArgs().map((arg) => (arg === 'HEAD~1...HEAD' ? 'HEAD...HEAD' : arg));

    // Execute
    const res = runDelegate(args, steps([ok(FINDING_A)]));

    // Validate
    assert.equal(res.status, 1, res.stderr);
    assert.equal(JSON.parse(res.stdout).outcome, 'empty_diff');
    assert.equal(reviewRuns().length, 0);
  });

  it('with --show-route lists the reviewers that would run and launches none', () => {
    // Prepare
    const args = codeArgs(['--review-route', 'agy-sonnet-review,codex-review,agy-review', '--show-route'])
      .filter((arg) => arg !== '--confirmed');

    // Execute
    const res = runDelegate(args, steps([ok(FINDING_A)]));

    // Validate
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.route.map((entry) => [entry.profile, entry.family]),
      [['codex-review', 'openai'], ['agy-review', 'gemini']]);
    assert.deepEqual(out.skipped_family, ['agy-sonnet-review']);
    assert.equal(reviewRuns().length, 0);
    assert.equal(existsSync(join(atomicHome, 'delegate', 'out')), false);
  });

  it('refuses to run without --confirmed', () => {
    // Prepare
    const args = codeArgs().filter((arg) => arg !== '--confirmed');

    // Execute
    const res = runDelegate(args, steps([ok(FINDING_A)]));

    // Validate
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--confirmed/);
    assert.equal(reviewRuns().length, 0);
  });

  it('refuses claude-review in the route without the operator yes', () => {
    // Execute
    const res = runDelegate(codeArgs(['--author-family', 'openai', '--review-route', 'claude-review']),
      steps([ok(FINDING_A)]));

    // Validate
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--allow-claude-review/);
    assert.equal(reviewRuns().length, 0);
  });

  it('ends no_reviewer when the reviewer changes the tree', () => {
    // Prepare
    const env = steps([{ ...ok(FINDING_A), FAKE_TOUCH_FILE: join(repoDir, 'stray.txt') }]);

    // Execute
    const res = runDelegate(codeArgs(['--review-route', 'codex-review']), env);

    // Validate
    assert.equal(res.status, 1, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.outcome, 'no_reviewer');
    assert.match(out.error, /review_wrote/);
    assert.equal(out.review_file, null);
  });

  it('sends the review card, the diff and the rubric, and no commit message', () => {
    // Prepare
    const env = steps([ok(FINDING_A)]);

    // Execute
    const res = runDelegate(codeArgs(['--review-route', 'codex-review']), env);

    // Validate
    assert.equal(res.status, 0, res.stderr);
    const sent = prompt(0);
    // Commit ids: they mean the same in the reviewer's own copy, and no branch name leaks.
    const range = `${git(repoDir, 'rev-parse', 'HEAD~1')}...${git(repoDir, 'rev-parse', 'HEAD')}`;
    assert.ok(sent.includes(`# Adversarial code review of \`${range}\``), sent.slice(0, 600));
    assert.match(sent, /\+two/);
    assert.match(sent, /# Severity rubric/);
    assert.doesNotMatch(sent, /commit-intent-marker/);
    assert.equal(existsSync(join(repoDir, 'stray.txt')), false);
  });

  it('sends the source documents of a plan after it, and names each one to the reviewer', () => {
    // Prepare
    const prd = join(root, 'prd.md');
    const spec = join(repoDir, 'spec.md');
    writeFileSync(prd, 'prd-marker-line\n');
    writeFileSync(spec, 'spec-marker-line\n');

    // Execute
    const res = runDelegate(planArgs(['--review-route', 'agy-review', '--source', prd, '--source', spec]),
      steps([ok(FINDING_A.replace('feature.txt', 'plan.md'))]));

    // Validate
    assert.equal(res.status, 0, res.stderr);
    const sent = prompt(0);
    const places = [PLAN_MARKER, 'prd-marker-line', 'spec-marker-line'].map((text) => sent.indexOf(text));
    assert.ok(places.every((place) => place > 0), String(places));
    assert.deepEqual([...places].sort((a, b) => a - b), places);
    assert.ok(sent.includes(`1. ${prd}`) && sent.includes(`2. ${spec}`), 'the card lists the sources in order');
    assert.deepEqual(reviewRecord().sources, [prd, spec]);
  });

  it('tells the reviewer of no source when none is attached', () => {
    const res = runDelegate(planArgs(['--review-route', 'agy-review']),
      steps([ok(FINDING_A.replace('feature.txt', 'plan.md'))]));
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(prompt(0), /Source documents attached after the plan/);
    assert.deepEqual(reviewRecord().sources, []);
  });

  it('refuses a source that cannot be read, and any source of a code review', () => {
    const env = steps([ok(FINDING_A)]);
    const missing = runDelegate(planArgs(['--review-route', 'codex-review', '--source', join(root, 'no.md')]), env);
    assert.equal(missing.status, 2, missing.stdout);
    assert.match(missing.stderr, /no\.md/);
    const code = runDelegate(codeArgs(['--source', planPath]), env);
    assert.equal(code.status, 2, code.stdout);
    assert.match(code.stderr, /--source/);
    assert.equal(reviewRuns().length, 0);
  });
});

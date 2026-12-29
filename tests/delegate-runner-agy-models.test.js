import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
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

const HYDROGEN_HIGH = 'gemini-4-hydrogen-high';
const HYDROGEN_XHIGH = 'gemini-4-hydrogen-xhigh';
const ARGON = 'gemini-4-argon-high';
const SONNET = 'claude-sonnet-5-5-medium';
const REVIEW = 'R01 | minor | feature.txt:1 | nit | test | fix it\nTOTAL major=0 medium=0 minor=1\n';

function catalogue(ids) {
  return ['Fetching available models...', ...ids.map(id => `${id}\tlabel`)].join('\n') + '\n';
}

// What `agy models` printed on 2026-12-08: no Argon group is offered any more.
const TODAY = catalogue([
  'gemini-4-neon-high',
  'gemini-4-neon-low',
  'gemini-4-carbon-high',
  'gemini-pro-orchestrator-medium',
  HYDROGEN_HIGH,
  HYDROGEN_XHIGH,
  'claude-opus-5-5-medium',
  SONNET,
]);
// The same day without the Claude groups: agy-sonnet-review is gone too.
const NO_CLAUDE = catalogue([
  'gemini-4-neon-high',
  'gemini-4-carbon-high',
  HYDROGEN_HIGH,
  HYDROGEN_XHIGH,
]);
const LIMIT = { FAKE_EXIT: '1', FAKE_STDERR: 'ERROR: usage limit reached. Resets in 2h0m0s.\n' };

describe('delegate.py Antigravity model catalogue', () => {
  let root;
  let atomicHome;
  let repoDir;
  let outDir;
  let seqDir;
  let argvFile;
  let countFile;
  let cardPath;
  let reviewCardPath;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-agy-models-')));
    atomicHome = join(root, 'atomic-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    seqDir = join(root, 'seq');
    argvFile = join(root, 'argv.json');
    countFile = join(root, 'models-count.txt');
    mkdirSync(join(atomicHome, 'delegate'), { recursive: true });
    mkdirSync(join(root, 'empty-home'), { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(seqDir, { recursive: true });
    initGitRepo(repoDir);
    cardPath = join(root, 'card.md');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(cardPath, '# Task\nDo it.\n');
    writeFileSync(reviewCardPath, '# Review\nReview the diff below.\n');
    const fakes = makeFakeBin(root, ['opencode', 'codex', 'agy', 'claude']);
    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'empty-home'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_NO_FALLBACK_PATHS: '1',
      DELEGATE_CODEX_MODEL: undefined,
      DELEGATE_OPENCODE_MODEL: undefined,
      DELEGATE_CLAUDE_MODEL: undefined,
      FAKE_AGY_MODELS: undefined,
      FAKE_AGY_MODELS_EXIT: undefined,
      FAKE_AGY_MODELS_COUNT: undefined,
      FAKE_AGY_QUOTA: undefined,
      FAKE_ARGV_FILE: argvFile,
      FAKE_STDOUT: '',
      FAKE_LAST_MESSAGE: undefined,
      FAKE_STDERR: undefined,
      FAKE_EXIT: '0',
      TZ: 'UTC',
      DELEGATE_NOW: '2026-11-20T15:00:00Z',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function route(env = {}, args = []) {
    const res = runDelegate(['route', '--role', 'implement', '--json', ...args], { ...baseEnv, ...env });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }
  function modelsCount() {
    if (!existsSync(countFile)) return 0;
    return readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length;
  }
  function steps(configs, extra = {}) {
    rmSync(seqDir, { recursive: true, force: true });
    mkdirSync(seqDir, { recursive: true });
    configs.forEach((cfg, i) => writeFileSync(join(seqDir, `step_${i}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, DELEGATE_NOW: undefined, FAKE_SEQ_DIR: seqDir, ...extra };
  }
  function commitFeature() {
    const base = git(repoDir, 'rev-parse', 'HEAD');
    writeFileSync(join(repoDir, 'feature.txt'), 'work\n');
    git(repoDir, 'add', 'feature.txt');
    git(repoDir, 'commit', '-m', 'feature');
    return `${base}...HEAD`;
  }
  function pipelineArgs(routeList, reviewRoute = 'codex-review') {
    return ['pipeline', '--id', 'P1', '--task', 'catalogue pipeline', '--role', 'implement',
      '--cwd', repoDir, '--card', cardPath, '--route', routeList, '--gate', 'true',
      '--review-card', reviewCardPath, '--review-route', reviewRoute, '--out', outDir, '--confirmed'];
  }
  function argv() {
    return JSON.parse(readFileSync(argvFile, 'utf8'));
  }
  function modelArg() {
    const args = argv();
    return args[args.indexOf('--model') + 1];
  }
  function pendingPath() {
    return join(atomicHome, 'delegate', 'pending', 'repo', 'P1.json');
  }

  it('route names each profile the catalogue no longer offers and moves it last', () => {
    const env = { FAKE_AGY_MODELS: TODAY };
    const text = runDelegate(['route', '--role', 'implement', '--open-design'], { ...baseEnv, ...env });
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout,
      /^not offered: agy-argon \(gemini-\*-argon-high not in agy models\)$/m);
    assert.match(text.stdout,
      /^not offered: agy-argon-review \(gemini-\*-argon-high not in agy models\)$/m);
    assert.doesNotMatch(text.stdout, /^not offered: agy-review/m);
    const out = route(env, ['--open-design']);
    assert.equal(out.profiles.agy.offered, true);
    assert.equal(out.profiles.agy.model, HYDROGEN_HIGH);
    assert.equal(out.profiles['agy-argon'].offered, false);
    assert.equal(out.profiles['agy-argon-review'].offered, false);
    // Argon left the default routes; a review route shows a not-offered profile moved last.
    assert.deepEqual(out.route, ['hy4-flash', 'flash', 'savant', 'codex', 'agy']);
    const noXhigh = route({ FAKE_AGY_MODELS: catalogue([HYDROGEN_HIGH, SONNET, 'claude-opus-5-5-medium']),
      DELEGATE_MODEL_CATALOG_TTL: '0' });
    assert.equal(noXhigh.profiles['agy-review'].offered, false);
    assert.deepEqual(noXhigh.review_routes.openai, ['agy-sonnet-review', 'agy-review']);
    const profiles = runDelegate(['profiles'], { ...baseEnv, ...env });
    assert.equal(profiles.status, 0, profiles.stderr);
    assert.match(profiles.stdout, /^agy \| agy \| gemini-4-hydrogen-high \| gemini \| found$/m);
    assert.match(profiles.stdout,
      /^not offered: agy-argon \(gemini-\*-argon-high not in agy models\)$/m);
  });

  it('a pipeline skips a not offered executor with no attempt and launches the next one', () => {
    const env = steps([
      { FAKE_COMMIT_FILE: 'feature.txt' },
      { FAKE_STDOUT: REVIEW, FAKE_LAST_MESSAGE: REVIEW },
    ], { FAKE_AGY_MODELS: TODAY });
    const res = runDelegate(pipelineArgs('agy-argon,agy'), env);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const recs = readLogRecords(atomicHome);
    const runs = recs.filter(r => r.kind === 'run');
    assert.deepEqual(runs.map(r => r.executor), ['agy', 'codex']);
    assert.equal(runs[0].model, HYDROGEN_HIGH);
    const launched = JSON.parse(readFileSync(join(seqDir, 'argv_0.json'), 'utf8'));
    assert.equal(launched[launched.indexOf('--model') + 1], HYDROGEN_HIGH);
    const pipe = recs.find(r => r.kind === 'pipeline');
    assert.deepEqual(pipe.attempts.map(r => r.profile), ['agy', 'codex-review']);
    assert.deepEqual(pipe.skipped_not_offered.map(s => s.profile), ['agy-argon']);
    assert.match(readFileSync(join(outDir, 'P1.summary.md'), 'utf8'),
      /skipped not offered: agy-argon \(gemini-\*-argon-high not in agy models\)/);
  });

  it('a pipeline skips a not offered reviewer and records where it skipped it', () => {
    const env = steps([
      { FAKE_COMMIT_FILE: 'feature.txt' },
      { FAKE_STDOUT: REVIEW, FAKE_LAST_MESSAGE: REVIEW },
    ], { FAKE_AGY_MODELS: TODAY });
    const res = runDelegate(pipelineArgs('codex', 'agy-argon-review,agy-review'), env);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const recs = readLogRecords(atomicHome);
    const pipe = recs.find(r => r.kind === 'pipeline');
    assert.equal(pipe.outcome, 'reviewed');
    assert.equal(pipe.reviewer_profile, 'agy-review');
    assert.deepEqual(pipe.skipped_not_offered.map(s => s.profile), ['agy-argon-review']);
    const review = recs.filter(r => r.kind === 'run' && r.role === 'review');
    assert.equal(review.length, 1);
    assert.equal(review[0].model, HYDROGEN_XHIGH);
  });

  it('a fidelity review leaves a not offered reviewer to the class, not to the catalogue', () => {
    // codex-review, the only reviewer a fidelity review takes, is cooling, so the
    // loop reaches agy-argon-review: the class skips it before the catalogue does.
    const logDir = join(atomicHome, 'delegate');
    mkdirSync(logDir, { recursive: true });
    const completed = new Date(Date.now() - 60000).toISOString().replace('Z', '+00:00');
    writeFileSync(join(logDir, 'runs.jsonl'), JSON.stringify({
      kind: 'run', id: 'OLD', role: 'review', executor: 'codex', model: 'gpt-6.1-sol',
      family: 'openai', started: completed, completed, duration_s: 1, failure: 'provider_limit',
    }) + '\n');
    const env = steps([{ FAKE_COMMIT_FILE: 'feature.txt' }], { FAKE_AGY_MODELS: TODAY });
    const res = runDelegate([...pipelineArgs('flash', 'agy-argon-review,codex-review'),
      '--review-class', 'fidelity'], env);
    assert.equal(res.status, 1, res.stderr + res.stdout);
    const pipe = readLogRecords(atomicHome).find(r => r.kind === 'pipeline');
    assert.equal(pipe.outcome, 'review_pending');
    assert.deepEqual(pipe.skipped_review_class, ['agy-argon-review']);
    assert.equal(pipe.skipped_not_offered, undefined,
      'a reviewer the class leaves out is not reported as dropped by the catalogue');
    assert.doesNotMatch(readFileSync(join(outDir, 'P1.summary.md'), 'utf8'), /agy-argon-review \(not offered/);
  });

  it('a pipeline whose whole executor route is gone ends no_executor without a run', () => {
    const env = steps([], { FAKE_AGY_MODELS: TODAY });
    const res = runDelegate(pipelineArgs('agy-argon'), env);
    assert.equal(res.status, 1, res.stderr);
    const recs = readLogRecords(atomicHome);
    assert.deepEqual(recs.filter(r => r.kind === 'run'), []);
    const pipe = recs.find(r => r.kind === 'pipeline');
    assert.equal(pipe.outcome, 'no_executor');
    assert.match(pipe.error, /not offered: agy-argon/);
    assert.deepEqual(pipe.skipped_not_offered.map(s => s.profile), ['agy-argon']);
  });

  it('a pipeline whose whole review route is gone stays review_pending', () => {
    const env = steps([{ FAKE_COMMIT_FILE: 'feature.txt' }], { FAKE_AGY_MODELS: TODAY });
    const res = runDelegate(pipelineArgs('codex', 'agy-argon-review'), env);
    assert.equal(res.status, 1, res.stderr);
    const recs = readLogRecords(atomicHome);
    assert.deepEqual(recs.filter(r => r.kind === 'run' && r.role === 'review'), []);
    const pipe = recs.find(r => r.kind === 'pipeline');
    assert.equal(pipe.outcome, 'review_pending');
    assert.deepEqual(pipe.skipped_not_offered.map(s => s.profile), ['agy-argon-review']);
    assert.match(pipe.error, /not offered: agy-argon-review/);
    const summaryText = readFileSync(join(outDir, 'P1.summary.md'), 'utf8');
    assert.match(summaryText,
      /review pending: agy-argon-review \(not offered: gemini-\*-argon-high not in agy models\)/);
    assert.doesNotMatch(summaryText, /every reviewer was out of quota or had no free slot/);
  });

  it('review-pending keeps a review pending when every reviewer is not offered', () => {
    const env = steps([{ FAKE_COMMIT_FILE: 'feature.txt' }], { FAKE_AGY_MODELS: TODAY });
    const left = runDelegate(pipelineArgs('codex', 'agy-argon-review'), env);
    assert.equal(left.status, 1, left.stderr);
    const listing = runDelegate(['review-pending'], { ...baseEnv, FAKE_AGY_MODELS: TODAY });
    assert.equal(listing.status, 0, listing.stderr);
    assert.match(listing.stdout, /not offered: agy-argon-review/);
    assert.doesNotMatch(listing.stdout, /no reviewer CLI was found/);
    const before = readLogRecords(atomicHome).length;
    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'],
      { ...baseEnv, FAKE_AGY_MODELS: TODAY });
    assert.equal(res.status, 1, res.stderr);
    const recs = readLogRecords(atomicHome).slice(before);
    assert.deepEqual(recs.map(r => r.kind), ['pipeline']);
    assert.equal(recs[0].outcome, 'review_pending');
    assert.deepEqual(recs[0].skipped_not_offered.map(s => s.profile), ['agy-argon-review']);
    assert.match(recs[0].error, /not offered: agy-argon-review/);
    assert.ok(existsSync(pendingPath()));
    assert.match(res.stdout, /still pending: not offered: agy-argon-review/);
  });

  it('review-pending skips a not-offered reviewer and does not launch it', () => {
    const env = steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT], { FAKE_AGY_MODELS: TODAY });
    const left = runDelegate(pipelineArgs('flash', 'agy-argon-review,codex-review'), env);
    assert.equal(left.status, 1, left.stderr);
    const before = readLogRecords(atomicHome).length;
    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'],
      steps([LIMIT], { FAKE_AGY_MODELS: TODAY }));
    assert.equal(res.status, 1, res.stderr);
    const recs = readLogRecords(atomicHome).slice(before);
    assert.deepEqual(recs.map(r => r.kind), ['run', 'pipeline']);
    assert.equal(recs[0].executor, 'codex');
    assert.equal(recs[1].outcome, 'review_pending');
    assert.deepEqual(recs[1].skipped_not_offered.map(s => s.profile), ['agy-argon-review']);
    assert.deepEqual(recs[1].attempts.map(a => a.profile), ['codex-review']);
  });

  it('derives the family of an explicit agy model from its id, never a table', () => {
    const range = commitFeature();
    const review = (id, model, author) => runDelegate(
      ['run', '--id', id, '--task', 'family', '--role', 'review', '--executor', 'agy',
        '--model', model, '--author-family', author, '--cwd', repoDir, '--card', reviewCardPath,
        '--diff-range', range, '--out', outDir, '--confirmed'],
      { ...baseEnv, FAKE_AGY_MODELS: TODAY, FAKE_STDOUT: REVIEW, FAKE_LAST_MESSAGE: REVIEW });
    const gemini = review('FAM1', 'gemini-5-hydrogen-xhigh', 'gemini');
    assert.equal(gemini.status, 2, gemini.stderr);
    assert.match(gemini.stderr,
      /gemini-5-hydrogen-xhigh is gemini and cannot review gemini work/);
    const gpt = review('FAM2', 'gpt-oss-120b', 'openai');
    assert.equal(gpt.status, 2, gpt.stderr);
    assert.match(gpt.stderr, /gpt-oss-120b is openai and cannot review openai work/);
    const allowed = review('FAM3', 'gemini-5-hydrogen-xhigh', 'deepseek');
    assert.equal(allowed.status, 0, allowed.stderr);
  });

  it('refuses a review by a model whose family cannot be derived', () => {
    const range = commitFeature();
    const res = runDelegate(
      ['run', '--id', 'FAM4', '--task', 'family', '--role', 'review', '--executor', 'agy',
        '--model', 'llama-5-70b', '--author-family', 'deepseek', '--cwd', repoDir,
        '--card', reviewCardPath, '--diff-range', range, '--out', outDir, '--confirmed'],
      { ...baseEnv, FAKE_AGY_MODELS: TODAY });
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /the family of llama-5-70b is unknown/);
    assert.throws(() => readFileSync(argvFile), { code: 'ENOENT' });
  });

  it('a codex review of a non-openai family still launches its own model', () => {
    const range = commitFeature();
    const review = (id, model, author) => runDelegate(
      ['run', '--id', id, '--task', 'family', '--role', 'review', '--executor', 'codex',
        '--model', model, '--author-family', author, '--cwd', repoDir, '--card', reviewCardPath,
        '--diff-range', range, '--out', outDir, '--confirmed'],
      { ...baseEnv, FAKE_STDOUT: REVIEW, FAKE_LAST_MESSAGE: REVIEW });
    const allowed = review('COD1', 'gpt-6.1-sol', 'deepseek');
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(modelArg(), 'gpt-6.1-sol');
    const same = review('COD2', 'gpt-6.1-sol', 'openai');
    assert.equal(same.status, 2, same.stderr);
    assert.match(same.stderr, /gpt-6\.1-sol is openai and cannot review openai work/);
    const unknown = review('COD3', 'llama-5-70b', 'deepseek');
    assert.equal(unknown.status, 2, unknown.stderr);
    assert.match(unknown.stderr, /the family of llama-5-70b is unknown/);
  });

  it('an all-limit executor error names a not-offered profile as not offered', () => {
    const env = steps([LIMIT], { FAKE_AGY_MODELS: TODAY });
    const res = runDelegate(pipelineArgs('agy-argon,flash'), env);
    assert.equal(res.status, 1, res.stderr);
    const pipe = readLogRecords(atomicHome).find(r => r.kind === 'pipeline');
    assert.equal(pipe.outcome, 'no_executor');
    assert.match(pipe.error, /^every executor route hit provider_limit: flash; not offered: agy-argon$/);
    assert.doesNotMatch(pipe.error, /hit provider_limit: [^;]*agy-argon/);
  });

  it('an all-limit executor error keeps naming a cooling executor', () => {
    const logDir = join(atomicHome, 'delegate');
    mkdirSync(logDir, { recursive: true });
    const completed = new Date(Date.now() - 60000).toISOString().replace('Z', '+00:00');
    writeFileSync(join(logDir, 'runs.jsonl'), JSON.stringify({
      kind: 'run', id: 'OLD', role: 'implement', executor: 'codex', model: 'gpt-6.1-sol',
      family: 'openai', started: completed, completed, duration_s: 1, failure: 'provider_limit',
    }) + '\n');
    const res = runDelegate(pipelineArgs('codex,flash'), steps([LIMIT]));
    assert.equal(res.status, 1, res.stderr);
    const pipe = readLogRecords(atomicHome).find(r => r.kind === 'pipeline');
    assert.equal(pipe.outcome, 'no_executor');
    assert.match(pipe.error,
      /^every executor route hit provider_limit or is cooling down: flash \(provider_limit\), codex \(cooling until [^)]+\)/);
  });

  it('a same-family reviewer and a not-offered other-family one say it is not offered', () => {
    const env = steps([{ FAKE_COMMIT_FILE: 'feature.txt' }], { FAKE_AGY_MODELS: TODAY });
    const res = runDelegate(pipelineArgs('codex', 'codex-review,agy-argon-review'), env);
    assert.equal(res.status, 1, res.stderr);
    const pipe = readLogRecords(atomicHome).find(r => r.kind === 'pipeline');
    assert.equal(pipe.outcome, 'review_pending');
    assert.match(pipe.error,
      /^reviewers of another family not offered: agy-argon-review; skipped executor family: codex-review$/);
    assert.doesNotMatch(pipe.error, /no reviewer of another family in the route/);
  });

  it('review pending names each reviewer of the review route and its own cause', () => {
    const env = steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT], { FAKE_AGY_MODELS: NO_CLAUDE });
    const res = runDelegate(pipelineArgs('codex', 'agy-review,agy-sonnet-review'), env);
    assert.equal(res.status, 1, res.stderr);
    const pipe = readLogRecords(atomicHome).find(r => r.kind === 'pipeline');
    assert.equal(pipe.outcome, 'review_pending');
    const text = readFileSync(join(outDir, 'P1.summary.md'), 'utf8');
    assert.match(text, /review pending: agy-review \(provider_limit\), agy-sonnet-review \(not offered: claude-sonnet-\*-medium not in agy models\)/);
  });

  it('review pending leaves out an executor skipped earlier in the pipeline', () => {
    const env = steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT], { FAKE_AGY_MODELS: TODAY });
    const res = runDelegate(pipelineArgs('agy-argon,codex', 'agy-review'), env);
    assert.equal(res.status, 1, res.stderr);
    const pipe = readLogRecords(atomicHome).find(r => r.kind === 'pipeline');
    assert.equal(pipe.outcome, 'review_pending');
    assert.deepEqual(pipe.skipped_not_offered.map(s => s.profile), ['agy-argon']);
    const text = readFileSync(join(outDir, 'P1.summary.md'), 'utf8');
    assert.match(text, /review pending: agy-review \(provider_limit\)/);
    assert.doesNotMatch(text, /review pending:.*agy-argon/);
  });

  it('review pending names a cooling reviewer and a not-offered one', () => {
    const logDir = join(atomicHome, 'delegate');
    mkdirSync(logDir, { recursive: true });
    const completed = new Date(Date.now() - 60000).toISOString().replace('Z', '+00:00');
    writeFileSync(join(logDir, 'runs.jsonl'), JSON.stringify({
      kind: 'run', id: 'OLD', role: 'review', executor: 'agy', model: HYDROGEN_HIGH,
      family: 'gemini', started: completed, completed, duration_s: 1, failure: 'provider_limit',
    }) + '\n');
    const env = steps([{ FAKE_COMMIT_FILE: 'feature.txt' }], { FAKE_AGY_MODELS: NO_CLAUDE });
    const res = runDelegate(pipelineArgs('codex', 'agy-review,agy-sonnet-review'), env);
    assert.equal(res.status, 1, res.stderr);
    const pipe = readLogRecords(atomicHome).find(r => r.kind === 'pipeline');
    assert.equal(pipe.outcome, 'review_pending');
    const text = readFileSync(join(outDir, 'P1.summary.md'), 'utf8');
    assert.match(text, /review pending: agy-review \(cooling until [^)]+\), agy-sonnet-review \(not offered: claude-sonnet-\*-medium not in agy models\)/);
  });

  it('agy launches the highest offered version of its pattern', () => {
    const res = runDelegate(['run', '--id', 'M1', '--task', 'catalogue', '--role', 'implement',
      '--profile', 'agy', '--cwd', repoDir, '--card', cardPath, '--out', outDir, '--confirmed'],
    { ...baseEnv, FAKE_AGY_MODELS: catalogue(['gemini-4-hydrogen-high', 'gemini-5-hydrogen-high']) });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(modelArg(), 'gemini-5-hydrogen-high');
    const rec = readLogRecords(atomicHome).find(r => r.kind === 'run');
    assert.equal(rec.model, 'gemini-5-hydrogen-high');
    // Text order would pick 9; the version is a tuple of integers, so 10 wins.
    const numeric = runDelegate(['run', '--id', 'M1B', '--task', 'catalogue', '--role', 'implement',
      '--profile', 'agy', '--cwd', repoDir, '--card', cardPath, '--out', outDir, '--confirmed'],
    { ...baseEnv, FAKE_AGY_MODELS: catalogue(['gemini-9-hydrogen-high', 'gemini-10-hydrogen-high']),
      DELEGATE_MODEL_CATALOG_TTL: '0' });
    assert.equal(numeric.status, 0, numeric.stderr);
    assert.equal(modelArg(), 'gemini-10-hydrogen-high');
  });

  it('agy-sonnet-review picks the highest offered Sonnet version', () => {
    const range = commitFeature();
    const offered = catalogue([
      'claude-sonnet-5-5-medium',
      'claude-sonnet-6-medium',
      'claude-opus-5-5-medium',
    ]);
    assert.equal(route({ FAKE_AGY_MODELS: offered }).profiles['agy-sonnet-review'].model,
      'claude-sonnet-6-medium');
    const res = runDelegate(['run', '--id', 'M2', '--task', 'catalogue', '--role', 'review',
      '--profile', 'agy-sonnet-review', '--cwd', repoDir, '--card', reviewCardPath,
      '--diff-range', range, '--out', outDir, '--confirmed', '--author-family', 'deepseek'],
    { ...baseEnv, FAKE_AGY_MODELS: offered, FAKE_STDOUT: REVIEW, FAKE_LAST_MESSAGE: REVIEW });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(modelArg(), 'claude-sonnet-6-medium');
    // As with Gemini, `sonnet-10` is above `sonnet-9` only as an integer tuple.
    const numeric = runDelegate(['run', '--id', 'M2B', '--task', 'catalogue', '--role', 'review',
      '--profile', 'agy-sonnet-review', '--cwd', repoDir, '--card', reviewCardPath,
      '--diff-range', range, '--out', outDir, '--confirmed', '--author-family', 'deepseek'],
    { ...baseEnv, FAKE_AGY_MODELS: catalogue(['claude-sonnet-9-medium', 'claude-sonnet-10-medium']),
      DELEGATE_MODEL_CATALOG_TTL: '0', FAKE_STDOUT: REVIEW, FAKE_LAST_MESSAGE: REVIEW });
    assert.equal(numeric.status, 0, numeric.stderr);
    assert.equal(modelArg(), 'claude-sonnet-10-medium');
  });

  it('a failing or unparsable catalogue keeps every fallback id and offers no skip', () => {
    for (const env of [{ FAKE_AGY_MODELS: undefined },
      { FAKE_AGY_MODELS: TODAY, FAKE_AGY_MODELS_EXIT: '1' },
      { FAKE_AGY_MODELS: 'Fetching available models...\nnot an id label line\n' }]) {
      const out = route(env);
      assert.equal(out.profiles.agy.model, HYDROGEN_HIGH, JSON.stringify(env));
      assert.equal(out.profiles['agy-argon'].model, ARGON, JSON.stringify(env));
      assert.equal(out.profiles['agy-argon'].offered, null, JSON.stringify(env));
      const text = runDelegate(['route', '--role', 'implement'], { ...baseEnv, ...env });
      assert.doesNotMatch(text.stdout, /not offered:/);
    }
  });

  it('caches the catalogue for the TTL and asks again when the TTL is 0', () => {
    // `profiles` asks no quota, so it needs no sign-in check on top of the list.
    const profiles = (extra) => assert.equal(runDelegate(['profiles'], extra).status, 0);
    const env = { ...baseEnv, FAKE_AGY_MODELS: TODAY, FAKE_AGY_MODELS_COUNT: countFile };
    profiles(env);
    assert.equal(modelsCount(), 1);
    profiles(env);
    assert.equal(modelsCount(), 1);
    profiles({ ...env, DELEGATE_MODEL_CATALOG_TTL: '0' });
    assert.equal(modelsCount(), 2);
    profiles({ ...env, DELEGATE_MODEL_CATALOG_TTL: '0' });
    assert.equal(modelsCount(), 3);
  });

  it('expires the cached catalogue once the TTL has passed, without sleeping', () => {
    const env = {
      ...baseEnv, FAKE_AGY_MODELS: catalogue(['gemini-4-hydrogen-high']),
      DELEGATE_MODEL_CATALOG_TTL: '2h',
    };
    assert.equal(route(env).profiles.agy.model, 'gemini-4-hydrogen-high');
    // One hour after the fetch: still inside the two-hour TTL, so the new list is not read.
    assert.equal(route({
      ...env, DELEGATE_NOW: '2026-11-20T16:00:00Z',
      FAKE_AGY_MODELS: catalogue(['gemini-6-hydrogen-high']),
    }).profiles.agy.model, 'gemini-4-hydrogen-high');
    // Three hours after it: the cached list is stale and the new one is read.
    assert.equal(route({
      ...env, DELEGATE_NOW: '2026-11-20T18:00:00Z',
      FAKE_AGY_MODELS: catalogue(['gemini-6-hydrogen-high']),
    }).profiles.agy.model, 'gemini-6-hydrogen-high');
  });

  it('groups any Gemini version and any Claude or GPT id by family', () => {
    const script = ('import sys; sys.path.insert(0, sys.argv[1]); '
      + 'from delegate_lib.availability import agy_pool; '
      + 'print(agy_pool(sys.argv[2])); print(agy_pool(sys.argv[3]))');
    const res = spawnSync(PYTHON3, ['-B', '-c', script, dirname(DELEGATE_PY),
      'gemini-5-neon-high', 'claude-opus-6-high'], {
      encoding: 'utf8',
      env: { ...process.env, ATOMIC_SKILLS_HOME: atomicHome },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split('\n'), ['gemini', 'claude-gpt']);
  });
});

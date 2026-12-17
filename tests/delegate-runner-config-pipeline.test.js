import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  git,
  initGitRepo,
  makeFakeBin,
  runDelegate,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

const FLASH_MODEL = 'opencode-go/deepseek-v4.1-flash';
const HY4_FLASH_MODEL = 'opencode-go/hy4-flash';
const SAVANT_MODEL = 'opencode-go/subq-savant-1.4-free';
const CODEX_MODEL = 'gpt-6.1-sol';
const CLEAN_REVIEW = 'All good.\nTOTAL major=0 medium=0 minor=0\n';

describe('delegate.py pipeline reads the layered route config', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let seqDir;
  let outDir;
  let cardPath;
  let reviewCardPath;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-config-pipeline-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const fakes = makeFakeBin(root);

    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task CFG-1\nImplement feature X.\n');

    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(
      reviewCardPath,
      '# Review CFG-1\nReview the diff `git diff {{DIFF_RANGE}}`\nTOTAL major=0 medium=0 minor=0\n',
    );

    seqDir = join(root, 'seq');
    mkdirSync(seqDir, { recursive: true });

    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_OPENCODE_MODEL: undefined,
      DELEGATE_CODEX_MODEL: undefined,
      DELEGATE_COOLDOWN_CODEX: undefined,
      DELEGATE_COOLDOWN_OPENCODE: undefined,
      DELEGATE_COOLDOWN_AGY: undefined,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function projectPath(name = 'delegate.json') {
    return join(repoDir, '.atomic-skills', name);
  }

  function writeProject(value, name = 'delegate.json') {
    const path = projectPath(name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
    return path;
  }

  function pipelineArgs(extra = [], cwd = repoDir) {
    return ['pipeline', '--id', 'CFG-1', '--task', 'config route', '--role', 'implement',
      '--cwd', cwd, '--card', cardPath, '--gate', 'true',
      '--review-card', reviewCardPath, '--out', outDir, '--confirmed', ...extra];
  }

  function steps(configs) {
    configs.forEach((cfg, i) => writeFileSync(join(seqDir, `step_${i}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: seqDir };
  }

  function cleanReview() {
    return { FAKE_STDOUT: CLEAN_REVIEW, FAKE_LAST_MESSAGE: CLEAN_REVIEW };
  }

  function runRecords() {
    return readLogRecords(atomicHome).filter((r) => r.kind === 'run');
  }

  function pipelineRecord() {
    return readLogRecords(atomicHome).filter((r) => r.kind === 'pipeline').at(-1);
  }

  function argv(index) {
    return JSON.parse(readFileSync(join(seqDir, `argv_${index}.json`), 'utf8'));
  }

  it('fills both routes from the project config when no route flag is given', () => {
    writeProject({
      executor_routes: { default: ['flash'] },
      review_routes: { default: ['codex-review'] },
    });
    const res = runDelegate(pipelineArgs(), steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, cleanReview()]));
    assert.equal(res.status, 0, res.stderr);
    const runs = runRecords();
    const executor = runs.find((r) => r.role === 'implement');
    const reviewer = runs.find((r) => r.role === 'review');
    assert.equal(executor.executor, 'opencode');
    assert.equal(executor.model, FLASH_MODEL);
    assert.equal(reviewer.executor, 'codex');
    assert.equal(reviewer.model, CODEX_MODEL);
    // The fake CLIs are launched with the model of the profile the config chose.
    assert.equal(argv(0)[argv(0).indexOf('-m') + 1], FLASH_MODEL);
    assert.equal(argv(1)[argv(1).indexOf('--model') + 1], CODEX_MODEL);
    const pipe = pipelineRecord();
    assert.equal(pipe.executor_profile, 'flash');
    assert.equal(pipe.reviewer_profile, 'codex-review');
    assert.deepEqual(pipe.route, ['flash']);
    assert.deepEqual(pipe.review_route, ['codex-review']);
    assert.equal(pipe.outcome, 'reviewed');
  });

  it('an explicit --route and --review-route win over the file', () => {
    writeProject({
      executor_routes: { default: ['flash'] },
      review_routes: { default: ['codex-review'] },
    });
    const res = runDelegate(
      pipelineArgs(['--route', 'hy4-flash', '--review-route', 'savant-review']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, cleanReview()]),
    );
    assert.equal(res.status, 0, res.stderr);
    const runs = runRecords();
    const executor = runs.find((r) => r.role === 'implement');
    const reviewer = runs.find((r) => r.role === 'review');
    assert.equal(executor.executor, 'opencode');
    assert.equal(executor.model, HY4_FLASH_MODEL);
    assert.equal(reviewer.executor, 'opencode');
    assert.equal(reviewer.model, SAVANT_MODEL);
    assert.equal(argv(0)[argv(0).indexOf('-m') + 1], HY4_FLASH_MODEL);
    assert.equal(argv(1)[argv(1).indexOf('-m') + 1], SAVANT_MODEL);
    const pipe = pipelineRecord();
    assert.equal(pipe.executor_profile, 'hy4-flash');
    assert.equal(pipe.reviewer_profile, 'savant-review');
  });

  it('an explicit route leaves only the review route to the config', () => {
    writeProject({
      executor_routes: { default: ['flash'] },
      review_routes: { default: ['codex-review'] },
    });
    const res = runDelegate(
      pipelineArgs(['--route', 'hy4-flash']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, cleanReview()]),
    );
    assert.equal(res.status, 0, res.stderr);
    const runs = runRecords();
    assert.equal(runs.find((r) => r.role === 'implement').model, HY4_FLASH_MODEL);
    assert.equal(runs.find((r) => r.role === 'review').model, CODEX_MODEL);
    assert.equal(pipelineRecord().executor_profile, 'hy4-flash');
    assert.equal(pipelineRecord().reviewer_profile, 'codex-review');
  });

  it('--risk high takes executor_routes.open_design when it is set', () => {
    writeProject({
      executor_routes: { default: ['hy4-flash'], open_design: ['flash'] },
      review_routes: { default: ['codex-review'] },
    });
    const res = runDelegate(
      pipelineArgs(['--risk', 'high']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, cleanReview()]),
    );
    assert.equal(res.status, 0, res.stderr);
    const executor = runRecords().find((r) => r.role === 'implement');
    assert.equal(executor.executor, 'opencode');
    assert.equal(executor.model, FLASH_MODEL);
    assert.equal(pipelineRecord().executor_profile, 'flash');
  });

  it('an invalid config exits 2 before any run record is written', () => {
    const path = writeProject({ executor_routes: { default: ['nope'] } });
    const res = runDelegate(pipelineArgs(), steps([{ FAKE_COMMIT_FILE: 'feature.txt' }]));
    assert.equal(res.status, 2, res.stderr);
    assert.ok(res.stderr.includes(path), res.stderr);
    assert.ok(res.stderr.includes('executor_routes.default'), res.stderr);
    assert.match(res.stderr, /nope/);
    assert.doesNotMatch(res.stderr, /Traceback/);
    assert.throws(() => readLogRecords(atomicHome), { code: 'ENOENT' });
  });

  it('an invalid config exits 2 even when both route flags are given', () => {
    const path = writeProject({ executor_routes: { default: ['nope'] } });
    const res = runDelegate(
      pipelineArgs(['--route', 'hy4-flash', '--review-route', 'savant-review']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, cleanReview()]),
    );
    assert.equal(res.status, 2, res.stderr);
    assert.ok(res.stderr.includes(path), res.stderr);
    assert.ok(res.stderr.includes('executor_routes.default'), res.stderr);
    assert.match(res.stderr, /nope/);
    assert.doesNotMatch(res.stderr, /Traceback/);
    assert.throws(() => readLogRecords(atomicHome), { code: 'ENOENT' });
  });

  it('--cwd in a linked worktree reads the main checkout project file', () => {
    const linked = join(root, 'linked');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/config-pipeline', linked);
    const path = writeProject({
      executor_routes: { default: ['flash'] },
      review_routes: { default: ['codex-review'] },
    });
    const res = runDelegate(
      pipelineArgs([], linked),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, cleanReview()]),
    );
    assert.equal(res.status, 0, res.stderr);
    const executor = runRecords().find((r) => r.role === 'implement');
    assert.equal(executor.executor, 'opencode');
    assert.equal(executor.model, FLASH_MODEL);
    assert.equal(pipelineRecord().executor_profile, 'flash');
    assert.ok(path.startsWith(repoDir));
  });
});

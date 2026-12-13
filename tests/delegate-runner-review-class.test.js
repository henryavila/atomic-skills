import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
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
  initGitRepo,
  makeFakeBin,
  runDelegate,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

// Only Codex reviews with a shell: the Claude Code profiles have the read-only
// tools (no shell), and an Antigravity reviewer may run only read-only git.
const SHELL_REVIEWERS = ['codex-review', 'claude-review'];

describe('delegate.py review classes', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let cardPath;
  let reviewCardPath;
  let seqDir;
  let outDir;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-class-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const fakes = makeFakeBin(root, ['opencode', 'codex', 'agy', 'claude']);

    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task P1\nImplement feature X.\n');

    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(
      reviewCardPath,
      '# Review P1\nReview the diff `git diff {{DIFF_RANGE}}`\nTOTAL major=0 medium=0 minor=0\n',
    );

    seqDir = join(root, 'seq');
    mkdirSync(seqDir, { recursive: true });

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
      FAKE_STDOUT: 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n',
      FAKE_LAST_MESSAGE: 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const LIMIT = { FAKE_EXIT: '1', FAKE_STDERR: 'ERROR: usage limit reached. Resets in 2h0m0s.\n' };
  const OK = {
    FAKE_STDOUT: 'R01 | medium | feature.txt:1 | bug | test | fix it\nTOTAL major=0 medium=1 minor=0\n',
    FAKE_LAST_MESSAGE: 'R01 | medium | feature.txt:1 | bug | test | fix it\nTOTAL major=0 medium=1 minor=0\n',
  };

  function pipelineArgs(extra = []) {
    return ['pipeline', '--id', 'P1', '--task', 'review class case', '--role', 'implement',
      '--cwd', repoDir, '--card', cardPath, '--route', 'flash', '--gate', 'true',
      '--review-card', reviewCardPath, '--review-route', 'codex-review,agy-review',
      '--out', outDir, '--confirmed', ...extra];
  }
  function steps(configs) {
    rmSync(seqDir, { recursive: true, force: true });
    mkdirSync(seqDir, { recursive: true });
    configs.forEach((cfg, i) => writeFileSync(join(seqDir, `step_${i}.json`), JSON.stringify(cfg)));
    return { ...baseEnv, FAKE_SEQ_DIR: seqDir };
  }
  function pendingFile() { return join(atomicHome, 'delegate', 'pending', 'repo', 'P1.json'); }
  function reviewRuns(recs) { return recs.filter((rec) => rec.kind === 'run' && rec.role === 'review'); }
  function route(args) {
    const res = runDelegate(['route', '--role', 'implement', '--json', ...args], baseEnv);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }

  it('a fidelity review is run by a reviewer with a shell and lists the skipped profiles', () => {
    const res = runDelegate(
      pipelineArgs(['--review-class', 'fidelity', '--review-route', 'agy-review,codex-review']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, OK]),
    );
    assert.equal(res.status, 0, res.stderr);
    const recs = readLogRecords(atomicHome);
    const pipeRec = recs.at(-1);
    assert.equal(pipeRec.review_class, 'fidelity');
    assert.deepEqual(pipeRec.skipped_review_class, ['agy-review']);
    assert.equal(pipeRec.reviewer_profile, 'codex-review');
    assert.equal(reviewRuns(recs).length, 1);
  });

  it('a fidelity review with no reviewer with a shell ends no_reviewer and launches none', () => {
    const res = runDelegate(
      pipelineArgs(['--review-class', 'fidelity', '--review-route', 'agy-review,agy-sonnet-review']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }]),
    );
    assert.equal(res.status, 1, res.stderr);
    const recs = readLogRecords(atomicHome);
    assert.equal(reviewRuns(recs).length, 0);
    const pipeRec = recs.at(-1);
    assert.equal(pipeRec.outcome, 'no_reviewer');
    assert.equal(pipeRec.error,
      'review class fidelity: no fidelity reviewer in the review route (codex-review, claude-review)');
    assert.deepEqual(pipeRec.skipped_review_class, ['agy-review', 'agy-sonnet-review']);
  });

  it('a fidelity review takes the Sonnet reviewer, which has a shell, with the operator\'s yes ((k))', () => {
    const res = runDelegate(
      pipelineArgs(['--review-class', 'fidelity', '--review-route', 'claude-review',
        '--allow-claude-review']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, OK]),
    );
    assert.equal(res.status, 0, res.stderr);
    const recs = readLogRecords(atomicHome);
    assert.equal(reviewRuns(recs).length, 1);
    const pipeRec = recs.at(-1);
    assert.equal(pipeRec.reviewer_profile, 'claude-review');
    assert.equal(pipeRec.skipped_review_class, undefined);
  });

  it('a fidelity review never takes Haiku: a fidelity card is high risk', () => {
    const res = runDelegate(
      pipelineArgs(['--review-class', 'fidelity', '--review-route', 'claude-haiku-review',
        '--allow-claude-review']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }]),
    );
    assert.equal(res.status, 1, res.stderr);
    const recs = readLogRecords(atomicHome);
    assert.equal(reviewRuns(recs).length, 0);
    const pipeRec = recs.at(-1);
    assert.equal(pipeRec.outcome, 'no_reviewer');
    assert.deepEqual(pipeRec.skipped_review_class, ['claude-haiku-review']);
  });

  it('a pipeline without --review-class logs logic and normal and reviews as today', () => {
    const res = runDelegate(pipelineArgs(), steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, OK]));
    assert.equal(res.status, 0, res.stderr);
    const recs = readLogRecords(atomicHome);
    const pipeRec = recs.at(-1);
    assert.equal(pipeRec.review_class, 'logic');
    assert.equal(pipeRec.risk, 'normal');
    assert.equal(pipeRec.reviewer_profile, 'codex-review');
    assert.equal(reviewRuns(recs).length, 1);
  });

  it('route --review-class fidelity is high risk and keeps only reviewers with a shell', () => {
    const out = route(['--review-class', 'fidelity']);
    assert.equal(out.risk, 'high');
    assert.equal(out.review_class, 'fidelity');
    for (const profiles of Object.values(out.review_routes)) {
      for (const profile of profiles) {
        assert.ok(SHELL_REVIEWERS.includes(profile), `${profile} in ${profiles}`);
      }
    }
  });

  it('route --review-class fidelity warns when an executor has no reviewer with a shell', () => {
    const out = route(['--review-class', 'fidelity']);
    const warning = out.warnings.find((line) => line.startsWith('codex: '));
    assert.ok(warning, JSON.stringify(out.warnings));
    assert.match(warning, /no fidelity reviewer in the review route/);
    // The cheap reviewer of a fidelity card is Sonnet, which may take it.
    assert.match(warning, /the cheap reviewer claude-review can review with the operator's yes/);
  });

  it('route --review-class mechanical starts every review route with the cheap reviewer', () => {
    const out = route(['--review-class', 'mechanical']);
    assert.equal(out.risk, 'normal');
    assert.equal(out.review_class, 'mechanical');
    for (const profiles of Object.values(out.review_routes)) {
      assert.equal(profiles[0], 'claude-haiku-review', JSON.stringify(out.review_routes));
      assert.equal(profiles.filter((profile) => profile === 'claude-haiku-review').length, 1);
    }
  });

  it('a fidelity fix round keeps only the reviewers with a shell', () => {
    const MAJOR = {
      FAKE_STDOUT: 'R01 | major | feature.txt:1 | bug | test | fix it\nTOTAL major=1 medium=0 minor=0\n',
      FAKE_LAST_MESSAGE: 'R01 | major | feature.txt:1 | bug | test | fix it\nTOTAL major=1 medium=0 minor=0\n',
    };
    const res = runDelegate(
      pipelineArgs(['--review-class', 'fidelity', '--review-route', 'codex-review,agy-sonnet-review']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, MAJOR, { FAKE_COMMIT_FILE: 'fix.txt' }, LIMIT]),
    );
    assert.equal(res.status, 1, res.stderr);
    const recs = readLogRecords(atomicHome);
    assert.deepEqual(reviewRuns(recs).map((rec) => rec.executor),
      ['codex', 'codex'], 'the follow-up review never takes a reviewer without a shell');
    const pipeRec = recs.at(-1);
    assert.equal(pipeRec.fix_round.state, 'not_reviewed');
    assert.equal(pipeRec.reviewer_profile, 'codex-review');
  });

  it('review-pending applies the fidelity filter and does not launch the skipped reviewer', () => {
    const left = runDelegate(
      pipelineArgs(['--review-class', 'fidelity', '--review-route', 'agy-review,codex-review']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT]),
    );
    assert.equal(left.status, 1, left.stderr);
    const pending = JSON.parse(readFileSync(pendingFile(), 'utf8'));
    assert.equal(pending.review_class, 'fidelity');
    assert.deepEqual(pending.review_route, ['agy-review', 'codex-review']);

    const before = readLogRecords(atomicHome).length;
    const res = runDelegate(['review-pending', '--id', 'P1', '--confirmed'], steps([OK]));
    assert.equal(res.status, 0, res.stderr);
    const recs = readLogRecords(atomicHome).slice(before);
    assert.equal(reviewRuns(recs).length, 1);
    const pipeRec = recs.at(-1);
    assert.equal(pipeRec.reviewer_profile, 'codex-review');
    assert.equal(pipeRec.review_class, 'fidelity');
    assert.equal(pipeRec.risk, 'normal');
  });
});

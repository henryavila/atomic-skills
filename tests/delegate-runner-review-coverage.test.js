import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import {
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
  initGitRepo,
  makeFakeBin,
  runDelegate,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

// A Claude reviewer is the last reserve of a review route. When only one other
// family stands before it, one provider limit sends every review to Claude:
// in the sda, 47 of 99 reviews went to claude-review behind codex-review alone.
const SHORT_SDA_ROUTE = 'short review route for deepseek work: 1 non-Claude family (openai) '
  + 'before claude-review; add hy4-flash-review, savant-review, agy-review before it, '
  + 'or say why the route stays short';

describe('delegate.py short review route warning', () => {
  let root;
  let atomicHome;
  let repoDir;
  let outDir;
  let cardPath;
  let reviewCardPath;
  let seqDir;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-coverage-')));
    atomicHome = join(root, 'atomic-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    seqDir = join(root, 'seq');
    for (const dir of [atomicHome, join(root, 'empty-home'), repoDir, seqDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task P1\nImplement feature X.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath, '# Review P1\nReview the diff `git diff {{DIFF_RANGE}}`\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function env(names = ['opencode', 'codex', 'agy', 'claude']) {
    const fakes = makeFakeBin(join(root, names.join('-')), names);
    return {
      // Only the fakes: a real CLI further down the PATH would count as usable.
      PATH: `${fakes.binDir}:/usr/bin:/bin`,
      HOME: join(root, 'empty-home'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_CODEX_MODEL: undefined,
      DELEGATE_OPENCODE_MODEL: undefined,
      DELEGATE_NO_FALLBACK_PATHS: '1',
      FAKE_STDOUT: 'RAN | node --test | exit 0\nFINDINGS 0\n',
      FAKE_LAST_MESSAGE: 'RAN | node --test | exit 0\nFINDINGS 0\n',
    };
  }
  let commits = 0;
  function pipeline(reviewRoute) {
    rmSync(seqDir, { recursive: true, force: true });
    mkdirSync(seqDir, { recursive: true });
    // A new file each time, so every pipeline has a diff to review.
    writeFileSync(join(seqDir, 'step_0.json'), JSON.stringify({ FAKE_COMMIT_FILE: `feature-${++commits}.txt` }));
    return runDelegate(['pipeline', '--id', 'P1', '--task', 'coverage case', '--role', 'implement',
      '--cwd', repoDir, '--card', cardPath, '--route', 'flash', '--gate', 'true',
      '--review-card', reviewCardPath, '--review-route', reviewRoute, '--allow-claude-review',
      '--out', outDir, '--confirmed'], { ...env(), FAKE_SEQ_DIR: seqDir });
  }
  function route(args, names) {
    const res = runDelegate(['route', '--role', 'implement', '--json', ...args], env(names));
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout).warnings.filter((w) => w.startsWith('short review route'));
  }

  it('pipeline warns on stderr, in the summary and on the record when Claude follows one family only', () => {
    const res = pipeline('codex-review,claude-review');
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stderr.includes(`delegate: warning: ${SHORT_SDA_ROUTE}\n`), res.stderr);
    const summary = readFileSync(join(outDir, 'P1.summary.md'), 'utf8');
    assert.ok(summary.includes(`\n- warning: ${SHORT_SDA_ROUTE}\n`), summary);
    const rec = readLogRecords(atomicHome).filter((r) => r.kind === 'pipeline').at(-1);
    assert.equal(rec.short_review_route, true);
    assert.equal(rec.reviewer_profile, 'codex-review', 'the warning changes nothing in the run');
  });

  it('pipeline says nothing when two other families come before Claude, or when no Claude reviewer is named', () => {
    for (const reviewRoute of ['codex-review,agy-review,claude-review', 'codex-review']) {
      rmSync(outDir, { recursive: true, force: true });
      const res = pipeline(reviewRoute);
      assert.equal(res.status, 0, `${reviewRoute}: ${res.stdout}\n${res.stderr}`);
      assert.doesNotMatch(res.stderr, /short review route/);
      const rec = readLogRecords(atomicHome).filter((r) => r.kind === 'pipeline').at(-1);
      assert.equal(rec.short_review_route, undefined, reviewRoute);
    }
  });

  it('route warns when only one other family can review now before the cheap reviewer', () => {
    // No opencode and no agy: codex-review is the only other family usable now,
    // and agy-sonnet-review, out of use, is passed over for claude-haiku-review.
    const warnings = route([], ['codex', 'claude']);
    assert.ok(warnings.includes('short review route for tencent work: 1 non-Claude family usable now '
      + '(openai) before claude-haiku-review; out of use now: flash-review, savant-review, agy-review'),
    JSON.stringify(warnings));
    assert.ok(warnings.includes('short review route for deepseek work: 1 non-Claude family usable now '
      + '(openai) before claude-haiku-review; out of use now: hy4-flash-review, savant-review, agy-review'),
    JSON.stringify(warnings));
  });

  it('route says nothing for a mechanical or fidelity review, or when the other families are usable', () => {
    assert.deepEqual(route(['--review-class', 'mechanical'], ['codex', 'claude']), []);
    assert.deepEqual(route(['--review-class', 'fidelity'], ['codex', 'claude']), []);
    assert.deepEqual(route([], ['opencode', 'codex', 'agy', 'claude']), []);
  });

  it('counts families, not profiles, and never the author family', () => {
    const code = `import json, sys
sys.path.insert(0, sys.argv[1])
from delegate_lib.review_coverage import families_before_claude, short_review_route
print(json.dumps([
  families_before_claude("deepseek", ["flash-review", "codex-review", "claude-review"]),
  families_before_claude("tencent", ["agy-review", "agy-argon-review", "codex-review", "claude-review"]),
  short_review_route("openai", ["claude-review"]),
  short_review_route("openai", ["agy-review", "claude-review"]),
  short_review_route("deepseek", ["codex-review", "agy-review"]),
]))
`;
    const out = JSON.parse(execFileSync(PYTHON3, ['-c', code, join(REPO_ROOT, 'skills/shared/delegate-assets')],
      { encoding: 'utf8' }));
    assert.deepEqual(out[0], [['openai'], 'claude-review']);
    assert.deepEqual(out[1], [['gemini', 'openai'], 'claude-review']);
    assert.equal(out[2], 'short review route for openai work: 0 non-Claude families (none) before '
      + 'claude-review; add agy-review before it, or say why the route stays short');
    assert.equal(out[3], null, 'the default route of Codex work has no other family to add');
    assert.equal(out[4], null, 'no Claude reviewer in the route');
  });

  it('route reads the whole reordered route and leaves a route short by design alone', () => {
    const code = `import json, sys
sys.path.insert(0, sys.argv[1])
from delegate_lib.review_coverage import short_review_route
usable = {"codex-review", "agy-sonnet-review", "claude-haiku-review"}
print(json.dumps([
  short_review_route("deepseek", ["codex-review", "agy-sonnet-review", "hy4-flash-review", "savant-review",
                                  "agy-review", "claude-haiku-review"], lambda p: p in usable),
  short_review_route("openai", ["agy-review", "agy-sonnet-review", "claude-haiku-review"],
                     lambda p: p == "claude-haiku-review"),
]))
`;
    const out = JSON.parse(execFileSync(PYTHON3, ['-c', code, join(REPO_ROOT, 'skills/shared/delegate-assets')],
      { encoding: 'utf8' }));
    assert.equal(out[0], 'short review route for deepseek work: 1 non-Claude family usable now (openai) '
      + 'before agy-sonnet-review; out of use now: hy4-flash-review, savant-review, agy-review',
    'a reviewer out of use that the quota order put after the Claude reviewer still counts');
    assert.equal(out[1], null, 'Codex work has only Gemini besides Claude: nothing to wait for');
  });
});

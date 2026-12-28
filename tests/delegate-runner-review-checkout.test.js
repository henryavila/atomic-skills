import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { setTimeout as tick } from 'node:timers/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  git, initGitRepo, makeFakeBin, readLogRecords, runDelegate, runDelegateAsync,
} from './helpers/delegate-runner-kit.js';

// The files a reviewer opens are those of the tip of the range, whatever the
// caller has checked out, and nothing of the caller's tree is touched.

const CLEAN = 'RAN | node --test | exit 0\nFINDINGS 0\n';
const LIMIT = { FAKE_EXIT: '1', FAKE_STDERR: 'ERROR: usage limit reached. Resets in 2h0m0s.\n' };

describe('delegate.py review reads the tip of the range', () => {
  let root;
  let repoDir;
  let scratch;
  let seen;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-review-tip-')));
    repoDir = join(root, 'repo');
    scratch = join(root, 'scratch');
    seen = join(root, 'seen.json');
    for (const dir of [repoDir, scratch, join(root, 'home'), join(root, 'atomic')]) mkdirSync(dir);
    initGitRepo(repoDir);
    git(repoDir, 'checkout', '-q', '-b', 'feature');
    mkdirSync(join(repoDir, 'pkg'));
    writeFileSync(join(repoDir, 'pkg', 'only-on-feature.txt'), 'the feature version\n');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-qm', 'feature work');
    git(repoDir, 'checkout', '-q', 'main');
    const { binDir } = makeFakeBin(root, ['codex', 'agy', 'opencode', 'claude']);
    baseEnv = {
      PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'home'), ATOMIC_SKILLS_HOME: join(root, 'atomic'), TMPDIR: scratch,
      DELEGATE_NO_FALLBACK_PATHS: '1', DELEGATE_PEAK_WINDOWS: '',
      FAKE_CAT_FILE: 'pkg/only-on-feature.txt', FAKE_CAT_OUTPUT: seen,
      FAKE_STDOUT: CLEAN, FAKE_LAST_MESSAGE: CLEAN,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const reviewArgs = (range, cwd = repoDir) => ['review', '--kind', 'code', '--id', 'RV1',
    '--cwd', cwd, '--diff-range', range, '--author-family', 'anthropic',
    '--review-route', 'codex-review', '--out', join(root, 'out'), '--confirmed'];
  const review = (range, env = {}, cwd = repoDir) => runDelegate(
    reviewArgs(range, cwd), { ...baseEnv, ...env }, cwd);
  const opened = () => JSON.parse(readFileSync(seen, 'utf8'));
  const card = (out) => readFileSync(join(out.review_file, '..', 'review-card.md'), 'utf8');
  function assertNothingLeft() {
    assert.equal(git(repoDir, 'worktree', 'list').split('\n').length, 1);
    assert.deepEqual(readdirSync(scratch), []);
  }

  it('opens the files of a branch that is not checked out, and removes its copy', () => {
    const res = review('main...feature');
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(opened().text, 'the feature version\n');
    assert.notEqual(opened().cwd, repoDir);
    assert.equal(out.isolated, true);
    assert.equal(out.reviewed_commit, git(repoDir, 'rev-parse', 'feature'));
    assert.equal(out.project, 'repo');
    assert.equal(git(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.match(card(out), /temporary checkout/);
    assertNothingLeft();
  });

  it('keeps the meaning of HEAD and of an empty end when the review runs elsewhere', () => {
    for (const range of ['HEAD...feature', '..feature', 'HEAD..feature']) {
      const res = review(range);
      assert.equal(res.status, 0, `${range}: ${res.stderr}`);
      assert.equal(JSON.parse(res.stdout).outcome, 'reviewed', range);
      assert.equal(opened().text, 'the feature version\n', range);
    }
    assertNothingLeft();
  });

  it('reviews in place when the clean tree already has the tip', () => {
    git(repoDir, 'checkout', '-q', 'feature');
    const res = review('main...');
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.isolated, false);
    assert.equal(out.reviewed_commit, git(repoDir, 'rev-parse', 'HEAD'));
    assert.equal(opened().cwd, repoDir);
    assert.doesNotMatch(card(out), /temporary checkout/);
  });

  it('does not show uncommitted edits to the reviewer, nor touch them', () => {
    git(repoDir, 'checkout', '-q', 'feature');
    const file = join(repoDir, 'pkg', 'only-on-feature.txt');
    writeFileSync(file, 'uncommitted edit\n');
    writeFileSync(join(repoDir, 'untracked.txt'), 'mine\n');
    const before = git(repoDir, 'status', '--porcelain');
    const res = review('main...HEAD');
    assert.equal(res.status, 0, res.stderr);
    assert.equal(opened().text, 'the feature version\n');
    assert.equal(readFileSync(file, 'utf8'), 'uncommitted edit\n');
    assert.equal(git(repoDir, 'status', '--porcelain'), before);
    assert.equal(git(repoDir, 'stash', 'list'), '');
    assertNothingLeft();
  });

  it('starts the reviewer in the same folder of the project as --cwd', () => {
    git(repoDir, 'checkout', '-q', 'feature');
    writeFileSync(join(repoDir, 'untracked.txt'), 'mine\n');
    const res = review('main...HEAD', { FAKE_CAT_FILE: 'only-on-feature.txt' }, join(repoDir, 'pkg'));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(opened().text, 'the feature version\n');
    assertNothingLeft();
  });

  it('removes the copy when no reviewer finishes and when a reviewer writes in it', () => {
    const limited = review('main...feature', LIMIT);
    assert.equal(limited.status, 1, limited.stderr);
    assert.equal(JSON.parse(limited.stdout).outcome, 'review_pending');
    assertNothingLeft();

    rmSync(join(root, 'atomic'), { recursive: true });
    const wrote = review('main...feature', { FAKE_TOUCH_FILE: 'stray.txt' });
    assert.equal(wrote.status, 1, wrote.stderr);
    assert.match(JSON.parse(wrote.stdout).error, /review_wrote/);
    assert.equal(existsSync(join(repoDir, 'stray.txt')), false);
    assertNothingLeft();
  });

  it('removes the copy when the review is stopped by a signal', async () => {
    const ready = join(root, 'ready');
    const running = runDelegateAsync(reviewArgs('main...feature'),
      { ...baseEnv, FAKE_READY_FILE: ready, FAKE_WAIT_FILE: join(root, 'never'), FAKE_WAIT_TIMEOUT: '60' },
      repoDir);
    while (!existsSync(ready) && running.child.exitCode === null) await tick(20);
    running.child.kill('SIGTERM');
    const res = await running.done;
    assert.notEqual(res.status, 0);
    assertNothingLeft();
  });

  it('refuses a range that names no commit before launching anything', () => {
    const res = review('main...no-such-branch');
    assert.equal(res.status, 2, res.stdout);
    assert.match(res.stderr, /--diff-range/);
    assert.equal(existsSync(seen), false);
    assertNothingLeft();
  });

  it('logs the run under the repository of --cwd', () => {
    assert.equal(review('main...feature').status, 0);
    const records = readLogRecords(join(root, 'atomic'));
    assert.deepEqual(records.map((record) => [record.kind, record.repo, record.project]),
      [['run', 'repo', 'repo'], ['review', 'repo', 'repo']]);
  });
});

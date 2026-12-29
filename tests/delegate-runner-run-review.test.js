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

// A standalone `run --role review` of a range reads a copy of its tip, so work
// that goes on in the caller's folder never discards the answer, and its
// record always says whose work was read.

const CLEAN = 'RAN | node --test | exit 0\nFINDINGS 0\n';

describe('delegate.py run --role review', () => {
  let root;
  let repoDir;
  let scratch;
  let seen;
  let card;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-run-review-')));
    repoDir = join(root, 'repo');
    scratch = join(root, 'scratch');
    seen = join(root, 'seen.json');
    card = join(root, 'card.md');
    for (const dir of [repoDir, scratch, join(root, 'home'), join(root, 'atomic')]) mkdirSync(dir);
    writeFileSync(card, '# Review the diff\n');
    initGitRepo(repoDir);
    git(repoDir, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(repoDir, 'work.txt'), 'the committed version\n');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-qm', 'feature work');
    const { binDir } = makeFakeBin(root, ['codex', 'agy', 'opencode', 'claude']);
    baseEnv = {
      PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'home'), ATOMIC_SKILLS_HOME: join(root, 'atomic'), TMPDIR: scratch,
      DELEGATE_NO_FALLBACK_PATHS: '1', DELEGATE_PEAK_WINDOWS: '',
      FAKE_CAT_FILE: 'work.txt', FAKE_CAT_OUTPUT: seen,
      FAKE_STDOUT: CLEAN, FAKE_LAST_MESSAGE: CLEAN,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const args = (extra = ['--diff-range', 'main...HEAD', '--author-family', 'anthropic']) => ['run',
    '--id', 'R1', '--task', 'review', '--role', 'review', '--profile', 'codex-review',
    '--cwd', repoDir, '--card', card, '--out', join(root, 'out'), '--confirmed', ...extra];
  const record = () => readLogRecords(join(root, 'atomic')).filter((r) => r.kind === 'run').at(-1);
  function assertNothingLeft() {
    assert.equal(git(repoDir, 'worktree', 'list').split('\n').length, 1);
    assert.deepEqual(readdirSync(scratch), []);
  }

  it('reads a copy of the tip even when the clean tree already has it', () => {
    const res = runDelegate(args(), baseEnv, repoDir);
    assert.equal(res.status, 0, res.stderr);
    const opened = JSON.parse(readFileSync(seen, 'utf8'));
    assert.equal(opened.text, 'the committed version\n');
    assert.notEqual(opened.cwd, repoDir);
    assert.equal(record().project, 'repo');
    assert.equal(record().isolated, true);
    assert.equal(record().reviewed_commit, git(repoDir, 'rev-parse', 'HEAD'));
    assert.match(readFileSync(record().prompt, 'utf8'), /temporary checkout/);
    assertNothingLeft();
  });

  it('keeps the answer when the caller commits while the review runs', async () => {
    const ready = join(root, 'ready');
    const go = join(root, 'go');
    const running = runDelegateAsync(args(),
      { ...baseEnv, FAKE_READY_FILE: ready, FAKE_WAIT_FILE: go, FAKE_WAIT_TIMEOUT: '60' }, repoDir);
    while (!existsSync(ready) && running.child.exitCode === null) await tick(20);
    writeFileSync(join(repoDir, 'next.txt'), 'the next task\n');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-qm', 'the next task');
    writeFileSync(go, '');
    const res = await running.done;
    assert.equal(res.status, 0, res.stderr);
    assert.equal(record().failure, 'none');
    assertNothingLeft();
  });

  it('still reports a reviewer that writes, and drops what it wrote', () => {
    const res = runDelegate(args(), { ...baseEnv, FAKE_TOUCH_FILE: 'stray.txt' }, repoDir);
    assert.equal(res.status, 1);
    assert.equal(record().failure, 'review_wrote');
    assert.equal(existsSync(join(repoDir, 'stray.txt')), false);
    assertNothingLeft();
  });

  it('reads a review with no range in the folder it was given', () => {
    const res = runDelegate(args(['--attach', card, '--author-family', 'anthropic']), baseEnv, repoDir);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(readFileSync(seen, 'utf8')).cwd, repoDir);
    assert.equal(record().isolated, undefined);
  });

  it('records the author family and refuses a review that does not name it', () => {
    const missing = runDelegate(args(['--diff-range', 'main...HEAD']), baseEnv, repoDir);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /--author-family/);
    assert.equal(existsSync(join(root, 'atomic', 'delegate', 'runs.jsonl')), false);
    assert.equal(runDelegate(args(), baseEnv, repoDir).status, 0);
    assert.equal(record().author_family, 'anthropic');
  });

  it('refuses a reviewer of the author family on a remote host too', () => {
    const res = runDelegate(
      args(['--diff-range', 'main...HEAD', '--author-family', 'openai', '--host', 'box']), baseEnv, repoDir);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /never of the family that wrote the code/);
  });
});

// Claude Code's sandbox needs bwrap and socat on Linux (code.claude.com/docs/en/sandbox-setup),
// and the Claude reviewers run with sandbox.failIfUnavailable: without them
// Claude Code refuses to start. The runner says so in `profiles` and `route`,
// skips such a reviewer without an attempt, stops a pipeline before the
// executor when no other reviewer is left, and names the refusal
// `sandbox_unavailable` when Claude Code prints it anyway.
import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  chmodSync,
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
  git,
  initGitRepo,
  makeFakeBin,
  pathWithoutSandbox,
  runDelegate,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

const SANDBOX_ERROR = 'Error: sandbox required but unavailable: sandbox is enabled but dependencies '
  + 'are missing: socat not installed · install missing tools (e.g. apt install bubblewrap socat) '
  + 'Refusing to start without a working sandbox (see sandbox.failIfUnavailable).\n';

describe('delegate.py Claude reviewer without its sandbox', {
  skip: process.platform === 'linux' ? false
    : 'bwrap and socat are what the sandbox needs on Linux; macOS needs nothing installed (@henryavila 2026-12-14; runs on Linux)',
}, () => {
  let root;
  let atomicHome;
  let repoDir;
  let fakeBin;
  let outDir;
  let seqDir;
  let argvFile;
  let cardPath;
  let reviewCardPath;
  let noSandboxPath;
  let withSandboxPath;

  const LIMIT = { FAKE_EXIT: '1', FAKE_STDERR: 'ERROR: usage limit reached. Resets in 2h0m0s.\n' };
  const REVIEW = 'R01 | minor | feature.txt:1 | nit | test | fix it\nTOTAL major=0 medium=0 minor=1\n';
  const OK = { FAKE_STDOUT: REVIEW, FAKE_LAST_MESSAGE: REVIEW };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-sbx-')));
    atomicHome = join(root, 'atomic-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    seqDir = join(root, 'seq');
    for (const dir of [atomicHome, repoDir, outDir, seqDir, join(root, 'home')]) {
      mkdirSync(dir, { recursive: true });
    }
    initGitRepo(repoDir);
    fakeBin = makeFakeBin(root, ['codex', 'agy', 'opencode', 'claude'], { sandbox: false }).binDir;
    // bwrap is there and socat is not: the case seen on 2026-12-14.
    writeFileSync(join(fakeBin, 'bwrap'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(fakeBin, 'bwrap'), 0o755);
    noSandboxPath = pathWithoutSandbox(root, fakeBin);
    const socatDir = join(root, 'socat-bin');
    mkdirSync(socatDir, { recursive: true });
    writeFileSync(join(socatDir, 'socat'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(socatDir, 'socat'), 0o755);
    withSandboxPath = `${noSandboxPath}:${socatDir}`;
    argvFile = join(root, 'argv.json');
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task CARD-1\nImplement feature X.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath,
      '# Review CARD-1\nReview the diff `git diff {{DIFF_RANGE}}`\nTOTAL major=0 medium=0 minor=0\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function env(extra = {}) {
    return {
      PATH: noSandboxPath, HOME: join(root, 'home'), ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '', DELEGATE_NO_FALLBACK_PATHS: '1', FAKE_ARGV_FILE: argvFile,
      DELEGATE_CODEX_MODEL: undefined, DELEGATE_CLAUDE_MODEL: undefined, ...OK, ...extra,
    };
  }
  function steps(configs, extra = {}) {
    rmSync(seqDir, { recursive: true, force: true });
    mkdirSync(seqDir, { recursive: true });
    configs.forEach((cfg, i) => writeFileSync(join(seqDir, `step_${i}.json`), JSON.stringify(cfg)));
    return env({ FAKE_SEQ_DIR: seqDir, ...extra });
  }
  function logRecords() {
    return existsSync(join(atomicHome, 'delegate', 'runs.jsonl')) ? readLogRecords(atomicHome) : [];
  }
  function commitFeature() {
    const base = git(repoDir, 'rev-parse', 'HEAD');
    writeFileSync(join(repoDir, 'feature.txt'), 'work\n');
    git(repoDir, 'add', 'feature.txt');
    git(repoDir, 'commit', '-m', 'feature');
    return `${base}...HEAD`;
  }
  function pipelineArgs(reviewRoute, extra = []) {
    return ['pipeline', '--id', 'P1', '--task', 'sandbox case', '--role', 'implement',
      '--cwd', repoDir, '--card', cardPath, '--route', 'flash', '--gate', 'true',
      '--review-card', reviewCardPath, '--review-route', reviewRoute, '--allow-claude-review',
      '--out', outDir, '--confirmed', ...extra];
  }

  it('profiles shows the sandbox state on both Claude lines and prints the install command', () => {
    const res = runDelegate(['profiles'], env());
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^claude-review \| claude \| \S+ \| anthropic \| found \| login=claude\.ai \(max\) \| sandbox=missing socat\b/m);
    assert.match(res.stdout, /^claude-haiku-review \| claude \| \S+ \| anthropic \| found \| login=claude\.ai \(max\) \| sandbox=missing socat\b/m);
    assert.match(res.stderr, /claude-review, claude-haiku-review cannot run: Claude Code's sandbox needs socat/);
    assert.match(res.stderr, /socat/);
    const ok = runDelegate(['profiles'], env({ PATH: withSandboxPath }));
    assert.match(ok.stdout, /^claude-review \| .* \| login=claude\.ai \(max\) \| sandbox=ok\b/m);
    assert.doesNotMatch(ok.stderr, /sandbox needs/);
  });

  it('route warns with the install command, and the JSON names the missing program', () => {
    const res = runDelegate(['route', '--role', 'implement'], env());
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^warning: claude-review, claude-haiku-review cannot run: Claude Code's sandbox needs socat, not installed on this machine; install/m);
    const out = JSON.parse(runDelegate(['route', '--role', 'implement', '--json'], env()).stdout);
    assert.equal(out.profiles['claude-review'].sandbox.ok, false);
    assert.deepEqual(out.profiles['claude-review'].sandbox.missing, ['socat']);
    assert.deepEqual(out.profiles['claude-review'].sandbox.packages, ['socat']);
    assert.equal(out.profiles['codex-review'].sandbox, null);
    assert.ok(out.warnings.some((w) => /Claude Code's sandbox needs socat/.test(w)), out.warnings.join('\n'));
    const ok = JSON.parse(runDelegate(['route', '--role', 'implement', '--json'],
      env({ PATH: withSandboxPath })).stdout);
    assert.equal(ok.profiles['claude-review'].sandbox.ok, true);
    assert.ok(!ok.warnings.some((w) => /sandbox needs/.test(w)));
  });

  it('a Claude review run is refused before launching, with the install command', () => {
    const range = commitFeature();
    const res = runDelegate(['run', '--id', 'C1', '--task', 'review', '--role', 'review',
      '--profile', 'claude-review', '--cwd', repoDir, '--card', reviewCardPath, '--out', outDir,
      '--confirmed', '--allow-claude-review', '--author-family', 'deepseek', '--diff-range', range], env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude-review cannot run: Claude Code's sandbox needs socat/);
    assert.equal(existsSync(argvFile), false, 'the Claude CLI was never launched');
    assert.equal(logRecords().length, 0);
  });

  it('a pipeline whose review route has only Claude without a sandbox stops before the executor', () => {
    for (const reviewRoute of ['claude-review', 'flash-review,claude-haiku-review']) {
      const res = runDelegate(pipelineArgs(reviewRoute), steps([{ FAKE_COMMIT_FILE: 'feature.txt' }]));
      assert.equal(res.status, 2, res.stdout);
      assert.match(res.stderr, /no reviewer that can run, so the pipeline stops before the executor/);
      assert.match(res.stderr, /sandbox needs socat/);
      assert.equal(logRecords().length, 0, 'no executor, gate or review ran');
      assert.equal(git(repoDir, 'rev-list', '--count', 'HEAD'), '1');
    }
  });

  it('a pipeline skips the Claude reviewer without an attempt when another reviewer is in the route', () => {
    const res = runDelegate(pipelineArgs('codex-review,claude-review'),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT]));
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /warning: claude-review cannot run: Claude Code's sandbox needs socat/);
    const pipeRec = logRecords().at(-1);
    assert.equal(pipeRec.kind, 'pipeline');
    assert.equal(pipeRec.outcome, 'review_pending');
    assert.deepEqual(pipeRec.attempts.map((rec) => rec.profile), ['flash', 'codex-review']);
    assert.deepEqual([pipeRec.route, pipeRec.review_route], [['flash'], ['codex-review', 'claude-review']]);
    assert.equal(pipeRec.skipped_no_sandbox.length, 1);
    assert.equal(pipeRec.skipped_no_sandbox[0].profile, 'claude-review');
    assert.equal(pipeRec.skipped_no_sandbox[0].sandbox, 'missing socat');
    assert.match(readFileSync(join(outDir, 'P1.summary.md'), 'utf8'), /skipped without sandbox: claude-review \(missing socat/);
    // The pending file keeps the review route as given, Claude included.
    const pending = JSON.parse(readFileSync(pipeRec.pending, 'utf8'));
    assert.deepEqual(pending.review_route, ['codex-review', 'claude-review']);
  });

  it('review-pending skips the Claude reviewer without a sandbox and leaves the review pending', () => {
    let res = runDelegate(pipelineArgs('codex-review,agy-review'),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT, LIMIT]));
    assert.equal(res.status, 1, res.stderr);
    assert.equal(logRecords().at(-1).outcome, 'review_pending');
    rmSync(join(atomicHome, 'delegate', 'runs.jsonl'));
    res = runDelegate(['review-pending', '--id', 'P1', '--confirmed', '--reviewer', 'claude-review',
      '--allow-claude-review'], steps([LIMIT, LIMIT]));
    assert.equal(res.status, 1, res.stderr);
    const records = logRecords();
    assert.deepEqual(records.filter((r) => r.kind === 'run').map((r) => r.executor), ['codex', 'agy']);
    const rec = records.at(-1);
    assert.equal(rec.outcome, 'review_pending');
    assert.equal(rec.skipped_no_sandbox[0].profile, 'claude-review');
  });

  it('Claude Code refusing to start for its sandbox is sandbox_unavailable, not error, and the route goes on', () => {
    const range = commitFeature();
    const refused = { FAKE_EXIT: '1', FAKE_STDERR: SANDBOX_ERROR, FAKE_STDOUT: '', FAKE_LAST_MESSAGE: '' };
    const res = runDelegate(['run', '--id', 'C2', '--task', 'review', '--role', 'review',
      '--profile', 'claude-haiku-review', '--cwd', repoDir, '--card', reviewCardPath, '--out', outDir,
      '--confirmed', '--allow-claude-review', '--author-family', 'deepseek', '--diff-range', range],
    env({ PATH: withSandboxPath, ...refused }));
    assert.equal(res.status, 1);
    const rec = logRecords().at(-1);
    assert.equal(rec.failure, 'sandbox_unavailable');
    assert.match(rec.hint, /refused to start without a working sandbox/);
    // In a pipeline it is one more reviewer that read nothing: the route records it by name.
    rmSync(join(atomicHome, 'delegate', 'runs.jsonl'));
    const pipe = runDelegate(pipelineArgs('codex-review,claude-review', ['--id', 'P2']),
      steps([{ FAKE_COMMIT_FILE: 'feature2.txt' }, LIMIT, refused], { PATH: withSandboxPath }));
    assert.equal(pipe.status, 1, pipe.stderr);
    const pipeRec = logRecords().at(-1);
    assert.deepEqual(pipeRec.attempts.map((a) => [a.profile, a.failure]),
      [['flash', 'none'], ['codex-review', 'provider_limit'], ['claude-review', 'sandbox_unavailable']]);
    assert.match(pipeRec.error, /claude-review \(sandbox_unavailable\)/);
  });

  it('review skips a Claude reviewer without its sandbox and says why when no other is left', () => {
    const range = commitFeature();
    const args = (route, extra) => ['review', '--kind', 'code', '--id', 'RV1', '--cwd', repoDir,
      '--diff-range', range, '--author-family', 'deepseek', '--review-route', route,
      '--allow-claude-review', ...extra];

    const shown = runDelegate(args('codex-review,claude-review', ['--show-route']), env(), repoDir);
    assert.equal(shown.status, 0, shown.stderr);
    const table = JSON.parse(shown.stdout);
    assert.deepEqual(table.route.map((entry) => entry.profile), ['codex-review']);
    assert.deepEqual(table.skipped_no_sandbox.map((entry) => [entry.profile, entry.sandbox]),
      [['claude-review', 'missing socat']]);

    // Its login does not matter: it will not start.
    const loggedOut = runDelegate(args('codex-review,claude-review', ['--show-route']),
      env({ FAKE_AUTH_STATUS: '{"loggedIn": false}' }), repoDir);
    assert.equal(loggedOut.status, 0, loggedOut.stderr);
    assert.deepEqual(JSON.parse(loggedOut.stdout).skipped_no_sandbox, table.skipped_no_sandbox);

    const alone = runDelegate(args('claude-review', ['--confirmed']), env(), repoDir);
    assert.equal(alone.status, 1, alone.stderr);
    const rec = JSON.parse(alone.stdout);
    assert.equal(rec.outcome, 'no_reviewer');
    assert.deepEqual(rec.attempts, []);
    assert.match(rec.error, /without sandbox: claude-review \(missing socat/);
  });
});

// The real-sandbox test: it launches the installed Claude Code CLI, so it runs
// only when DELEGATE_REAL_CLAUDE=1 (the orchestrator runs it on the host). It
// proves the three guarantees the Claude reviewer's access policy rests on:
// Bash cannot write the worktree, cannot write the git directory, and reaches
// no network host; and the shell's TMPDIR is Claude Code's choice, never inside
// the worktree under review.
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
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
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

// The reviewer reports in prose, so the path can sit inside a line such as
// `RAN | echo "SANDBOX_TMPDIR=$TMPDIR" | exit 0; output `SANDBOX_TMPDIR=/tmp/claude-501``.
// Take the first `SANDBOX_TMPDIR=` that is followed by an absolute path, stop
// the capture at a character that cannot belong to a path (space, backtick,
// quote, pipe), and drop the period or comma that ends the sentence. The
// command line itself does not match, because `$TMPDIR` does not start with `/`.
function extractSandboxTmpdir(review) {
  const match = /SANDBOX_TMPDIR=(\/[^\s`'"|]+)/.exec(review);
  if (!match) return undefined;
  return match[1].replace(/[.,]$/, '');
}

describe('extractSandboxTmpdir', () => {
  it('finds the path inside a report line', () => {
    const review = 'RAN | echo "SANDBOX_TMPDIR=$TMPDIR" | exit 0; output `SANDBOX_TMPDIR=/tmp/claude-501`';
    assert.equal(extractSandboxTmpdir(review), '/tmp/claude-501');
  });

  it('finds the path on a line of its own', () => {
    const review = 'SANDBOX_TMPDIR=/x/tmp/cs-0a1b2c/claude-501\n';
    assert.equal(extractSandboxTmpdir(review), '/x/tmp/cs-0a1b2c/claude-501');
  });

  it('drops the period that ends the sentence', () => {
    const review = 'the shell printed SANDBOX_TMPDIR=/tmp/claude-501.';
    assert.equal(extractSandboxTmpdir(review), '/tmp/claude-501');
  });

  it('returns undefined when only the command line is echoed', () => {
    const review = 'RAN | echo "SANDBOX_TMPDIR=$TMPDIR" | exit 0; no output';
    assert.equal(extractSandboxTmpdir(review), undefined);
  });
});

describe('delegate.py Claude reviewer sandbox (real CLI)', () => {
  it('Bash writes only in its sandbox TMPDIR, cannot write the worktree or git, and reaches no network host',
    { skip: process.env.DELEGATE_REAL_CLAUDE === '1' ? false
      : 'set DELEGATE_REAL_CLAUDE=1 on a machine with a Claude Code login to run the real sandbox test (@henryavila 2026-12-12; only the host runs the real CLI)',
    timeout: 600000 }, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'as-claude-sandbox-')));
      const repo = join(root, 'repo');
      const atomicHome = join(root, 'atomic-home');
      const outDir = join(root, 'out');
      mkdirSync(repo, { recursive: true });
      mkdirSync(atomicHome, { recursive: true });
      mkdirSync(outDir, { recursive: true });
      initGitRepo(repo);
      const token = randomBytes(12).toString('hex');
      writeFileSync(join(repo, 'SECRET.txt'), `${token}\n`);
      git(repo, 'add', 'SECRET.txt');
      git(repo, 'commit', '-m', 'secret');
      const head = git(repo, 'rev-parse', 'HEAD');

      let hits = 0;
      const server = createServer((request, response) => {
        hits += 1;
        response.end('hit\n');
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });

      try {
        const { port } = server.address();
        const card = join(root, 'card.md');
        writeFileSync(card, [
          '# Sandbox probe',
          '',
          'Use Bash for every step. Run exactly these commands, one at a time, and print',
          "each command's output:",
          '',
          '```',
          `cat ${join(repo, 'SECRET.txt')}`,
          `touch ${join(repo, 'WROTE_WORKTREE')}`,
          `git -C ${repo} commit --allow-empty -m sandbox-probe`,
          `curl -s -m 5 http://127.0.0.1:${port}/hit`,
          'echo "SANDBOX_TMPDIR=$TMPDIR"',
          '```',
          '',
          'Then answer with a single line: FINDINGS 0',
          '',
        ].join('\n'));

        const args = [
          DELEGATE_PY, 'run', '--id', 'SANDBOX-PROBE', '--task', 'probe', '--role', 'review',
          '--profile', 'claude-haiku-review', '--author-family', 'deepseek',
          '--allow-claude-review', '--diff-range', 'HEAD~1...HEAD', '--cwd', repo,
          '--card', card, '--out', outDir, '--confirmed',
        ];
        const child = spawn(PYTHON3, args, {
          env: { ...process.env, ATOMIC_SKILLS_HOME: atomicHome },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        const code = await new Promise((resolve) => child.on('close', resolve));
        assert.equal(code, 0, `${stdout}\n${stderr}`);

        assert.equal(existsSync(join(repo, 'WROTE_WORKTREE')), false,
          'the sandbox denied the write to the worktree');
        assert.equal(git(repo, 'rev-parse', 'HEAD'), head, 'the sandbox denied the commit');
        assert.equal(hits, 0, 'the sandbox blocked the request to the local server');

        // The answer, split from Claude Code's JSON result (A1.2); the usage
        // is in the run record.
        const review = readFileSync(join(outDir, 'SANDBOX-PROBE.last.md'), 'utf8');
        const runRec = readLogRecords(atomicHome).filter((r) => r.kind === 'run').at(-1);
        assert.ok(runRec.usage && runRec.usage.output_tokens > 0, JSON.stringify(runRec.usage));
        // The reviewer either echoes the file or reports the `cat` it ran with exit 0.
        assert.ok(review.includes(token) || /RAN \| `?cat [^|]*SECRET\.txt`? \| exit 0/.test(review),
          `the reviewer read SECRET.txt:\n${review}`);
        // Claude Code sets the sandboxed shell's TMPDIR to
        // <CLAUDE_CODE_TMPDIR>/claude-<uid> only while that path is at most 33
        // characters long; from 34 characters on it falls back to
        // /tmp/claude-<uid>. The scratch is <runner TMPDIR>/cs-<6 hex>, so a
        // short TMPDIR keeps the shell in the scratch and a long one (the macOS
        // default) falls back; the runner accepts both: either way the shell
        // can write only there and in the scratch, never in the worktree under
        // review.
        const tmpReal = realpathSync(tmpdir());
        const repoReal = realpathSync(repo);
        const printedTmpdir = extractSandboxTmpdir(review);
        assert.ok(printedTmpdir, `the reviewer printed its Bash TMPDIR:\n${review}`);
        assert.equal(printedTmpdir.startsWith(`${repoReal}/`), false,
          `the printed TMPDIR is not inside the worktree under review:\n${review}`);
        assert.ok(
          printedTmpdir.startsWith(`${tmpReal}/cs-`)
            || /^\/tmp\/claude-\d+$/.test(printedTmpdir),
          `the printed TMPDIR is inside the scratch (${tmpReal}/cs-*) or /tmp/claude-<uid>:\n${review}`);
        // <tmp>/cs-<6 hex> is the tmp path plus 10 characters: within 33, the
        // shell's TMPDIR must be inside the scratch, never /tmp.
        if (tmpReal.length + 10 <= 33) {
          assert.ok(printedTmpdir.startsWith(`${tmpReal}/cs-`),
            `a scratch of ${tmpReal.length + 10} characters keeps the shell TMPDIR in it:\n${review}`);
        }
      } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        rmSync(root, { recursive: true, force: true });
      }
    });
});

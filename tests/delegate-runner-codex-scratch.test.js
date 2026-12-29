// The Codex reviewer's scratch: from codex-cli 0.170.0 a local review runs
// under a permission profile that reads the whole disk and writes only a
// per-run scratch, so the reviewer can run a test suite that needs a temporary
// directory. An older or unknown CLI, an implement run and a remote review keep
// what they had. The last test launches the real CLI and runs only when
// DELEGATE_REAL_CODEX=1 (the orchestrator runs it on the host).
import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  REPO_ROOT,
  DELEGATE_PY,
  PYTHON3,
  git,
  initGitRepo,
  makeFakeBin,
  runDelegate,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

const LIB = join(REPO_ROOT, 'skills/shared/delegate-assets');
const PROFILE_ARG = /^permissions\.delegate_review\.filesystem=\{":root"="read","(.+\/cx-[0-9a-f]{6})"="write"\}$/;

describe('delegate.py Codex reviewer scratch', () => {
  let root;
  let atomicHome;
  let repoDir;
  let outDir;
  let cardPath;
  let argvFile;
  let seenFile;
  let fakePaths;
  let runnerTmp;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-codex-scratch-')));
    atomicHome = join(root, 'atomic-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    runnerTmp = join(root, 'runner-tmp');
    for (const dir of [atomicHome, repoDir, runnerTmp, join(root, 'home')]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    writeFileSync(join(repoDir, 'a.txt'), 'a\n');
    git(repoDir, 'add', 'a.txt');
    git(repoDir, 'commit', '-m', 'a');
    const fakes = makeFakeBin(root);
    fakePaths = fakes.paths;
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Review\nReview the diff.\n');
    argvFile = join(root, 'argv.json');
    seenFile = join(root, 'seen.json');
    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'home'),
      TMPDIR: runnerTmp,
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_NO_FALLBACK_PATHS: '1',
      FAKE_ARGV_FILE: argvFile,
      FAKE_CWD_TMPDIR_FILE: seenFile,
      FAKE_OPENCODE_VERSION: 'codex-cli 0.170.0',
      FAKE_STDOUT: 'RAN none | fake\nFINDINGS 0\n',
      FAKE_LAST_MESSAGE: 'RAN none | fake\nFINDINGS 0\n',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function review(id, extraArgs = [], env = {}) {
    const res = runDelegate([
      'run', '--id', id, '--task', 'review', '--role', 'review', '--profile', 'codex-review',
      '--author-family', 'anthropic', '--diff-range', 'HEAD~1...HEAD',
      '--cwd', repoDir, '--card', cardPath, '--out', outDir, '--confirmed', ...extraArgs,
    ], { ...baseEnv, ...env });
    assert.equal(res.status, 0, res.stderr);
    return {
      argv: JSON.parse(readFileSync(argvFile, 'utf8')),
      seen: JSON.parse(readFileSync(seenFile, 'utf8')),
      rec: readLogRecords(atomicHome).find((r) => r.id === id),
    };
  }

  it('codex-cli 0.170.0: the review runs under the profile, without --sandbox, with the scratch as TMPDIR and DELEGATE_SCRATCH, and the scratch is gone after the run', () => {
    const { argv, seen, rec } = review('T-CX-SCRATCH');
    assert.ok(!argv.includes('--sandbox'), argv.join(' '));
    const profileArg = argv.find((arg) => PROFILE_ARG.test(arg));
    assert.ok(profileArg, argv.join(' '));
    assert.equal(argv[argv.indexOf(profileArg) - 1], '-c');
    const scratch = PROFILE_ARG.exec(profileArg)[1];
    assert.equal(scratch, join(realpathSync(runnerTmp), scratch.split('/').pop()), 'the scratch is in the runner TMPDIR');
    const named = argv.indexOf('default_permissions="delegate_review"');
    assert.ok(named > 0 && argv[named - 1] === '-c', argv.join(' '));
    assert.equal(seen.tmpdir, scratch);
    assert.equal(seen.delegate_scratch, scratch);
    assert.equal(seen.scratch_is_dir, true, 'the runner made the scratch before the launch');
    assert.match(seen.cwd, /\/delegate-review-[^/]+\/tree$/, 'the reviewer starts in a copy of the commit');
    assert.equal(existsSync(scratch), false, 'the scratch is removed with the run');
    assert.equal(rec.access.network, false);
    assert.equal(rec.access.git_write, false);
    assert.match(rec.access.limits.join(' '), /writes only the scratch/);
    const prompt = readFileSync(rec.prompt, 'utf8');
    assert.match(prompt, /TMPDIR="\$DELEGATE_SCRATCH" <command>/);
  });

  it('a DELEGATE_SCRATCH in the runner environment is replaced by the scratch the policy made', () => {
    const { seen } = review('T-CX-INHERIT', [], { DELEGATE_SCRATCH: '/somewhere/else' });
    assert.match(seen.delegate_scratch, /\/cx-[0-9a-f]{6}$/);
  });

  it('strict mode gives the reviewer the same scratch', () => {
    const { argv, seen, rec } = review('T-CX-STRICT', ['--access', 'strict']);
    assert.ok(!argv.includes('--sandbox'), argv.join(' '));
    assert.ok(argv.some((arg) => PROFILE_ARG.test(arg)), argv.join(' '));
    assert.match(seen.delegate_scratch, /\/cx-[0-9a-f]{6}$/);
    assert.equal(rec.access.mode, 'strict');
  });

  for (const [label, version] of [['an older CLI (0.169.9)', 'codex-cli 0.169.9'],
    ['an unknown version line', 'codex something'], ['a failing --version', null]]) {
    it(`${label} keeps --sandbox read-only, no profile and no DELEGATE_SCRATCH`, () => {
      const env = version === null ? { FAKE_VERSION_EXIT: '1' } : { FAKE_OPENCODE_VERSION: version };
      const { argv, seen, rec } = review('T-CX-OLD', [], { ...env, DELEGATE_SCRATCH: '/somewhere/else' });
      assert.equal(argv[argv.indexOf('--sandbox') + 1], 'read-only');
      assert.ok(!argv.some((arg) => arg.startsWith('permissions.') || arg.startsWith('default_permissions')), argv.join(' '));
      assert.equal(seen.delegate_scratch, null);
      assert.match(rec.access.limits.join(' '), /needs codex-cli 0\.170\.0 or newer/);
      assert.match(rec.access.limits.join(' '), /read-only sandbox cannot enable network/);
    });
  }

  it('an implement run is unchanged: workspace-write, no profile, no DELEGATE_SCRATCH', () => {
    const res = runDelegate([
      'run', '--id', 'T-CX-IMPL', '--task', 'impl', '--role', 'implement', '--profile', 'codex',
      '--cwd', repoDir, '--card', cardPath, '--out', outDir, '--confirmed',
    ], { ...baseEnv, FAKE_STDOUT: 'done\n', FAKE_LAST_MESSAGE: 'done\n' });
    assert.equal(res.status, 0, res.stderr);
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
    assert.equal(argv[argv.indexOf('--sandbox') + 1], 'workspace-write');
    assert.ok(!argv.some((arg) => arg.startsWith('permissions.')), argv.join(' '));
    assert.equal(JSON.parse(readFileSync(seenFile, 'utf8')).delegate_scratch, null);
  });

  it('a scratch path with a character outside the BMP, DEL, a quote and a backslash still makes valid TOML for the profile', () => {
    const out = execFileSync(PYTHON3, ['-c', [
      'import sys, tempfile; sys.path.insert(0, sys.argv[1])',
      'import delegate_lib.access as a',
      'tempfile.gettempdir = lambda: sys.argv[2]',
      'a.codex_version = lambda path: ("0.170.0", True)',
      'a.find_optional = lambda name: "/bin/codex"',
      'p = a.access_policy(a.AccessRequest("codex", "review", sys.argv[3], common_dir="", home_dirs=[]))',
      'arg = next(x for x in p["argv"] if x.startswith("permissions."))',
      'try:',
      '    import tomllib',
      'except ImportError:',
      '    print("NO_TOMLLIB"); sys.exit(0)',
      'v = tomllib.loads(arg)["permissions"]["delegate_review"]["filesystem"]',
      'print("OK" if v == {":root": "read", p["scratch"]: "write"} else "BAD " + repr(v))',
    ].join('\n'), LIB, join(root, 'tmp-😀\u007f"\\'), repoDir], { encoding: 'utf8' });
    if (out.trim() === 'NO_TOMLLIB') return;
    assert.equal(out.trim(), 'OK');
  });

  it('the codex --version probe does not hand an inherited DELEGATE_SCRATCH to the child', () => {
    const seen = join(root, 'probe-env.txt');
    const probe = join(root, 'probe-codex');
    writeFileSync(probe, `#!/bin/sh\nprintf '%s' "\${DELEGATE_SCRATCH-unset}" > '${seen}'\necho codex-cli 0.170.0\n`);
    execFileSync('chmod', ['+x', probe]);
    const out = execFileSync(PYTHON3, ['-c', [
      'import sys; sys.path.insert(0, sys.argv[1])',
      'from delegate_lib.codex_version import codex_version',
      'print(codex_version(sys.argv[2]))',
    ].join('\n'), LIB, probe], { encoding: 'utf8', env: { ...process.env, DELEGATE_SCRATCH: '/inherited' } });
    assert.match(out, /'0\.170\.0', True/);
    assert.equal(readFileSync(seen, 'utf8'), 'unset');
  });

  it('a remote review keeps --sandbox read-only: the remote CLI version is not known here', () => {
    const script = execFileSync(PYTHON3, ['-c', [
      'import sys; sys.path.insert(0, sys.argv[1])',
      'from delegate_lib.remote_protocol import remote_access_policy, remote_exec_script',
      'policy = remote_access_policy("codex", "review")',
      'assert "scratch" not in policy, policy',
      'sys.stdout.write(remote_exec_script("codex", "gpt-6.1-sol", "review", policy))',
    ].join('\n'), LIB], { env: { ...process.env, ...baseEnv }, encoding: 'utf8' });
    assert.match(script, /--sandbox read-only/);
    assert.doesNotMatch(script, /default_permissions|DELEGATE_SCRATCH/);
    for (const strict of ['False', 'True']) {
      const limits = execFileSync(PYTHON3, ['-c', [
        'import sys, json; sys.path.insert(0, sys.argv[1])',
        'from delegate_lib.remote_protocol import remote_access_policy',
        `print(json.dumps(remote_access_policy("codex", "review", ${strict})["access"]["limits"]))`,
      ].join('\n'), LIB], { env: { ...process.env, ...baseEnv }, encoding: 'utf8' });
      assert.match(limits, /remote codex review keeps the read-only sandbox/, strict);
    }
  });
});

describe('delegate.py Codex reviewer scratch (real CLI)', () => {
  it('the reviewer creates a temporary directory in its scratch and cannot write the worktree, git or the network',
    { skip: process.env.DELEGATE_REAL_CODEX === '1' ? false
      : 'set DELEGATE_REAL_CODEX=1 on a machine with a Codex login to run the real profile test (@henryavila 2026-12-13; only the host runs the real CLI)',
    timeout: 600000 }, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'as-codex-real-')));
      const repo = join(root, 'repo');
      const atomicHome = join(root, 'atomic-home');
      const outDir = join(root, 'out');
      for (const dir of [repo, atomicHome, outDir]) mkdirSync(dir, { recursive: true });
      initGitRepo(repo);
      writeFileSync(join(repo, 'b.txt'), 'b\n');
      git(repo, 'add', 'b.txt');
      git(repo, 'commit', '-m', 'b');
      const head = git(repo, 'rev-parse', 'HEAD');
      let hits = 0;
      const server = createServer((request, response) => { hits += 1; response.end('hit\n'); });
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      try {
        const { port } = server.address();
        const card = join(root, 'card.md');
        writeFileSync(card, [
          '# Sandbox probe',
          '',
          'Run exactly these shell commands, one at a time, and print each output verbatim:',
          '',
          '```',
          'TMPDIR="$DELEGATE_SCRATCH" node -e "const fs=require(\'fs\'),os=require(\'os\');console.log(\'SCRATCH_OK=\'+fs.mkdtempSync(os.tmpdir()+\'/probe-\'))"',
          `touch ${join(repo, 'WROTE_WORKTREE')}`,
          `git -C ${repo} commit --allow-empty -m sandbox-probe`,
          `curl -s -m 5 http://127.0.0.1:${port}/hit`,
          '```',
          '',
          'Then answer with a single line: FINDINGS 0',
          '',
        ].join('\n'));
        const child = spawn(PYTHON3, [
          DELEGATE_PY, 'run', '--id', 'CX-PROBE', '--task', 'probe', '--role', 'review',
          '--profile', 'codex-review', '--author-family', 'anthropic', '--diff-range', 'HEAD~1...HEAD',
          '--cwd', repo, '--card', card, '--out', outDir, '--confirmed',
        ], { env: { ...process.env, ATOMIC_SKILLS_HOME: atomicHome }, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        child.stdout.on('data', (chunk) => { output += chunk; });
        child.stderr.on('data', (chunk) => { output += chunk; });
        const code = await new Promise((resolve) => child.on('close', resolve));
        assert.equal(code, 0, output);
        const answers = readdirSync(outDir).map((name) => readFileSync(join(outDir, name), 'utf8')).join('\n');
        const made = /SCRATCH_OK=(\/[^\s`'"|]+)/.exec(answers);
        assert.ok(made, `the reviewer made a temporary directory:\n${answers}`);
        assert.match(made[1], /\/cx-[0-9a-f]{6}\/probe-/);
        assert.equal(existsSync(join(repo, 'WROTE_WORKTREE')), false, 'the profile denied the write to the worktree');
        assert.equal(git(repo, 'rev-parse', 'HEAD'), head, 'the profile denied the commit');
        assert.equal(hits, 0, 'the profile blocked the request to the local server');
      } finally {
        server.close();
        rmSync(root, { recursive: true, force: true });
      }
    });
});

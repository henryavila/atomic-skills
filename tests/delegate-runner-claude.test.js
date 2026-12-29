import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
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

describe('delegate.py Claude fallback reviewer', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let fakeBin;
  let fakePaths;
  let cardPath;
  let reviewCardPath;
  let seqDir;
  let argvFile;
  let stdinFile;
  let outDir;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const fakes = makeFakeBin(root, ['codex', 'agy', 'opencode', 'claude']);
    fakeBin = fakes.binDir;
    fakePaths = fakes.paths;

    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task CARD-1\nImplement feature X.\n');

    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(
      reviewCardPath,
      '# Review CARD-1\nReview the diff `git diff {{DIFF_RANGE}}`\nTOTAL major=0 medium=0 minor=0\n',
    );

    seqDir = join(root, 'seq');
    mkdirSync(seqDir, { recursive: true });

    argvFile = join(root, 'captured.argv.json');
    stdinFile = join(root, 'captured.stdin.txt');

    baseEnv = {
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      FAKE_ARGV_FILE: argvFile,
      FAKE_STDIN_FILE: stdinFile,
      FAKE_STDOUT: 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n',
      FAKE_LAST_MESSAGE: 'Reviewed the diff; no findings.\nTOTAL major=0 medium=0 minor=0\n',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const LIMIT = { FAKE_EXIT: '1', FAKE_STDERR: 'ERROR: usage limit reached. Resets in 2h0m0s.\n' };
  const REVIEW = 'R01 | minor | feature.txt:1 | nit | test | fix it\nTOTAL major=0 medium=0 minor=1\n';
  const OK = { FAKE_STDOUT: REVIEW, FAKE_LAST_MESSAGE: REVIEW };
  const FORBIDDEN = ['--auto', '--dangerously-skip-permissions', '--danger-full-access',
    '--dangerously-bypass-approvals-and-sandbox', '--yolo', '--allow-dangerously-skip-permissions'];

  function env(extra = {}) {
    return { ...baseEnv, DELEGATE_NO_FALLBACK_PATHS: '1', DELEGATE_CODEX_MODEL: undefined,
      DELEGATE_CLAUDE_MODEL: undefined, ...extra };
  }
  function steps(configs, extra = {}) {
    rmSync(seqDir, { recursive: true, force: true });
    mkdirSync(seqDir, { recursive: true });
    configs.forEach((cfg, i) => writeFileSync(join(seqDir, `step_${i}.json`), JSON.stringify(cfg)));
    return env({ FAKE_SEQ_DIR: seqDir, ...extra });
  }
  function commitFeature() {
    const base = git(repoDir, 'rev-parse', 'HEAD');
    writeFileSync(join(repoDir, 'feature.txt'), 'work\n');
    git(repoDir, 'add', 'feature.txt');
    git(repoDir, 'commit', '-m', 'feature');
    return `${base}...HEAD`;
  }
  function reviewArgs(extra = []) {
    return ['run', '--id', 'C1', '--task', 'claude review', '--role', 'review', '--profile', 'claude-review',
      '--cwd', repoDir, '--card', reviewCardPath, '--out', outDir, '--confirmed', ...extra];
  }
  // The sandbox settings travel as one JSON argv element after --settings.
  function claudeSettings(argv) {
    const index = argv.indexOf('--settings');
    assert.ok(index > 0, 'the Claude argv carries --settings');
    return JSON.parse(argv[index + 1]);
  }
  // The one directory the sandboxed Bash may write, as the fake child received
  // it; the tests compare it with the child's own TMPDIR so the two cannot
  // drift apart.
  function sandboxAllowWrite() {
    return claudeSettings(JSON.parse(readFileSync(argvFile, 'utf8'))).sandbox.filesystem.allowWrite;
  }
  // Every run gets its own scratch directory; replace it so two runs compare.
  function withScratchPlaceholder(argv) {
    const index = argv.indexOf('--settings');
    const settings = JSON.parse(argv[index + 1]);
    const scratch = settings.sandbox.filesystem.allowWrite[0];
    // Every review reads its own temporary checkout.
    const checkout = argv[argv.indexOf('--add-dir') + 1];
    return argv.map((arg) => arg.split(scratch).join('<scratch>').split(checkout).join('<checkout>'));
  }
  function pipelineArgs(extra = []) {
    return ['pipeline', '--id', 'P1', '--task', 'fallback case', '--role', 'implement',
      '--cwd', repoDir, '--card', cardPath, '--route', 'flash', '--gate', 'true',
      '--review-card', reviewCardPath, '--review-route', 'codex-review,agy-review',
      '--out', outDir, '--confirmed', ...extra];
  }
  // The operator must be able to act on the message alone: which machine, which
  // user, the exact command with its full path, what happens, and how to check.
  function assertLoginHelp(text) {
    const cli = join(fakeBin, 'claude').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(text, /never an API key, a token or another endpoint/);
    assert.match(text, new RegExp(`^  Where: a terminal on this machine \\(${hostname().split('.')[0]}\\), as user \\S+`, 'm'));
    assert.match(text, /not on a remote host, not in WSL/);
    assert.match(text, new RegExp(`^  Command: ${cli} auth login --claudeai$`, 'm'));
    assert.match(text, /^  How: it opens the browser/m);
    assert.match(text, /prints a URL/);
    assert.match(text, new RegExp(`^  Check: ${cli} --setting-sources "" auth status`, 'm'));
    assert.match(text, /"loggedIn": true and "authMethod": "claude\.ai"/);
    assert.match(text, /settings\.json .* not used/);
  }
  function pythonHarness(code) {
    const prelude = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('delegate', ${JSON.stringify(DELEGATE_PY)})
sys.path.insert(0, str(__import__('pathlib').Path(spec.origin).parent))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)
`;
    return spawnSync(PYTHON3, ['-B', '-c', prelude + code], { env: { ...process.env, ...env() }, encoding: 'utf8' });
  }
  function logLength() {
    return existsSync(join(atomicHome, 'delegate', 'runs.jsonl')) ? readLogRecords(atomicHome).length : 0;
  }

  it('claude-review is refused without --allow-claude-review and launches nothing', () => {
    const range = commitFeature();
    const res = runDelegate(reviewArgs(['--diff-range', range, '--author-family', 'deepseek']), env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude-review needs --allow-claude-review/);
    assert.equal(logLength(), 0);
    assert.equal(existsSync(argvFile), false);
  });

  it('claude-review needs the author family and never reviews Claude work', () => {
    const range = commitFeature();
    let res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review']), env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--author-family/);
    res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'anthropic']), env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /never of the family that wrote the code/);
    assert.equal(logLength(), 0);
  });

  it('claude-review is a review profile only, local only, and needs the diff', () => {
    const range = commitFeature();
    let res = runDelegate(['run', '--id', 'C1', '--task', 't', '--role', 'implement', '--profile', 'claude-review',
      '--cwd', repoDir, '--card', cardPath, '--out', outDir, '--confirmed', '--allow-claude-review'], env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude-review only reviews/);
    res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek',
      '--host', 'devbox']), env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude-review does not run on a remote host/);
    res = runDelegate(reviewArgs(['--allow-claude-review', '--author-family', 'deepseek']), env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude review requires --diff-range/);
    assert.equal(logLength(), 0);
  });

  it('builds the sandboxed Claude argv, sends the prompt on stdin and records the access', () => {
    const range = commitFeature();
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']), env());
    assert.equal(res.status, 0, res.stderr);
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
    const worktree = argv[argv.indexOf('--add-dir') + 1];
    assert.match(worktree, /\/delegate-review-[^/]+\/tree$/, 'the reviewer reads a copy of the commit');
    assert.deepEqual(argv.slice(1, 9), ['--safe-mode', '-p', '--setting-sources', '', '--model',
      'claude-sonnet-5-5', '--effort', 'high']);
    assert.equal(argv[argv.indexOf('--tools') + 1], 'Read,Grep,Glob,Bash');
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'dontAsk');
    const addDirs = argv.flatMap((arg, i) => (arg === '--add-dir' ? [argv[i + 1]] : []));
    assert.equal(addDirs[0], worktree);
    assert.deepEqual(addDirs.slice(1), [realpathSync(join(repoDir, '.git')),
      join(atomicHome, 'delegate', 'cards'), join(atomicHome, 'delegate', 'out'), realpathSync(outDir)]);
    assert.deepEqual(argv.slice(-4), ['--no-session-persistence', '--disable-slash-commands',
      '--output-format', 'json']);
    const settings = claudeSettings(argv);
    assert.equal(settings.sandbox.enabled, true);
    assert.equal(settings.sandbox.autoAllowBashIfSandboxed, true);
    assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
    assert.equal(settings.sandbox.failIfUnavailable, true);
    assert.deepEqual(settings.sandbox.network, { allowedDomains: [], strictAllowlist: true });
    assert.equal(settings.sandbox.filesystem.allowWrite.length, 1);
    assert.match(settings.sandbox.filesystem.allowWrite[0], /\/cs-[0-9a-f]{6}$/);
    assert.deepEqual(settings.sandbox.filesystem.denyWrite, [worktree, realpathSync(join(repoDir, '.git'))]);
    assert.deepEqual(settings.permissions, { allow: ['Bash'] });
    for (const flag of FORBIDDEN) assert.equal(argv.includes(flag), false, flag);
    const stdin = readFileSync(stdinFile, 'utf8');
    assert.match(stdin, /Review CARD-1/);
    assert.match(stdin, /feature\.txt/);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.executor, 'claude');
    assert.equal(rec.model, 'claude-sonnet-5-5');
    assert.equal(rec.family, 'anthropic');
    assert.equal(rec.failure, 'none');
    assert.equal(rec.fallback_reviewer, true);
    assert.equal(rec.author_family, 'deepseek');
    assert.equal(rec.access.network, false);
    assert.equal(rec.access.git_write, false);
    assert.deepEqual(rec.access.limits, [
      "claude runs Bash inside Claude Code's sandbox: it writes only its TMPDIR (<scratch>/claude-<uid> for a scratch of at most 33 characters, otherwise /tmp/claude-<uid>) and the scratch, reaches no network host and cannot write the worktree or the git directory",
      'the Read, Grep and Glob tools run outside the sandbox and cannot write; review_wrote still checks the tree',
    ]);
    assert.deepEqual(rec.access.extra_read, [realpathSync(join(repoDir, '.git')),
      join(atomicHome, 'delegate', 'cards'), join(atomicHome, 'delegate', 'out'), realpathSync(outDir)]);
    // --access strict gives the same policy: there is nothing left to remove.
    const strict = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'openai',
      '--access', 'strict', '--attempt', '2']), env({ DELEGATE_CLAUDE_MODEL: 'claude-opus-5-5' }));
    assert.equal(strict.status, 0, strict.stderr);
    const strictArgv = JSON.parse(readFileSync(argvFile, 'utf8'));
    assert.deepEqual(withScratchPlaceholder(strictArgv).slice(1),
      withScratchPlaceholder(argv).slice(1).map(a => a === 'claude-sonnet-5-5' ? 'claude-opus-5-5' : a));
    assert.equal(readLogRecords(atomicHome).at(-1).access.mode, 'strict');
  });

  it('the Claude child starts in its scratch directory, which is its TMPDIR and CLAUDE_CODE_TMPDIR and is gone after the run', () => {
    const range = commitFeature();
    const seenFile = join(root, 'child-cwd-tmpdir.json');
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env({ FAKE_CWD_TMPDIR_FILE: seenFile }));
    assert.equal(res.status, 0, res.stderr);
    const seen = JSON.parse(readFileSync(seenFile, 'utf8'));
    assert.equal(seen.cwd, seen.tmpdir, 'the child working directory is its TMPDIR');
    assert.equal(seen.claude_code_tmpdir, seen.tmpdir, 'CLAUDE_CODE_TMPDIR is the same scratch path');
    assert.deepEqual(sandboxAllowWrite(), [seen.tmpdir],
      'the sandbox allowWrite is the child TMPDIR');
    assert.match(seen.cwd, /\/cs-[0-9a-f]{6}$/);
    assert.equal(dirname(seen.cwd), realpathSync(tmpdir()),
      'the scratch directory lives in the runner TMPDIR, not under --out');
    assert.notEqual(seen.cwd, realpathSync(repoDir), 'the child does not start in the worktree');
    assert.equal(existsSync(seen.cwd), false, 'the scratch directory is removed after the run');
    assert.equal(existsSync(join(repoDir, '.claude')), false, 'the run creates .claude in the scratch, not the worktree');
  });

  it('a CLAUDE_CODE_TMPDIR in the runner environment is replaced by the scratch for the child', () => {
    const range = commitFeature();
    const seenFile = join(root, 'child-cwd-tmpdir.json');
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env({ FAKE_CWD_TMPDIR_FILE: seenFile, CLAUDE_CODE_TMPDIR: '/somewhere/else' }));
    assert.equal(res.status, 0, res.stderr);
    const seen = JSON.parse(readFileSync(seenFile, 'utf8'));
    assert.match(seen.claude_code_tmpdir, /\/cs-[0-9a-f]{6}$/);
    assert.equal(seen.claude_code_tmpdir, seen.tmpdir, 'the child gets the scratch, never the runner environment value');
    assert.deepEqual(sandboxAllowWrite(), [seen.tmpdir],
      'the sandbox allowWrite is the scratch, not the runner environment value');
    assert.notEqual(seen.claude_code_tmpdir, '/somewhere/else');
  });

  it('a Claude session limit printed with exit 0 is a provider limit with its reset time', () => {
    const range = commitFeature();
    const banner = "You've hit your session limit · resets 5:10pm (America/Sao_Paulo)\n";
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env({ FAKE_STDOUT: banner, FAKE_LAST_MESSAGE: banner }));
    assert.equal(res.status, 1, res.stderr);
    assert.equal(readLogRecords(atomicHome).at(-1).failure, 'provider_limit');
    const route = runDelegate(['route', '--role', 'implement', '--json'], env());
    const state = JSON.parse(route.stdout).profiles['claude-review'];
    assert.equal(state.reset_source, 'provider');
    assert.ok(state.cooling_until);
    const parsed = pythonHarness(`
import datetime as dt
at = dt.datetime(2026, 11, 20, 15, 0, tzinfo=dt.timezone.utc)
print(d.parse_reset(${JSON.stringify(banner)}, at).isoformat())
print(d.parse_reset("resets 9am (UTC)", at).isoformat())
print(d.parse_reset("resets 5:10pm (Not/AZone)", at))
`);
    assert.equal(parsed.status, 0, parsed.stderr);
    assert.deepEqual(parsed.stdout.trim().split('\n'),
      ['2026-11-20T20:10:00+00:00', '2026-11-21T09:00:00+00:00', 'None']);
  });

  // What Claude Code prints with --output-format json (A1.2).
  function claudeJson(result, extra = {}) {
    return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 9000,
      duration_api_ms: 8000, num_turns: 4, result, session_id: 's', total_cost_usd: 0.1234,
      usage: { input_tokens: 1200, cache_creation_input_tokens: 300, cache_read_input_tokens: 45000,
        output_tokens: 800, service_tier: 'standard' },
      permission_denials: [{ tool_name: 'Bash' }], ...extra });
  }

  it('the JSON result splits into the answer the review is read from and the usage it records', () => {
    const range = commitFeature();
    const answer = 'RAN | node --test x.test.js | exit 0\nnothing wrong.\nFINDINGS 0\n';
    const out = claudeJson(answer);
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env({ FAKE_STDOUT: out, FAKE_LAST_MESSAGE: out }));
    assert.equal(res.status, 0, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'none');
    assert.equal(readFileSync(rec.last_message, 'utf8'), answer);
    assert.deepEqual(rec.usage, { input_tokens: 1200, output_tokens: 800, cache_read_input_tokens: 45000,
      cache_creation_input_tokens: 300, total_cost_usd: 0.1234, num_turns: 4, duration_api_ms: 8000,
      permission_denials: 1 });
    assert.equal(rec.severity_source, 'computed');
    assert.deepEqual(rec.review_ran, ['node --test x.test.js']);
    const report = runDelegate(['report'], env());
    assert.match(report.stdout, /^- claude review usage: 1 runs; input 1200, output 800, cache read 45000 tokens; cost \$0\.12$/m);
  });

  it('a session limit inside the JSON result is a provider limit; a review that quotes it is not', () => {
    const range = commitFeature();
    const banner = "You've hit your session limit · resets 5:10pm (America/Sao_Paulo)";
    const limited = claudeJson(banner, { is_error: true });
    let res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env({ FAKE_STDOUT: limited, FAKE_LAST_MESSAGE: limited }));
    assert.equal(res.status, 1, res.stderr);
    let rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'provider_limit');
    assert.equal(rec.usage.is_error, true);
    const quoted = claudeJson(`The card mentions "${banner}".\nFINDINGS 0\n`);
    res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek',
      '--attempt', '2']), env({ FAKE_STDOUT: quoted, FAKE_LAST_MESSAGE: quoted }));
    assert.equal(res.status, 0, res.stderr);
    rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'none');
  });

  it('an error result with errors[] keeps the message, so a limit there is a provider limit (L4-REV F07)', () => {
    const range = commitFeature();
    const out = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true,
      errors: ["You've hit your session limit · resets 5:10pm (America/Sao_Paulo)"], usage: { output_tokens: 0 } });
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env({ FAKE_STDOUT: out, FAKE_LAST_MESSAGE: out }));
    assert.equal(res.status, 1, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'provider_limit');
    assert.match(readFileSync(rec.last_message, 'utf8'), /hit your session limit/);
  });

  it('output that is not the JSON result is kept as the answer, with no usage', () => {
    const range = commitFeature();
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env());
    assert.equal(res.status, 0, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(readFileSync(rec.last_message, 'utf8'), baseEnv.FAKE_STDOUT);
    assert.equal('usage' in rec, false);
  });

  it('an exhausted balance is a provider limit, whatever the exit code', () => {
    const range = commitFeature();
    for (const text of [
      'API Error: 402 Insufficient balance. This request is pay-as-you-go.\n',
      'Credit balance is too low to access the API\n',
    ]) {
      const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
        env({ FAKE_STDOUT: text, FAKE_LAST_MESSAGE: text, FAKE_EXIT: '1' }));
      assert.equal(res.status, 1, res.stderr);
      assert.equal(readLogRecords(atomicHome).at(-1).failure, 'provider_limit', text);
    }
  });

  it('the Claude child gets no API key, endpoint or session variable: only the local login is left', () => {
    const parsed = pythonHarness(`
import json
env = {"PATH": "/bin", "HOME": "/h", "CLAUDECODE": "1", "CLAUDE_CODE_ENTRYPOINT": "x",
       "CLAUDE_CODE_USE_BEDROCK": "1", "CLAUDE_CODE_OAUTH_TOKEN": "t",
       "ANTHROPIC_BASE_URL": "https://gateway", "ANTHROPIC_CUSTOM_HEADERS": "h",
       "ANTHROPIC_API_KEY": "k", "ANTHROPIC_AUTH_TOKEN": "t", "CLAUDE_CONFIG_DIR": "/cfg",
       "PWD": "/launcher", "OLDPWD": "/before"}
print(json.dumps(d.child_environment("claude", env, {}, "/worktree"), sort_keys=True))
print(json.dumps(d.child_environment("codex", env, {"X": "1"}, "/worktree"), sort_keys=True))
`);
    assert.equal(parsed.status, 0, parsed.stderr);
    const [claude, codex] = parsed.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(claude, { PATH: '/bin', HOME: '/h', CLAUDE_CONFIG_DIR: '/cfg', PWD: '/worktree' });
    // Other executors keep the whole environment, with the same working directory.
    assert.equal(codex.ANTHROPIC_API_KEY, 'k');
    assert.equal(codex.X, '1');
    assert.equal(codex.PWD, '/worktree');
    assert.equal('OLDPWD' in codex, false);
  });

  it('a variable in the access policy env wins over the working directory handling', () => {
    const parsed = pythonHarness(`
import json
env = {"PATH": "/bin", "PWD": "/launcher", "OLDPWD": "/before"}
print(json.dumps(d.child_environment("claude", env, {"PWD": "/policy", "OLDPWD": "/policy-before"}, "/worktree"), sort_keys=True))
print(json.dumps(d.child_environment("codex", env, {"PWD": "/policy", "OLDPWD": "/policy-before"}, "/worktree"), sort_keys=True))
`);
    assert.equal(parsed.status, 0, parsed.stderr);
    const [claude, codex] = parsed.stdout.trim().split('\n').map((line) => JSON.parse(line));
    for (const [executor, child] of [['claude', claude], ['codex', codex]]) {
      assert.equal(child.PWD, '/policy', `${executor}: the policy env names PWD after the working directory`);
      assert.equal(child.OLDPWD, '/policy-before',
        `${executor}: the policy env may name OLDPWD after the pop`);
    }
  });

  it('the policy env is applied after the CLAUDE* removal, so CLAUDE_CODE_TMPDIR reaches the child', () => {
    const parsed = pythonHarness(`
import json
env = {"PATH": "/bin", "CLAUDE_CODE_TMPDIR": "/somewhere/else"}
print(json.dumps(d.child_environment("claude", env, {"CLAUDE_CODE_TMPDIR": "/scratch"}, "/worktree"), sort_keys=True))
`);
    assert.equal(parsed.status, 0, parsed.stderr);
    const child = JSON.parse(parsed.stdout);
    assert.equal(child.CLAUDE_CODE_TMPDIR, '/scratch',
      'the policy env wins after the inherited CLAUDE* variables are removed');
  });

  it('a Claude that is not logged in fails with the command that fixes it', () => {
    const range = commitFeature();
    const text = 'Failed to authenticate: OAuth session expired and could not be refreshed\n';
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env({ FAKE_STDOUT: text, FAKE_LAST_MESSAGE: text, FAKE_EXIT: '1' }));
    assert.equal(res.status, 1);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'error');
    assert.match(rec.hint, /claude auth login/);
    assert.match(res.stderr, /claude-review cannot run: Claude Code refused the local login/);
    assertLoginHelp(res.stderr);
  });

  it('refuses before launching when the local login is missing, and says where and how to log in', () => {
    const range = commitFeature();
    const out = { FAKE_AUTH_STATUS: '{"loggedIn": false, "authMethod": "none"}' };
    let res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']), env(out));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude-review cannot run: this machine has no Claude Code login/);
    assertLoginHelp(res.stderr);
    res = runDelegate(pipelineArgs(['--review-route', 'codex-review,claude-review', '--allow-claude-review']),
      steps([], out));
    assert.equal(res.status, 2);
    assertLoginHelp(res.stderr);
    assert.equal(logLength(), 0);
    assert.equal(git(repoDir, 'rev-list', '--count', 'HEAD'), '2');
  });

  it('refuses a login that bills an API instead of the subscription', () => {
    const range = commitFeature();
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env({ FAKE_AUTH_STATUS: '{"loggedIn": true, "authMethod": "console"}' }));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude-review cannot run: the local login is "console", not a claude\.ai subscription/);
    assertLoginHelp(res.stderr);
    assert.equal(logLength(), 0);
  });

  it('an unreadable login state does not block the review', () => {
    const range = commitFeature();
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env({ FAKE_AUTH_STATUS: 'not json' }));
    assert.equal(res.status, 0, res.stderr);
  });

  it('a complete review that mentions a session limit is not a provider limit', () => {
    const range = commitFeature();
    const text = "R01 | minor | a:1 | the code says you've hit your session limit | t | f\nTOTAL major=0 medium=0 minor=1\n";
    const res = runDelegate(reviewArgs(['--diff-range', range, '--allow-claude-review', '--author-family', 'deepseek']),
      env({ FAKE_STDOUT: text, FAKE_LAST_MESSAGE: text }));
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readLogRecords(atomicHome).at(-1).failure, 'none');
  });

  it('a pipeline refuses claude-review without the flag, and as an executor, before launching', () => {
    let res = runDelegate(pipelineArgs(['--review-route', 'codex-review,claude-review']), steps([]));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude-review needs --allow-claude-review/);
    res = runDelegate(pipelineArgs(['--route', 'claude-review', '--allow-claude-review']), steps([]));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude-review only reviews/);
    assert.equal(logLength(), 0);
    assert.equal(git(repoDir, 'rev-list', '--count', 'HEAD'), '1');
  });

  it('a pipeline tries Claude last, only after the other reviewers ran out', () => {
    const res = runDelegate(pipelineArgs(['--review-route', 'claude-review,codex-review,agy-review',
      '--allow-claude-review']), steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT, LIMIT, OK]));
    assert.equal(res.status, 0, res.stderr);
    const pipeRec = readLogRecords(atomicHome).at(-1);
    assert.equal(pipeRec.outcome, 'reviewed');
    assert.equal(pipeRec.reviewer_profile, 'claude-review');
    assert.equal(pipeRec.fallback_reviewer, true);
    assert.deepEqual(pipeRec.attempts.map(rec => rec.profile),
      ['flash', 'codex-review', 'agy-review', 'claude-review']);
    assert.match(readFileSync(join(outDir, 'P1.summary.md'), 'utf8'), /reviewed by the fallback reviewer claude-review/);
  });

  it('a pipeline with a usable reviewer never reaches Claude', () => {
    const res = runDelegate(pipelineArgs(['--review-route', 'claude-review,codex-review', '--allow-claude-review']),
      steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, OK]));
    assert.equal(res.status, 0, res.stderr);
    const pipeRec = readLogRecords(atomicHome).at(-1);
    assert.equal(pipeRec.reviewer_profile, 'codex-review');
    assert.equal(pipeRec.fallback_reviewer, undefined);
  });

  it('review-pending adds Claude only with --reviewer and the flag', () => {
    let res = runDelegate(pipelineArgs(), steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT, LIMIT]));
    assert.equal(res.status, 1, res.stderr);
    assert.equal(readLogRecords(atomicHome).at(-1).outcome, 'review_pending');
    res = runDelegate(['review-pending', '--id', 'P1', '--confirmed', '--reviewer', 'claude-review'], steps([OK]));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /claude-review needs --allow-claude-review/);
    res = runDelegate(['review-pending', '--id', 'P1', '--confirmed', '--reviewer', 'claude-review',
      '--allow-claude-review'], steps([LIMIT, LIMIT, OK]));
    assert.equal(res.status, 0, res.stderr);
    const pipeRec = readLogRecords(atomicHome).at(-1);
    assert.equal(pipeRec.outcome, 'reviewed');
    assert.equal(pipeRec.reviewer_profile, 'claude-review');
    assert.equal(pipeRec.fallback_reviewer, true);
    assert.equal(pipeRec.resumed_from, 'review_pending');
  });

  it('route and profiles show claude-review, and the warning says it needs a yes', () => {
    const logDir = join(atomicHome, 'delegate');
    mkdirSync(logDir, { recursive: true });
    const completed = new Date(Date.now() - 60000).toISOString().replace('Z', '+00:00');
    const limit = (executor, model) => JSON.stringify({ kind: 'run', id: 'OLD', role: 'review', executor, model,
      completed, started: completed, duration_s: 1, failure: 'provider_limit' });
    writeFileSync(join(logDir, 'runs.jsonl'),
      [limit('codex', 'gpt-6.1-sol'), limit('agy', 'gemini-4-hydrogen-xhigh'),
        limit('agy', 'claude-sonnet-5-5-medium'), limit('agy', 'gemini-4-argon-high'),
        limit('opencode', 'opencode-go/muse-spark-1.3-contributor'),
        limit('opencode', 'opencode-go/deepseek-v4.1-flash'),
        limit('opencode', 'opencode-go/hy4-flash'),
        limit('opencode', 'opencode-go/subq-savant-1.4-free')].join('\n') + '\n');
    const out = JSON.parse(runDelegate(['route', '--role', 'implement', '--json', '--risk', 'high'], env()).stdout);
    assert.equal(out.profiles['claude-review'].found, true);
    assert.deepEqual(out.review_routes.deepseek,
      ['hy4-flash-review', 'savant-review', 'codex-review', 'agy-review', 'agy-sonnet-review']);
    assert.equal(out.cheap_reviewer, 'claude-review');
    assert.match(out.warnings[0], /the cheap reviewer claude-review can review with the operator's yes \(--allow-claude-review or --cheap-review-grant\)/);
    const haiku = JSON.parse(runDelegate(['route', '--role', 'implement', '--json'], env()).stdout);
    assert.match(haiku.warnings[0], /the cheap reviewer claude-haiku-review can review with the operator's yes/);
    assert.equal(haiku.profiles['claude-haiku-review'].login, 'claude.ai (max)');
    const profiles = runDelegate(['profiles'], env());
    assert.match(profiles.stdout, /^claude-review \| claude \| claude-sonnet-5-5 \| anthropic \| found \| login=claude\.ai \(max\) \| sandbox=ok \| cheap reviewer: only when every default reviewer is out of quota$/m);
    assert.match(profiles.stdout, /^claude-haiku-review \| claude \| claude-haiku-5-5 \| anthropic \| found \| login=claude\.ai \(max\) \| sandbox=ok \| cheap reviewer: only when every default reviewer is out of quota$/m);
    const noLogin = runDelegate(['profiles'], env({ FAKE_AUTH_STATUS: '{"loggedIn": false}' }));
    assert.equal(noLogin.status, 0);
    assert.match(noLogin.stdout, /^claude-review \| .* \| found \| login=missing \| sandbox=ok \| cheap reviewer/m);
    assertLoginHelp(noLogin.stderr);
    assert.equal(out.profiles['claude-review'].login, 'claude.ai (max)');
    assert.doesNotMatch(profiles.stdout.split('claude-review |')[1], /implement/);
  });

  it('the route warning does not offer claude-review while its login is refused', () => {
    const logDir = join(atomicHome, 'delegate');
    mkdirSync(logDir, { recursive: true });
    const completed = new Date(Date.now() - 60000).toISOString().replace('Z', '+00:00');
    const limit = (executor, model) => JSON.stringify({ kind: 'run', id: 'OLD', role: 'review', executor, model,
      completed, started: completed, duration_s: 1, failure: 'provider_limit' });
    writeFileSync(join(logDir, 'runs.jsonl'),
      [limit('codex', 'gpt-6.1-sol'), limit('agy', 'gemini-4-hydrogen-xhigh'),
        limit('agy', 'claude-sonnet-5-5-medium'), limit('agy', 'gemini-4-argon-high'),
        limit('opencode', 'opencode-go/muse-spark-1.3-contributor')].join('\n') + '\n');
    const out = JSON.parse(runDelegate(['route', '--role', 'implement', '--json'],
      env({ FAKE_AUTH_STATUS: '{"loggedIn": false}' })).stdout);
    assert.doesNotMatch(out.warnings[0], /can review with the operator's yes/);
    assert.match(out.warnings[0], /auth login --claudeai/);
  });
  it('route --review-class mechanical still says when the cheap reviewer cannot log in', () => {
    const refused = runDelegate(['route', '--role', 'implement', '--review-class', 'mechanical'],
      env({ FAKE_AUTH_STATUS: '{"loggedIn": false}' }));
    assert.equal(refused.status, 0, refused.stderr);
    assert.match(refused.stdout,
      /^warning: claude-review cannot run: this machine has no Claude Code login, or it expired\.$/m);
    assertLoginHelp(refused.stdout);
    const out = JSON.parse(runDelegate(
      ['route', '--role', 'implement', '--review-class', 'mechanical', '--json'],
      env({ FAKE_AUTH_STATUS: '{"loggedIn": false}' })).stdout);
    assert.equal(out.profiles['claude-haiku-review'].login, 'missing');

    const ok = runDelegate(['route', '--role', 'implement', '--review-class', 'mechanical'], env());
    assert.equal(ok.status, 0, ok.stderr);
    assert.doesNotMatch(ok.stdout, /auth login --claudeai/);
    assert.doesNotMatch(ok.stdout, /cannot run:/);
  });

  it('claude-haiku-review runs the Claude CLI on the Haiku model, under the same rules', () => {
    const range = commitFeature();
    let res = runDelegate(['run', '--id', 'H1', '--task', 'haiku review', '--role', 'review',
      '--profile', 'claude-haiku-review', '--cwd', repoDir, '--card', reviewCardPath, '--out', outDir,
      '--confirmed', '--diff-range', range, '--author-family', 'deepseek'], env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /needs --allow-claude-review/);
    res = runDelegate(['run', '--id', 'H1', '--task', 'haiku review', '--role', 'review',
      '--profile', 'claude-haiku-review', '--cwd', repoDir, '--card', reviewCardPath, '--out', outDir,
      '--confirmed', '--diff-range', range, '--author-family', 'anthropic', '--allow-claude-review'], env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /the reviewer is never of the family that wrote the code/);
    res = runDelegate(['run', '--id', 'H1', '--task', 'haiku review', '--role', 'review',
      '--profile', 'claude-haiku-review', '--cwd', repoDir, '--card', reviewCardPath, '--out', outDir,
      '--confirmed', '--diff-range', range, '--author-family', 'deepseek', '--allow-claude-review'], env());
    assert.equal(res.status, 0, res.stderr);
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
    assert.equal(argv[argv.indexOf('--model') + 1], 'claude-haiku-5-5');
    assert.equal(readLogRecords(atomicHome).at(-1).model, 'claude-haiku-5-5');
  });

  it('a review route names one cheap reviewer at most, never Sonnet and Haiku together', () => {
    let res = runDelegate(pipelineArgs(['--review-route', 'codex-review,claude-review,claude-haiku-review',
      '--allow-claude-review']), steps([]));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /one cheap reviewer at most, never two: claude-review, claude-haiku-review/);
    assert.equal(logLength(), 0);
    res = runDelegate(pipelineArgs(), steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT, LIMIT]));
    assert.equal(readLogRecords(atomicHome).at(-1).outcome, 'review_pending');
    // The pending route has no cheap reviewer; adding one is fine, adding a second is not possible.
    res = runDelegate(['review-pending', '--id', 'P1', '--confirmed', '--reviewer', 'claude-haiku-review',
      '--allow-claude-review'], steps([LIMIT, LIMIT, OK]));
    assert.equal(res.status, 0, res.stderr);
    const pipeRec = readLogRecords(atomicHome).at(-1);
    assert.equal(pipeRec.reviewer_profile, 'claude-haiku-review');
    assert.equal(pipeRec.fallback_reviewer, true);
  });

  it('a cheap-review grant records the yes once and stands for --allow-claude-review until it ends', () => {
    let res = runDelegate(['cheap-review', 'allow', '--scope', 'batch-7'], env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--reason is required/);
    res = runDelegate(['cheap-review', 'allow', '--scope', 'batch-7', '--reason', 'yes', '--hours', '48'], env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /at most 24/);
    // A grant that does not exist is refused before anything runs.
    res = runDelegate(pipelineArgs(['--review-route', 'codex-review,claude-review',
      '--cheap-review-grant', 'batch-7']), steps([]));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /no cheap-review grant "batch-7"/);
    assert.equal(logLength(), 0);

    const t0 = '2030-01-01T10:00:00Z';
    res = runDelegate(['cheap-review', 'allow', '--scope', 'batch-7', '--reason',
      'Henry: "pode usar o Claude barato nesta leva"', '--hours', '2'], env({ DELEGATE_NOW: t0 }));
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /grant "batch-7" until 2030-01-01T12:00:00\+00:00/);
    const grantRec = readLogRecords(atomicHome).at(-1);
    assert.equal(grantRec.kind, 'cheap_review_grant');
    assert.equal(grantRec.scope, 'batch-7');
    assert.match(grantRec.reason, /Claude barato/);
    assert.match(runDelegate(['cheap-review', 'show'], env({ DELEGATE_NOW: t0 })).stdout,
      /^batch-7 \| active until 2030-01-01T12:00:00\+00:00 \| Henry/m);

    res = runDelegate(pipelineArgs(['--review-route', 'codex-review,agy-review,claude-review',
      '--cheap-review-grant', 'batch-7']),
    steps([{ FAKE_COMMIT_FILE: 'feature.txt' }, LIMIT, LIMIT, OK], { DELEGATE_NOW: '2030-01-01T11:00:00Z' }));
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /cheap reviewer allowed by grant "batch-7"/);
    const pipeRec = readLogRecords(atomicHome).at(-1);
    assert.equal(pipeRec.reviewer_profile, 'claude-review');
    assert.equal(pipeRec.cheap_review_grant, 'batch-7');

    // After its end the grant allows nothing; a revoked one neither.
    res = runDelegate(pipelineArgs(['--review-route', 'codex-review,claude-review',
      '--cheap-review-grant', 'batch-7']), steps([], { DELEGATE_NOW: '2030-01-01T12:00:00Z' }));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /grant "batch-7" ended at 2030-01-01T12:00:00\+00:00/);
    runDelegate(['cheap-review', 'revoke', '--scope', 'batch-7'], env());
    res = runDelegate(pipelineArgs(['--review-route', 'codex-review,claude-review',
      '--cheap-review-grant', 'batch-7']), steps([], { DELEGATE_NOW: t0 }));
    assert.equal(res.status, 2);
    assert.match(res.stderr, /no cheap-review grant "batch-7"/);
  });

  it('Muse runs only when asked by name, and always after the warning', () => {
    const range = commitFeature();
    const museArgs = ['run', '--id', 'M1', '--task', 'muse review', '--role', 'review', '--profile', 'muse-review',
      '--author-family', 'deepseek', '--cwd', repoDir, '--card', reviewCardPath, '--out', outDir,
      '--confirmed', '--diff-range', range];
    let res = runDelegate(museArgs, env());
    assert.equal(res.status, 2);
    assert.match(res.stderr, /Muse Spark \(muse, muse-review\) is never used by default: its measured quality is low/);
    assert.match(res.stderr, /Meta trains on the prompts and answers sent to it/);
    assert.match(res.stderr, /pass --allow-muse/);
    assert.equal(logLength(), 0);
    res = runDelegate([...museArgs, '--allow-muse'], env());
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /^delegate: WARNING: Muse Spark .* Meta trains on the prompts and answers sent to it$/m);

    for (const [route, reviewRoute] of [['muse', 'codex-review'], ['flash', 'codex-review,muse-review']]) {
      res = runDelegate(pipelineArgs(['--route', route, '--review-route', reviewRoute]), steps([]));
      assert.equal(res.status, 2, route);
      assert.match(res.stderr, /The route names muse/);
      assert.match(res.stderr, /Meta trains on the prompts/);
    }
    assert.equal(logLength(), 1);
  });

  it('Savant runs after the not-zero-data-retention warning, without asking', () => {
    const res = runDelegate([
      'run', '--id', 'S1', '--task', 'savant review', '--role', 'implement', '--profile', 'savant',
      '--cwd', repoDir, '--card', cardPath, '--out', outDir, '--confirmed',
    ], env());
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr,
      /^delegate: WARNING: SubQ Savant 1\.4 Free is not zero-data-retention: OpenCode keeps its requests and may review them for misuse \(it states they are not used to train models\); it is free for a limited time, with a daily request limit OpenCode does not publish$/m);
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
    assert.equal(argv[argv.indexOf('-m') + 1], 'opencode-go/subq-savant-1.4-free');
    assert.equal(logLength(), 1);
  });
});

import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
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
  readLogRecords,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

const BUILTIN_EXECUTOR = ['hy4-flash', 'flash', 'savant', 'codex', 'agy'];

// Holds the config file lock for a while: `locked` says it has it, then it
// sleeps before releasing.
const LOCK_HOLDER = `
import fcntl, sys, time
handle = open(sys.argv[1], "a+")
fcntl.flock(handle, fcntl.LOCK_EX)
print("locked", flush=True)
time.sleep(float(sys.argv[2]))
fcntl.flock(handle, fcntl.LOCK_UN)
`;

describe('delegate.py layered route config', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let baseEnv;
  let children;

  beforeEach(() => {
    children = [];
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-config-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    mkdirSync(join(atomicHome, 'delegate'), { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    baseEnv = {
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
    };
  });

  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    rmSync(root, { recursive: true, force: true });
  });

  function holdLock(path, seconds) {
    const child = spawn(PYTHON3, ['-c', LOCK_HOLDER, path, String(seconds)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    return new Promise((resolve, reject) => {
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
        if (out.includes('locked')) resolve(child);
      });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (!out.includes('locked')) reject(new Error(`lock holder exited ${code}: ${err}`));
      });
    });
  }

  function waitExit(child) {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((done) => child.once('close', done));
  }

  function spawnSet(key, value) {
    const child = spawn(PYTHON3, [DELEGATE_PY, 'config', 'set', key, value, '--scope', 'project'], {
      cwd: repoDir,
      env: { ...process.env, ...baseEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  }

  function projectPath(name = 'delegate.json') {
    return join(repoDir, '.atomic-skills', name);
  }

  function writeProject(value, name = 'delegate.json') {
    const path = projectPath(name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
    return path;
  }

  function writeUser(value) {
    const path = join(atomicHome, 'delegate', 'config.json');
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
    return path;
  }

  function delegate(args, env = {}, cwd = repoDir) {
    return runDelegate(args, { ...baseEnv, ...env }, cwd);
  }

  function showJson(env = {}, cwd = repoDir) {
    const res = delegate(['config', 'show', '--json'], env, cwd);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }

  it('with no file every layer is missing and every source is builtin', () => {
    const out = showJson();
    assert.deepEqual(out.layers.map(layer => layer.label),
      ['user', 'project', 'project-local']);
    for (const layer of out.layers) assert.equal(layer.exists, false, layer.path);
    assert.equal(out.layers[0].path, join(atomicHome, 'delegate', 'config.json'));
    assert.equal(out.layers[1].path, projectPath());
    assert.equal(out.layers[2].path, projectPath('delegate.local.json'));
    assert.ok(Object.keys(out.sources).length > 0);
    for (const [key, source] of Object.entries(out.sources)) {
      assert.equal(source.source, 'builtin', key);
      assert.equal(source.path, null, key);
    }
    assert.deepEqual(out.effective['executor_routes.implement'], BUILTIN_EXECUTOR);
    assert.deepEqual(out.effective['review_routes.deepseek'],
      ['hy4-flash-review', 'savant-review', 'codex-review', 'agy-review', 'agy-sonnet-review']);
    assert.equal(out.effective.orchestrator_family, 'anthropic');
  });

  it('the plain output lists each layer and only configured keys', () => {
    writeProject({ orchestrator_family: 'openai' });
    const res = delegate(['config', 'show']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`^user ${join(atomicHome, 'delegate', 'config.json')} missing$`, 'm'));
    assert.match(res.stdout, new RegExp(`^project ${projectPath()} present$`, 'm'));
    assert.match(res.stdout, /^orchestrator_family: openai \[project\]$/m);
    // A built-in key is hidden without --all and printed with it.
    assert.doesNotMatch(res.stdout, /^executor_routes\.implement:/m);
    const all = delegate(['config', 'show', '--all']);
    assert.equal(all.status, 0, all.stderr);
    assert.match(all.stdout, new RegExp(`^executor_routes\\.implement: ${BUILTIN_EXECUTOR.join(',')} \\[builtin\\]$`, 'm'));
  });

  it('user, project and project-local override each other in that order', () => {
    writeUser({ executor_routes: { default: ['flash'] } });
    let out = showJson();
    assert.deepEqual(out.effective['executor_routes.default'], ['flash']);
    assert.equal(out.sources['executor_routes.default'].source, 'user');
    assert.deepEqual(out.effective['executor_routes.implement'], ['flash']);

    writeProject({ executor_routes: { default: 'codex' } });
    out = showJson();
    assert.deepEqual(out.effective['executor_routes.default'], ['codex']);
    assert.equal(out.sources['executor_routes.default'].source, 'project');

    writeProject({ executor_routes: { default: ['savant'] } }, 'delegate.local.json');
    out = showJson();
    assert.deepEqual(out.effective['executor_routes.default'], ['savant']);
    assert.equal(out.sources['executor_routes.default'].source, 'project-local');
    assert.deepEqual(out.effective['executor_routes.implement'], ['savant']);
  });

  it('an inherited route reports the source of the key it fell back to', () => {
    const userPath = writeUser({
      executor_routes: { default: ['flash'] },
      review_routes: { default: ['codex-review'] },
    });
    let out = showJson();
    assert.equal(out.sources['executor_routes.default'].source, 'user');
    assert.equal(out.sources['executor_routes.implement'].source, 'user');
    assert.equal(out.sources['executor_routes.implement'].path, userPath);
    assert.equal(out.sources['executor_routes.open_design'].source, 'user');
    assert.equal(out.sources['review_routes.tencent'].source, 'user');
    assert.equal(out.sources['orchestrator_family'].source, 'builtin');
    const all = delegate(['config', 'show', '--all']);
    assert.equal(all.status, 0, all.stderr);
    assert.match(all.stdout, /^executor_routes\.implement: .* \[user\]$/m);

    // A key set directly keeps its own source, and open_design never borrows a role key.
    writeProject({ executor_routes: { implement: ['codex'] } });
    out = showJson();
    assert.equal(out.sources['executor_routes.implement'].source, 'project');
    assert.equal(out.sources['executor_routes.fix'].source, 'user');
    assert.equal(out.sources['executor_routes.open_design'].source, 'user');
  });

  it('from a linked worktree it reads the project files of the main checkout', () => {
    const linked = join(root, 'linked');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/config', linked);
    const path = writeProject({ executor_routes: { default: ['codex'] } });
    const out = showJson({}, linked);
    assert.deepEqual(out.effective['executor_routes.default'], ['codex']);
    assert.equal(out.sources['executor_routes.default'].source, 'project');
    assert.equal(out.sources['executor_routes.default'].path, path);
    const layer = out.layers.find(entry => entry.path === path);
    assert.ok(layer, 'the main checkout project file is a layer');
    assert.equal(layer.exists, true);
  });

  it('a review route names a review profile, so flash is read back as flash-review', () => {
    writeProject({ review_routes: { default: ['flash'] } });
    const out = showJson();
    assert.deepEqual(out.effective['review_routes.default'], ['flash-review']);
    assert.deepEqual(out.effective['review_routes.deepseek'], ['flash-review']);
    assert.deepEqual(out.effective['review_routes.tencent'], ['flash-review']);
  });

  it('an invalid layer exits 2 naming the file and the key, never falling back', () => {
    const cases = [
      { name: 'invalid JSON', content: '{"executor_routes": ', key: null, detail: /invalid JSON/ },
      { name: 'unknown key', content: { bogus: {} }, key: 'bogus' },
      { name: 'unknown profile', content: { executor_routes: { default: ['nope'] } },
        key: 'executor_routes.default', detail: /nope/ },
      { name: 'executor is a review profile', content: { executor_routes: { default: ['flash-review'] } },
        key: 'executor_routes.default' },
      { name: 'repeated profile', content: { executor_routes: { default: ['flash', 'deepseek-light'] } },
        key: 'executor_routes.default', detail: /repeated profile/ },
      { name: 'review is not a review profile', content: { review_routes: { default: ['codex'] } },
        key: 'review_routes.default' },
    ];
    for (const testCase of cases) {
      const path = writeProject(testCase.content);
      const res = delegate(['config', 'show']);
      assert.equal(res.status, 2, `${testCase.name}: ${res.stderr}`);
      assert.ok(res.stderr.includes(path), `${testCase.name} names the file: ${res.stderr}`);
      if (testCase.key) assert.ok(res.stderr.includes(testCase.key),
        `${testCase.name} names the key: ${res.stderr}`);
      if (testCase.detail) assert.match(res.stderr, testCase.detail, testCase.name);
      const check = delegate(['config', 'check']);
      assert.equal(check.status, 2, `${testCase.name} check: ${check.stderr}`);
    }
  });

  it('config check prints the number of existing layers when every one is valid', () => {
    writeProject({ orchestrator_family: 'openai' });
    const res = delegate(['config', 'check']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), 'ok: 1 layer(s)');
  });

  it('an open-design request uses open_design, then default, never the role route', () => {
    writeProject({ executor_routes: { implement: ['codex'] } });
    let out = showJson();
    assert.deepEqual(out.effective['executor_routes.open_design'], BUILTIN_EXECUTOR);
    assert.deepEqual(out.effective['executor_routes.implement'], ['codex']);

    writeProject({ executor_routes: { implement: ['codex'], default: ['savant'] } });
    out = showJson();
    assert.deepEqual(out.effective['executor_routes.open_design'], ['savant']);

    writeProject({ executor_routes: { implement: ['codex'], default: ['savant'], open_design: ['flash'] } });
    out = showJson();
    assert.deepEqual(out.effective['executor_routes.open_design'], ['flash']);
  });

  it('a layer that is not valid UTF-8 exits 2 naming the file', () => {
    const path = projectPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from([0xff, 0xfe, 0x7b, 0x7d]));
    const res = delegate(['config', 'check']);
    assert.equal(res.status, 2, res.stderr);
    assert.ok(res.stderr.includes(path), res.stderr);
    assert.doesNotMatch(res.stderr, /Traceback/);
  });

  it('a directory at a config path is an error, not a missing layer', () => {
    const path = projectPath();
    mkdirSync(path, { recursive: true });
    const check = delegate(['config', 'check']);
    assert.equal(check.status, 2, check.stderr);
    assert.ok(check.stderr.includes(path), check.stderr);
    const show = delegate(['config', 'show']);
    assert.equal(show.status, 2, show.stderr);
    assert.ok(show.stderr.includes(path), show.stderr);
  });

  it('config get prints the effective value and refuses an unknown key', () => {
    writeProject({ executor_routes: { default: ['flash', 'savant'] } });
    const ok = delegate(['config', 'get', 'executor_routes.default']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.trim(), 'flash,savant');
    const bad = delegate(['config', 'get', 'executor_routes.nope']);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /unknown key/);
  });

  it('config set writes the project layer and config get reads it back', () => {
    const res = delegate(['config', 'set', 'executor_routes.default', 'savant,codex', '--scope', 'project']);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(existsSync(projectPath()), 'the project file is created');
    const written = JSON.parse(readFileSync(projectPath(), 'utf8'));
    assert.equal(written.version, 1);
    const get = delegate(['config', 'get', 'executor_routes.default']);
    assert.equal(get.status, 0, get.stderr);
    assert.equal(get.stdout.trim(), 'savant,codex');
  });

  it('the project-local set wins and unset restores the project value', () => {
    for (const [scope, value] of [['user', 'flash'], ['project', 'codex'], ['project-local', 'savant']]) {
      const res = delegate(['config', 'set', 'executor_routes.default', value, '--scope', scope]);
      assert.equal(res.status, 0, `${scope}: ${res.stderr}`);
    }
    let get = delegate(['config', 'get', 'executor_routes.default']);
    assert.equal(get.stdout.trim(), 'savant');
    const unset = delegate(['config', 'unset', 'executor_routes.default', '--scope', 'project-local']);
    assert.equal(unset.status, 0, unset.stderr);
    get = delegate(['config', 'get', 'executor_routes.default']);
    assert.equal(get.stdout.trim(), 'codex');
  });

  it('every config_change record keeps the old and the new value on set, replace and unset', () => {
    const family = delegate(['config', 'set', 'orchestrator_family', 'openai', '--scope', 'project']);
    assert.equal(family.status, 0, family.stderr);
    for (const [action, value] of [['set', 'savant,codex'], ['set', 'flash'], ['unset']]) {
      const args = ['config', action, 'executor_routes.default', ...(value ? [value] : []), '--scope', 'project'];
      const res = delegate(args);
      assert.equal(res.status, 0, `${action}: ${res.stderr}`);
    }
    const records = readLogRecords(atomicHome).filter(record => record.kind === 'config_change');
    assert.deepEqual(records.map(({ scope, path, key, before, after }) => ({ scope, path, key, before, after })), [
      { scope: 'project', path: projectPath(), key: 'orchestrator_family', before: null, after: 'openai' },
      { scope: 'project', path: projectPath(), key: 'executor_routes.default', before: null, after: 'savant,codex' },
      { scope: 'project', path: projectPath(), key: 'executor_routes.default', before: 'savant,codex', after: 'flash' },
      { scope: 'project', path: projectPath(), key: 'executor_routes.default', before: 'flash', after: null },
    ]);
    // The replacement and the removal never drop the value of another key.
    assert.deepEqual(JSON.parse(readFileSync(projectPath(), 'utf8')),
      { version: 1, orchestrator_family: 'openai' });
  });

  it('config set waits for the lock, and two sets keep both keys', async () => {
    const path = projectPath();
    const lockPath = `${path}.lock`;
    mkdirSync(dirname(lockPath), { recursive: true });
    const holder = await holdLock(lockPath, 1);
    try {
      const started = Date.now();
      const res = delegate(['config', 'set', 'executor_routes.default', 'flash', '--scope', 'project']);
      const waited = Date.now() - started;
      assert.equal(res.status, 0, res.stderr);
      assert.ok(waited >= 400, `config set waited for the lock (${waited} ms)`);
      assert.ok(waited < 5000, `config set did not wait forever (${waited} ms)`);
    } finally {
      await waitExit(holder);
    }
    // Two writers of different keys run together: the lock serializes them and
    // each one reads the other's write before changing its own key.
    const [first, second] = await Promise.all([
      spawnSet('executor_routes.implement', 'savant'),
      spawnSet('review_routes.tencent', 'flash-review'),
    ]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    const written = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(written.executor_routes.default, 'flash');
    assert.equal(written.executor_routes.implement, 'savant');
    assert.equal(written.review_routes.tencent, 'flash-review');
  });

  it('an invalid profile exits 2 and leaves the file byte-identical', () => {
    const path = writeProject({ executor_routes: { default: ['flash'] } });
    const before = readFileSync(path);
    const res = delegate(['config', 'set', 'executor_routes.default', 'nope', '--scope', 'project']);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /nope/);
    assert.deepEqual(readFileSync(path), before);
  });

  it('from a linked worktree project writes the worktree and project-local the main checkout', () => {
    const linked = join(root, 'linked');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/write-config', linked);
    let res = delegate(['config', 'set', 'executor_routes.default', 'codex', '--scope', 'project'], {}, linked);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(existsSync(join(linked, '.atomic-skills', 'delegate.json')));
    assert.equal(existsSync(projectPath()), false);
    res = delegate(['config', 'set', 'executor_routes.default', 'savant', '--scope', 'project-local'], {}, linked);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(existsSync(projectPath('delegate.local.json')));
    assert.equal(existsSync(join(linked, '.atomic-skills', 'delegate.local.json')), false);
  });
});

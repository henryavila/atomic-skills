import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  git,
  initGitRepo,
  makeFakeBin,
  runDelegate,
} from './helpers/delegate-runner-kit.js';

describe('delegate.py route reads the layered route config', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-config-route-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    mkdirSync(join(atomicHome, 'delegate'), { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    const fakes = makeFakeBin(root, ['opencode', 'codex', 'agy', 'claude']);
    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_NO_FALLBACK_PATHS: '1',
      DELEGATE_CODEX_MODEL: undefined,
      DELEGATE_OPENCODE_MODEL: undefined,
      DELEGATE_COOLDOWN_CODEX: undefined,
      DELEGATE_COOLDOWN_AGY: undefined,
      DELEGATE_COOLDOWN_OPENCODE: undefined,
      TZ: 'UTC',
      DELEGATE_NOW: '2026-11-20T15:00:00Z',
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

  function routeText(args = [], env = {}, cwd = repoDir) {
    return runDelegate(['route', '--role', 'implement', ...args], { ...baseEnv, ...env }, cwd);
  }

  function route(args = [], env = {}, cwd = repoDir) {
    const res = routeText(args, env, cwd);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }

  function routeJson(args = [], env = {}, cwd = repoDir) {
    return route(['--json', ...args], env, cwd);
  }

  it('a project route replaces the built-in route and the output says where it came from', () => {
    const path = writeProject({ executor_routes: { default: ['savant', 'codex'] } });
    const out = routeJson();
    assert.deepEqual(out.route, ['savant', 'codex']);
    assert.equal(out.config.sources['executor_routes.default'].source, 'project');
    assert.equal(out.config.sources['executor_routes.default'].path, path);
    const layer = out.config.layers.find(entry => entry.label === 'project');
    assert.equal(layer.path, path);
    assert.equal(layer.exists, true);

    const text = routeText();
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /^route: savant,codex \[project\]$/m);
    assert.match(text.stdout, new RegExp(`^config: project ${path}$`, 'm'));
    // A layer that is not there gets no config line.
    assert.doesNotMatch(text.stdout, /^config: user /m);
  });

  it('a local override is named project local, not project-local', () => {
    writeProject({ executor_routes: { default: ['savant'] } }, 'delegate.local.json');
    const text = routeText();
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /^route: savant \[project local\]$/m);
  });

  it('the role key overrides default, and another role still gets default', () => {
    writeProject({ executor_routes: { default: ['savant', 'codex'], implement: ['flash'] } });
    assert.deepEqual(routeJson().route, ['flash']);
    assert.deepEqual(routeJson(['--role', 'fix']).route, ['savant', 'codex']);
  });

  it('open_design is used with --open-design', () => {
    writeProject({ executor_routes: { default: ['savant'], open_design: ['codex'] } });
    assert.deepEqual(routeJson(['--open-design']).route, ['codex']);
    assert.deepEqual(routeJson().route, ['savant']);
  });

  it('a configured review route shows in review_routes and leaves the other families alone', () => {
    writeProject({ review_routes: { subquadratic: ['codex-review'] } });
    const out = routeJson();
    assert.deepEqual(out.review_routes.subquadratic, ['codex-review']);
    assert.deepEqual(out.review_routes.deepseek,
      ['hy4-flash-review', 'savant-review', 'codex-review', 'agy-review', 'agy-sonnet-review']);
  });

  it('the config picks the orchestrator family, and the flag overrides it', () => {
    writeProject({ orchestrator_family: 'anthropic' });
    assert.equal(routeJson().cheap_reviewer, 'claude-haiku-review');
    assert.equal(routeJson(['--orchestrator-family', 'subquadratic']).cheap_reviewer, null);
    // The family alone comes from the file too, not only the built-in default.
    writeProject({ orchestrator_family: 'subquadratic' });
    assert.equal(routeJson().cheap_reviewer, null);
    assert.equal(routeJson(['--orchestrator-family', 'anthropic']).cheap_reviewer,
      'claude-haiku-review');
  });

  it('--cwd pointing at a linked worktree reads the main checkout project file', () => {
    const linked = join(root, 'linked');
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/route-config', linked);
    const path = writeProject({ executor_routes: { default: ['codex'] } });
    const out = routeJson(['--cwd', linked]);
    assert.deepEqual(out.route, ['codex']);
    assert.equal(out.config.sources['executor_routes.default'].source, 'project');
    assert.equal(out.config.sources['executor_routes.default'].path, path);
  });

  it('an invalid profile exits 2 naming the file and the key', () => {
    const path = writeProject({ executor_routes: { default: ['nope'] } });
    const res = routeText();
    assert.equal(res.status, 2, res.stderr);
    assert.ok(res.stderr.includes(path), res.stderr);
    assert.ok(res.stderr.includes('executor_routes.default'), res.stderr);
    assert.match(res.stderr, /nope/);
    assert.doesNotMatch(res.stderr, /Traceback/);
  });
});

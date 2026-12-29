import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, PYTHON3, git, initGitRepo, makeFakeBin, readLogRecords } from './helpers/delegate-runner-kit.js';
import { installSkills } from '../src/install.js';

// Which runner code wrote a record (A3.4) and the exception record (A3.6). The
// runner is copied into a throwaway repository, tagged or not, or into a plain
// directory the way the installer leaves it, so the checkout this suite runs
// from (tagged on a release, a branch otherwise) never decides the answer.
const ASSETS = join(REPO_ROOT, 'skills/shared/delegate-assets');

function execHash(dir) {
  const res = spawnSync(PYTHON3, ['-B', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); '
    + 'from delegate_lib.runner_version import code_hash; print(code_hash(sys.argv[2]))', ASSETS, dir],
  { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

describe('delegate.py runner version and exception records', () => {
  let root;
  let home;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-version-')));
    home = join(root, 'atomic-home');
    mkdirSync(join(home, 'delegate'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // A package checkout with the runner at skills/shared/delegate-assets.
  function checkout(name, tag) {
    const dir = join(root, name);
    initGitRepo(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@henryavila/atomic-skills', version: '9.9.9' }));
    cpSync(join(ASSETS, 'delegate.py'), join(dir, 'skills/shared/delegate-assets/delegate.py'));
    cpSync(join(ASSETS, 'delegate_lib'), join(dir, 'skills/shared/delegate-assets/delegate_lib'), {
      recursive: true, filter: (src) => !src.includes('__pycache__'),
    });
    writeFileSync(join(dir, '.gitignore'), '__pycache__/\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'runner');
    if (tag) git(dir, 'tag', tag);
    return dir;
  }
  // An installed copy: a plain directory, with blank lines dropped and a
  // path rewritten in a comment, as the installer does.
  function installed(fromDir) {
    const dir = join(root, 'installed');
    cpSync(join(fromDir, 'skills/shared/delegate-assets'), dir, { recursive: true });
    const file = join(dir, 'delegate_lib/runner_version.py');
    const text = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).join('\n');
    writeFileSync(file, '# ~/.claude/atomic-skills/_assets/delegate_lib/runner_version.py\n' + text + '\n');
    return dir;
  }
  function delegate(assetsDir, args, env = {}) {
    return spawnSync(PYTHON3, ['-B', join(assetsDir, 'delegate.py'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${makeFakeBin(root).binDir}:${process.env.PATH}`, ATOMIC_SKILLS_HOME: home, HOME: join(root, 'home'), DELEGATE_QUIET_UNRELEASED: '', ...env },
      cwd: root,
    });
  }
  function runnerOf(assetsDir) {
    const res = delegate(assetsDir, ['status', '--json']);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout).runner;
  }
  // `run` without --confirmed stops after the warning, before any launch.
  function warningOf(assetsDir) {
    const res = delegate(assetsDir, ['run', '--id', 'V1', '--task', 't', '--role', 'implement',
      '--profile', 'flash', '--cwd', root, '--card', join(root, 'card.md')]);
    return res.stderr.split('\n').filter((l) => l.includes('not a published release'));
  }

  it('a checkout on a release tag is a release and prints no warning', () => {
    const dir = checkout('tagged', 'v9.9.9');
    const assets = join(dir, 'skills/shared/delegate-assets');
    const info = runnerOf(assets);
    assert.equal(info.source, 'checkout');
    assert.equal(info.release, 'v9.9.9');
    assert.equal(info.commit, git(dir, 'rev-parse', 'HEAD'));
    assert.match(info.code, /^[0-9a-f]{16}$/);
    assert.deepEqual(warningOf(assets), []);
  });

  it('a checkout on a branch, or with uncommitted changes, is not a release and warns', () => {
    const dir = checkout('branch');
    const assets = join(dir, 'skills/shared/delegate-assets');
    const info = runnerOf(assets);
    assert.equal(info.release, null);
    assert.equal(info.branch, 'main');
    assert.equal(info.dirty, undefined);
    assert.match(warningOf(assets)[0], /not a published release: main at [0-9a-f]{8} \(/);
    git(dir, 'tag', 'v9.9.9');
    appendFileSync(join(assets, 'delegate_lib/core.py'), '\nDRAFT = 1\n');
    const dirty = runnerOf(assets);
    assert.equal(dirty.dirty, true);
    assert.equal(dirty.release, null);
    assert.match(warningOf(assets)[0], /uncommitted changes/);
  });

  it('warns only on the commands that launch: run, pipeline and review-pending --id', () => {
    const assets = join(checkout('launch'), 'skills/shared/delegate-assets');
    const warns = (args) => delegate(assets, args).stderr.includes('not a published release');
    assert.equal(warns(['review-pending', '--id', 'P1']), true);
    assert.equal(warns(['pipeline', '--id', 'P2', '--task', 't', '--role', 'implement', '--route', 'flash',
      '--cwd', root, '--card', join(root, 'card.md')]), true);
    for (const args of [['review-pending'], ['review-pending', '--drop', 'P1', '--reason', 'gone'],
      ['review-pending', '--id', 'P1', '--drop', 'P1', '--reason', 'gone'], ['status'], ['status', '--json'],
      ['route', '--role', 'implement'], ['report'], ['usage']]) {
      assert.equal(warns(args), false, args.join(' '));
    }
  });

  it('an installed copy names the commit of the checkout it came from, by the code hash', () => {
    const dir = checkout('source', 'v9.9.9');
    const copy = installed(dir);
    writeFileSync(join(home, 'package-root'), dir + '\n');
    const info = runnerOf(copy);
    assert.equal(info.source, 'installed');
    assert.equal(info.installed_from, dir);
    assert.equal(info.code, runnerOf(join(dir, 'skills/shared/delegate-assets')).code);
    assert.equal(info.commit, git(dir, 'rev-parse', 'HEAD'));
    assert.equal(info.release, 'v9.9.9');
    assert.deepEqual(warningOf(copy), []);
    // The checkout moves on: its commit is no longer the installed code.
    appendFileSync(join(dir, 'skills/shared/delegate-assets/delegate_lib/core.py'), '\nNEXT = 1\n');
    git(dir, 'commit', '-qam', 'next');
    const stale = runnerOf(copy);
    assert.equal(stale.stale, true);
    assert.equal(stale.commit, null);
    assert.equal(stale.release, null);
    assert.match(warningOf(copy)[0], /installed from a checkout that moved on/);
  });

  it('the installer\'s real copy hashes like its source, so the commit is never lost to rendering', () => {
    const project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    installSkills(project, { language: 'en', ides: ['claude-code'], skillsDir: join(REPO_ROOT, 'skills'),
      metaDir: join(REPO_ROOT, 'meta') });
    const hashOf = (dir) => execHash(dir);
    assert.equal(hashOf(join(project, '.claude/atomic-skills/_assets')), hashOf(ASSETS));
  });

  it('a copy installed inside an application repository is an install, not that repository\'s release (L4-REV F01)', () => {
    const app = join(root, 'app');
    initGitRepo(app);
    const copy = join(app, '.claude/atomic-skills/_assets');
    cpSync(join(ASSETS, 'delegate.py'), join(copy, 'delegate.py'));
    cpSync(join(ASSETS, 'delegate_lib'), join(copy, 'delegate_lib'), {
      recursive: true, filter: (src) => !src.includes('__pycache__'),
    });
    writeFileSync(join(app, '.gitignore'), '__pycache__/\n');
    git(app, 'add', '-A');
    git(app, 'commit', '-q', '-m', 'app with an installed runner');
    git(app, 'tag', 'v42.0.0');
    const info = runnerOf(copy);
    assert.equal(info.source, 'installed');
    assert.equal(info.release, null);
    assert.notEqual(info.commit, git(app, 'rev-parse', 'HEAD'));
    assert.match(warningOf(copy)[0], /not a published release/);
  });

  it('an installed copy from a package without git (npm) is the published version', () => {
    const pkg = join(root, 'npm-package');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@henryavila/atomic-skills', version: '2.9.0' }));
    const copy = installed(checkout('any'));
    writeFileSync(join(home, 'package-root'), pkg + '\n');
    const info = runnerOf(copy);
    assert.equal(info.release, 'v2.9.0');
    assert.equal(info.version, '2.9.0');
  });

  it('every record carries the runner, and status names it', () => {
    const assets = join(checkout('rec'), 'skills/shared/delegate-assets');
    const res = delegate(assets, ['exception', '--id', 'EX-1', '--reason', 'the session implemented the skill itself',
      '--implemented-by', 'claude-opus', '--task', 'leva 4', '--cwd', root]);
    assert.equal(res.status, 0, res.stderr);
    const rec = readLogRecords(home).at(-1);
    assert.equal(rec.kind, 'exception');
    assert.equal(rec.exception, 'no_runner');
    assert.equal(rec.reason, 'the session implemented the skill itself');
    assert.equal(rec.implemented_by, 'claude-opus');
    assert.equal(rec.runner.code, runnerOf(assets).code);
    const status = delegate(assets, ['status']);
    assert.match(status.stdout, /^runner: main at [0-9a-f]{8} \(/m);
    const report = delegate(assets, ['report']);
    assert.match(report.stdout, /^- exception \| EX-1 \| no_runner \| .*: the session implemented the skill itself$/m);
  });

  // The same cases on the module itself (not a copy), so they run the file the
  // coverage gate measures.
  function inModule(code, env = {}) {
    const res = spawnSync(PYTHON3, ['-B', '-c', `import sys, json
sys.path.insert(0, sys.argv[1])
from delegate_lib import runner_version as rv
${code}`, ASSETS], { encoding: 'utf8',
      env: { ...process.env, ATOMIC_SKILLS_HOME: home, DELEGATE_QUIET_UNRELEASED: '', ...env } });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim().split('\n');
  }

  it('the module reads an installed copy by its package root: none, npm, same code, moved on, dirty', () => {
    const fromInstall = 'info = {"code": rv.code_hash(), "path": "x"}\nrv._from_install(info)\nprint(json.dumps(info))';
    assert.deepEqual(JSON.parse(inModule(fromInstall)[0]),
      { code: JSON.parse(inModule('print(json.dumps(rv.code_hash()))')[0]), path: 'x', source: 'installed', release: null });
    const pkg = join(root, 'npm-package');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '2.9.0' }));
    writeFileSync(join(home, 'package-root'), pkg);
    assert.equal(JSON.parse(inModule(fromInstall)[0]).release, 'v2.9.0');
    const dir = checkout('module-source', 'v9.9.9');
    writeFileSync(join(home, 'package-root'), dir);
    const same = JSON.parse(inModule(fromInstall)[0]);
    assert.equal(same.commit, git(dir, 'rev-parse', 'HEAD'));
    assert.equal(same.release, 'v9.9.9');
    appendFileSync(join(dir, 'skills/shared/delegate-assets/delegate.py'), '\n# only a comment\n');
    const dirty = JSON.parse(inModule(fromInstall)[0]);
    assert.equal(dirty.dirty, true);
    assert.equal(dirty.release, null);
    appendFileSync(join(dir, 'skills/shared/delegate-assets/delegate.py'), 'X = 1\n');
    assert.equal(JSON.parse(inModule(fromInstall)[0]).stale, true);
  });

  it('the module describes a release, a branch, a draft and a stale install, and warns only off a release', () => {
    const lines = inModule(`for info in ({"release": "v1.0.0", "code": "c"},
             {"branch": "main", "commit": "0123456789ab", "code": "c", "path": "p"},
             {"source": "installed", "commit": None, "stale": True, "code": "c", "path": "p"},
             {"branch": "b", "commit": "abc", "dirty": True, "code": "c", "path": "p"}):
    print(rv.describe(info))
rv._INFO = {"release": "v1.0.0", "code": "c"}
print(rv.unreleased_warning())
rv._INFO = {"branch": "main", "commit": "0123456789ab", "code": "c", "path": "p"}
print(rv.unreleased_warning() is not None)
print(rv.runner_info() == rv._INFO and rv.runner_info() is not rv._INFO)`);
    assert.deepEqual(lines.slice(0, 4), [
      'release v1.0.0 (c)',
      'main at 01234567 (c, p)',
      'installed at unknown commit, installed from a checkout that moved on (c, p)',
      'b at abc, uncommitted changes (c, p)',
    ]);
    assert.deepEqual(lines.slice(4), ['None', 'True', 'True']);
    assert.deepEqual(inModule('print(rv.unreleased_warning())', { DELEGATE_QUIET_UNRELEASED: '1' }), ['None']);
  });

  it('refuses an exception without a reason', () => {
    const assets = join(checkout('noreason'), 'skills/shared/delegate-assets');
    const res = delegate(assets, ['exception', '--id', 'EX-2', '--reason', '  ']);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--reason must say why/);
  });
});

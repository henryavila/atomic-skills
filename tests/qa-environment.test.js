import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { useRunningNode } from './helpers/real-node.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('qa/environment.py', () => {
  let tmp;
  let repo;
  let bin;

  const write = (path, body, mode = 0o644) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    chmodSync(path, mode);
  };
  const json = (path, value) => write(join(repo, path), JSON.stringify(value));
  /** A command that prints one line and exits. */
  const fake = (name, line, exit = 0) => write(join(bin, name), `#!/bin/sh\necho "${line}"\nexit ${exit}\n`, 0o755);
  const check = (mode = 'full', env = {}) => spawnSync('python3', ['-I', join(repo, 'qa/environment.py'), mode], {
    encoding: 'utf8', env: { ...process.env, QA_VENV: '', PATH: `${bin}${delimiter}${process.env.PATH}`, ...env },
  });
  const refuses = (pattern, result = check()) => {
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, pattern);
    assert.equal(result.stderr.trim().split('\n').length, 1, result.stderr);
  };

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'qa-env-')));
    repo = join(tmp, 'repo');
    bin = join(tmp, 'bin');
    mkdirSync(join(repo, 'qa'), { recursive: true });
    mkdirSync(bin);
    copyFileSync(join(ROOT, 'qa/environment.py'), join(repo, 'qa/environment.py'));
    // The real Node, whatever launcher the developer has on PATH.
    write(join(bin, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, 0o755);
    fake('npm', '10.0.0');
    json('package.json', { engines: { node: '^22.18.0 || >=24.11.0' } });
    const packages = { '': {}, 'node_modules/a': { version: '1.0.0' }, 'node_modules/b': { version: '2.0.0', optional: true } };
    json('package-lock.json', { packages });
    json('node_modules/.package-lock.json', { packages: { 'node_modules/a': { version: '1.0.0' } } });
  });

  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('says nothing when the machine is ready', () => {
    const result = check();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout + result.stderr, '');
  });

  it('names a tool that does not start and one that is missing', () => {
    fake('npm', 'npm is broken', 1);
    refuses(/npm does not start \(npm is broken\) — reinstall it/);
    const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    const alone = spawnSync(python, ['-I', join(repo, 'qa/environment.py'), 'full'],
      { encoding: 'utf8', env: { PATH: join(tmp, 'nothing') } });
    assert.equal(alone.status, 2);
    assert.match(alone.stderr, /git is not on PATH/);
  });

  it('refuses a Node that needs the HOME of the user', () => {
    const shim = join(bin, 'node');
    write(shim, `#!/bin/sh
if [ "$HOME" != "${tmp}" ]; then echo "node is not available"; exit 1; fi
if [ "$1" = "-p" ]; then echo "${shim}"; else echo v22.18.0; fi
`, 0o755);
    refuses(/does not start with a temporary HOME \(node is not available\).*first on PATH/, check('full', { HOME: tmp }));
  });

  it('refuses a Node outside the range of package.json', () => {
    for (const [version, fits] of [['v22.18.0', true], ['v22.17.9', false], ['v23.0.0', false],
      ['v24.10.0', false], ['v24.11.0', true], ['v26.1.0', true]]) {
      write(join(bin, 'node'), `#!/bin/sh\nif [ "$1" = "-p" ]; then echo "$0"; else echo ${version}; fi\n`, 0o755);
      if (fits) assert.equal(check().status, 0, version);
      else refuses(/package\.json asks for .* — switch the Node version/);
    }
  });

  it('refuses missing or outdated node_modules', () => {
    json('node_modules/.package-lock.json', { packages: { 'node_modules/a': { version: '0.9.0' } } });
    refuses(/differs from package-lock\.json \(1 packages, first node_modules\/a\) — run npm ci/);
    rmSync(join(repo, 'node_modules'), { recursive: true });
    refuses(/node_modules is missing — run npm ci/);
  });

  it('refuses a qa/.venv that is missing or not pinned, but not on commit', () => {
    write(join(repo, 'qa/requirements.txt'), 'mypy==1.13.0\nruff==0.8.4\nshellcheck-py==0.11.0.1\n');
    refuses(/qa\/\.venv\/bin\/python does not start — run scripts\/qa\.sh setup/);
    assert.equal(check('changed').status, 0);
    write(join(repo, 'qa/.venv/bin/python'), '#!/bin/sh\necho \'{"mypy": "1.13.0", "ruff": "0.1.0", "shellcheck_py": "0.11.0.1"}\'\n', 0o755);
    refuses(/lacks the pinned ruff — run scripts\/qa\.sh setup/);
  });

  it('names the folder of QA_VENV when that one is not pinned', () => {
    write(join(repo, 'qa/requirements.txt'), 'ruff==0.8.4\n');
    const venv = join(tmp, 'other-venv');
    write(join(venv, 'bin/python'), '#!/bin/sh\necho \'{"ruff": "0.1.0"}\'\n', 0o755);
    const result = check('full', { QA_VENV: venv });
    refuses(/lacks the pinned ruff/, result);
    assert.ok(result.stderr.includes(`environment: ${venv} lacks`), result.stderr);
    assert.ok(result.stderr.includes(`run ${venv}/bin/python -m pip install -r qa/requirements.txt`), result.stderr);
  });

  it('refuses a disk with less than 1 GB free', () => {
    const probe = `import runpy, shutil, sys, collections
free = float(sys.argv[2])
shutil.disk_usage = lambda folder: collections.namedtuple('Usage', 'free')(free)
sys.argv = [sys.argv[1], 'changed']
runpy.run_path(sys.argv[0], run_name='__main__')`;
    const withFree = (bytes) => spawnSync('python3', ['-c', probe, join(repo, 'qa/environment.py'), bytes], {
      encoding: 'utf8', env: { ...process.env, TMPDIR: repo, QA_VENV: '', PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
    assert.equal(withFree('2e9').status, 0);
    const low = withFree('5e8');
    assert.equal(low.status, 2, low.stderr);
    assert.match(low.stderr, /has 0\.5 GB free, below 1 GB — free some space/);
  });

  it('ignores a notice on stderr of a tool that works', () => {
    write(join(bin, 'node'), `#!/bin/sh\necho "notice: default node" >&2\nexec "${process.execPath}" "$@"\n`, 0o755);
    write(join(repo, 'qa/requirements.txt'), 'mypy==1.13.0\n');
    write(join(repo, 'qa/.venv/bin/python'), '#!/bin/sh\necho "warning: old pip" >&2\necho \'{"mypy": "1.13.0"}\'\n', 0o755);
    const result = check();
    assert.equal(result.status, 0, result.stderr);
  });

  it('refuses an unknown mode', () => {
    refuses(/usage: /, check('other'));
  });

  it('runs before the measurers of qa.sh, which then measures nothing', () => {
    write(join(repo, 'scripts/qa.sh'), '', 0o755);
    copyFileSync(join(ROOT, 'scripts/qa.sh'), join(repo, 'scripts/qa.sh'));
    spawnSync('git', ['init', '-q', repo]);
    const touched = join(tmp, 'measured');
    write(join(repo, 'qa/measure/size'), `#!/bin/sh\ntouch "${touched}"\n`, 0o755);
    rmSync(join(repo, 'node_modules'), { recursive: true });
    for (const mode of ['changed', 'fast', 'full', 'strong']) {
      const result = spawnSync('/bin/bash', [join(repo, 'scripts/qa.sh'), mode], {
        cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
      });
      assert.equal(result.status, 2, `${mode}: ${result.stderr}`);
      assert.match(result.stderr, /node_modules is missing — run npm ci\nqa: the environment is not ready/);
    }
    assert.equal(existsSync(touched), false);
  });

  it('gives the tests a node that starts with any HOME', () => {
    const env = useRunningNode({ PATH: '/usr/bin:/bin', HOME: join(tmp, 'nobody') });
    const result = spawnSync('/bin/sh', ['-c', 'node -p process.execPath'], { encoding: 'utf8', env });
    assert.equal(result.stdout.trim(), process.execPath, result.stderr);
  });
});

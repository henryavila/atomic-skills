import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import {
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
  runDelegate,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

describe('delegate.py executor working directory', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let linkedDir;
  let launcherDir;
  let cardPath;
  let outDir;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-cwd-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    linkedDir = join(root, 'linked');
    launcherDir = join(root, 'launcher');
    outDir = join(root, 'out');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(launcherDir, { recursive: true });
    initGitRepo(repoDir);
    // The executor runs in a linked worktree, not in the folder the runner
    // itself was launched from.
    git(repoDir, 'worktree', 'add', '-q', '-b', 'feat/cwd', linkedDir);

    const fakes = makeFakeBin(root);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task CWD-1\nImplement feature X.\n');

    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      FAKE_PWD_OUTPUT: '1',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('a local executor starts in --cwd, not in the directory the runner was launched from', () => {
    const res = runDelegate([
      'run', '--id', 'CWD1', '--task', 'executor cwd', '--role', 'implement',
      '--profile', 'flash', '--cwd', linkedDir, '--card', cardPath, '--out', outDir,
      '--confirmed',
    ], { ...baseEnv, PWD: launcherDir }, launcherDir);
    assert.equal(res.status, 0, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.failure, 'none', res.stderr);
    const out = readFileSync(rec.stdout, 'utf8');
    assert.match(out, /^PWD=.*$/m);
    assert.equal(out.match(/^PWD=(.*)$/m)[1], linkedDir);
    // Both the variable the CLI reads and the directory it actually runs in.
    assert.equal(out.match(/^PWD_REAL=(.*)$/m)[1], linkedDir);
  });
});

import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  lockFileName, pruneEmptyLockRoot, resourceIdentity, withSharedRuntimeLocks,
} from '../src/runtime-locks.js';

/** A pid that belonged to a process which has already exited. */
function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

describe('withSharedRuntimeLocks', () => {
  let home;
  let previousHome;
  let lockRoot;
  let basePath;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'runtime-locks-'));
    previousHome = process.env.HOME;
    process.env.HOME = home;
    lockRoot = join(home, '.atomic-skills', 'locks');
    basePath = join(home, 'project');
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  function lockPath(kind, target) {
    return join(lockRoot, lockFileName(resourceIdentity(kind, target)));
  }

  /** The runtime-index lock sorts last, so the other two are already held when it blocks. */
  function runtimeIndexLock() {
    return lockPath('runtime-index', resolve(join(home, '.atomic-skills')));
  }

  function writeLock(path, content) {
    mkdirSync(lockRoot, { recursive: true });
    writeFileSync(path, content);
  }

  it('takes over a lock left by a process that has exited', () => {
    writeLock(runtimeIndexLock(), JSON.stringify({ pid: deadPid() }));

    const result = withSharedRuntimeLocks({ basePath, timeoutMs: 1000 }, () => 'ran');

    assert.equal(result, 'ran');
    assert.equal(existsSync(lockRoot), false);
  });

  it('times out on a lock held by a live process and releases the locks it took', () => {
    writeLock(runtimeIndexLock(), JSON.stringify({ pid: process.pid }));
    let ran = false;

    assert.throws(
      () => withSharedRuntimeLocks({ basePath, timeoutMs: 50 }, () => { ran = true; }),
      (err) => err.code === 'LOCK_TIMEOUT',
    );

    assert.equal(ran, false);
    assert.deepEqual(readdirSync(lockRoot), [basename(runtimeIndexLock())]);
  });

  const unreadableLocks = [
    { name: 'empty', content: '' },
    { name: 'corrupt', content: '{not json' },
  ];
  for (const { name, content } of unreadableLocks) {
    it(`does not take over an ${name} lock file`, () => {
      writeLock(runtimeIndexLock(), content);

      assert.throws(
        () => withSharedRuntimeLocks({ basePath, timeoutMs: 50 }, () => 'ran'),
        (err) => err.code === 'LOCK_TIMEOUT',
      );

      assert.equal(existsSync(runtimeIndexLock()), true);
    });
  }

  it('holds one more lock when a fingerprint is given', () => {
    const without = withSharedRuntimeLocks({ basePath }, () => readdirSync(lockRoot).length);

    const withFingerprint = withSharedRuntimeLocks({ basePath, fingerprint: 'abc123' }, () => readdirSync(lockRoot).length);

    assert.equal(without, 3);
    assert.equal(withFingerprint, 4);
  });

  it('releases every lock and passes the error on when the function throws', () => {
    assert.throws(
      () => withSharedRuntimeLocks({ basePath }, () => { throw new Error('boom'); }),
      /boom/,
    );

    assert.equal(existsSync(lockRoot), false);
  });
});

describe('pruneEmptyLockRoot', () => {
  let lockRoot;

  beforeEach(() => {
    lockRoot = join(mkdtempSync(join(tmpdir(), 'prune-locks-')), 'locks');
    mkdirSync(lockRoot);
  });

  afterEach(() => {
    rmSync(join(lockRoot, '..'), { recursive: true, force: true });
  });

  it('removes empty and dead-process locks and keeps live, corrupt and directory entries', () => {
    writeFileSync(join(lockRoot, 'empty.lock'), '');
    writeFileSync(join(lockRoot, 'dead.lock'), JSON.stringify({ pid: deadPid() }));
    writeFileSync(join(lockRoot, 'live.lock'), JSON.stringify({ pid: process.pid }));
    writeFileSync(join(lockRoot, 'corrupt.lock'), '{not json');
    mkdirSync(join(lockRoot, 'nested'));

    pruneEmptyLockRoot(lockRoot);

    assert.deepEqual(readdirSync(lockRoot).sort(), ['corrupt.lock', 'live.lock', 'nested']);
  });

  it('removes the lock directory once it is empty', () => {
    writeFileSync(join(lockRoot, 'dead.lock'), JSON.stringify({ pid: deadPid() }));

    pruneEmptyLockRoot(lockRoot);

    assert.equal(existsSync(lockRoot), false);
  });
});

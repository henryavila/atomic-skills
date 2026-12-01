import { spawnSync } from 'node:child_process';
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
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DELEGATE_PY,
  PYTHON3,
  initGitRepo,
  makeFakeBin,
  makeFakeRemoteRunner,
  runDelegate,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

// A --host run first reads the host's disk from the same doctor report it uses
// for readiness. Below the floor it collects once and reads again; the daily
// collection is what keeps that from being the normal case.

describe('delegate.py remote disk floor', () => {
  let root;
  let atomicHome;
  let emptyHome;
  let repoDir;
  let cardPath;
  let outDir;
  let remote;
  let baseEnv;
  const gbKb = 1024 * 1024;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-floor-')));
    atomicHome = join(root, 'atomic-home');
    emptyHome = join(root, 'empty-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    mkdirSync(atomicHome, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const fakes = makeFakeBin(root);
    remote = makeFakeRemoteRunner(root);

    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task FLOOR-1\nImplement feature X.\n');

    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: emptyHome,
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_REMOTE_RUNNER: remote.path,
      FAKE_REMOTE_ROOT: remote.root,
      FAKE_REMOTE_ARGV_LOG: remote.argvLog,
      FAKE_ARGV_FILE: join(root, 'captured.argv.json'),
      FAKE_STDOUT: 'did the task\n',
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function runArgs(id = 'FLOOR') {
    return ['run', '--id', id, '--task', 'floor task', '--role', 'implement',
      '--profile', 'flash', '--cwd', repoDir, '--card', cardPath,
      '--out', outDir, '--confirmed', '--host', 'devbox'];
  }

  function env(extra = {}) {
    return { ...baseEnv, ...extra };
  }

  function records() {
    return readLogRecords(atomicHome);
  }

  function gcRuns() {
    if (!existsSync(remote.argvLog)) return 0;
    return readFileSync(remote.argvLog, 'utf8')
      .split('\n')
      .filter(line => line.includes('remote-gc.sh')).length;
  }

  it('F01 sends the run and records the free space when the host is above the floor', () => {
    const res = runDelegate(runArgs(), env({ FAKE_REMOTE_DISK_KB: String(64 * gbKb) }));
    assert.equal(res.status, 0, res.stderr);
    const [rec] = records();
    assert.equal(rec.failure, 'none');
    assert.equal(rec.remote_free_mb, 64 * 1024);
  });

  it('F02 collects once and sends the run when the collection frees enough space', () => {
    const marker = join(root, 'gc-ran');
    const res = runDelegate(runArgs(), env({
      FAKE_REMOTE_DISK_KB: String(1 * gbKb),
      FAKE_REMOTE_DISK_AFTER_KB: String(64 * gbKb),
      FAKE_REMOTE_GC_MARKER: marker,
      DELEGATE_REMOTE_GC_INTERVAL: '0',
    }));
    assert.equal(res.status, 0, res.stderr);
    const [rec] = records();
    assert.equal(rec.failure, 'none');
    assert.equal(rec.remote_gc.ran, true);
    assert.equal(rec.remote_gc.reason, 'floor');
    assert.equal(Number.isInteger(rec.remote_gc.freed_mb), true);
    assert.ok(rec.remote_gc.freed_mb >= 0);
    assert.equal(rec.remote_free_mb, 64 * 1024);
    assert.equal(existsSync(marker), true);
  });

  it('F03 refuses a host that is still below the floor after the collection', () => {
    const res = runDelegate(runArgs(), env({
      FAKE_REMOTE_DISK_KB: String(1 * gbKb),
      FAKE_REMOTE_DISK_AFTER_KB: String(1 * gbKb),
      FAKE_REMOTE_GC_MARKER: join(root, 'gc-ran'),
      DELEGATE_REMOTE_GC_INTERVAL: '0',
    }));
    assert.equal(res.status, 1, res.stderr);
    const [rec] = records();
    assert.equal(rec.failure, 'remote_not_ready');
    assert.match(
      rec.remote_error,
      /^host devbox has 1\.0 GB free, below the 20 GB floor \(DELEGATE_REMOTE_MIN_FREE_GB\); remote-gc freed \d+ MB$/,
    );
    assert.equal(existsSync(join(root, 'captured.argv.json')), false,
      'the executor was never launched');
  });

  it('F04 a zero floor never blocks and an invalid floor is a usage error', () => {
    const sent = runDelegate(runArgs(), env({
      FAKE_REMOTE_DISK_KB: String(1 * gbKb),
      DELEGATE_REMOTE_MIN_FREE_GB: '0',
      DELEGATE_REMOTE_GC_INTERVAL: '0',
    }));
    assert.equal(sent.status, 0, sent.stderr);
    const [rec] = records();
    assert.equal(rec.failure, 'none');

    const bad = runDelegate(runArgs('FLOOR-BAD'), env({ DELEGATE_REMOTE_MIN_FREE_GB: 'twenty' }));
    assert.equal(bad.status, 2, bad.stderr);
    assert.match(bad.stderr, /DELEGATE_REMOTE_MIN_FREE_GB/);
  });

  it('F05 sends the run when no remote-disk check can be read', () => {
    const res = runDelegate(runArgs(), env());
    assert.equal(res.status, 0, res.stderr);
    const [rec] = records();
    assert.equal(rec.failure, 'none');
    assert.equal('remote_free_mb' in rec, false);
  });

  it('F06 collects at most once per interval and records when it did', () => {
    const disk = env({ FAKE_REMOTE_DISK_KB: String(64 * gbKb) });
    const stamp = join(atomicHome, 'delegate', 'remote-gc', 'devbox');

    const first = runDelegate(runArgs('FLOOR-1'), disk);
    assert.equal(first.status, 0, first.stderr);
    const firstRec = records().find(rec => rec.id === 'FLOOR-1');
    assert.equal(firstRec.remote_gc.reason, 'interval');
    assert.equal(existsSync(stamp), true);
    const afterFirst = gcRuns();
    assert.ok(afterFirst >= 1);

    const second = runDelegate(runArgs('FLOOR-2'), disk);
    assert.equal(second.status, 0, second.stderr);
    const secondRec = records().find(rec => rec.id === 'FLOOR-2');
    assert.equal('remote_gc' in secondRec, false);
    assert.equal(secondRec.remote_free_mb, 64 * 1024);
    assert.equal(gcRuns(), afterFirst, 'a second run inside the interval does not collect');

    const old = new Date(Date.now() - 25 * 3600 * 1000);
    utimesSync(stamp, old, old);
    const third = runDelegate(runArgs('FLOOR-3'), disk);
    assert.equal(third.status, 0, third.stderr);
    const thirdRec = records().find(rec => rec.id === 'FLOOR-3');
    assert.equal(thirdRec.remote_gc.reason, 'interval');
    assert.ok(gcRuns() > afterFirst, 'an aged stamp collects again');

    const off = runDelegate(runArgs('FLOOR-4'), env({
      FAKE_REMOTE_DISK_KB: String(64 * gbKb),
      DELEGATE_REMOTE_GC_INTERVAL: '0',
    }));
    assert.equal(off.status, 0, off.stderr);
    const offRec = records().find(rec => rec.id === 'FLOOR-4');
    assert.equal('remote_gc' in offRec, false);
  });

  it('F07 a collection that fails does not fail the run', () => {
    const wrapper = join(root, 'gc-fails-runner');
    writeFileSync(wrapper, `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "remote-gc.sh" ]; then
    echo "gc exploded" >&2
    exit 9
  fi
done
exec "$FAKE_REMOTE_RUNNER_FAKE" "$@"
`);
    chmodSync(wrapper, 0o755);
    const res = runDelegate(runArgs(), env({
      DELEGATE_REMOTE_RUNNER: wrapper,
      FAKE_REMOTE_RUNNER_FAKE: remote.path,
      FAKE_REMOTE_DISK_KB: String(64 * gbKb),
    }));
    assert.equal(res.status, 0, res.stderr);
    const [rec] = records();
    assert.equal(rec.failure, 'none');
    assert.equal('remote_gc' in rec, false);
    assert.match(res.stderr, /gc exploded/);
    assert.equal(res.stderr.trim().split('\n').length, 1, `one line on stderr: ${res.stderr}`);
  });
  it('allows only one simultaneous collection and recovers a dead owner claim', () => {
    const code = `import sys, os, time, threading, subprocess
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0, ${JSON.stringify(dirname(DELEGATE_PY))})
from delegate_lib import remote_disk as d
os.environ["DELEGATE_REMOTE_MIN_FREE_GB"] = "0"
os.environ["DELEGATE_REMOTE_GC_INTERVAL"] = "1"
stamp = d.remote_gc_stamp("race")
stamp.parent.mkdir(parents=True, exist_ok=True)
barrier = threading.Barrier(4)
loser = threading.Event()
original_reason = d._remote_gc_reason
calls = []
def reason(*args):
    result = original_reason(*args)
    barrier.wait(timeout=10)
    return result
def collect(*args):
    calls.append(1)
    assert loser.wait(10), "other callers waited for the collection"
    return 7, "", None
def check():
    pending = {}
    try:
        d.check_remote_disk("race", ".", {}, pending)
        return pending
    finally:
        loser.set()
d._remote_gc_reason = reason
d.remote_gc_automatic = collect
d.remote_checks = lambda host: {}
with ThreadPoolExecutor(max_workers=4) as pool:
    results = list(pool.map(lambda _: check(), range(4)))
assert len(calls) == 1, calls
assert sum("remote_gc" in row for row in results) == 1
# A process dies while holding the same flock, leaving an old claim file.
claim = stamp.parent / ".claims" / stamp.name
claim.parent.mkdir(parents=True, exist_ok=True)
subprocess.run([sys.executable, "-c", "import fcntl, os, sys; f = open(sys.argv[1], 'a'); fcntl.flock(f, fcntl.LOCK_EX); os._exit(0)", str(claim)], check=True)
os.utime(claim, (time.time() - 86400, time.time() - 86400))
os.utime(stamp, (time.time() - 86400, time.time() - 86400))
d._remote_gc_reason = original_reason
pending = {}
d.check_remote_disk("race", ".", {}, pending)
assert len(calls) == 2
assert pending["remote_gc"]["ran"]
`;
    const res = spawnSync(PYTHON3, ['-B', '-c', code], {
      encoding: 'utf8', env: { ...process.env, ...baseEnv }, timeout: 60000,
    });
    assert.equal(res.status, 0, res.stderr);
  });

  it('caps the automatic collection on the host at twenty minutes', () => {
    const res = runDelegate(runArgs(), env({ FAKE_REMOTE_DISK_KB: String(64 * gbKb) }));
    assert.equal(res.status, 0, res.stderr);
    const argv = readFileSync(remote.argvLog, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).find(args => args.includes('remote-gc.sh'));
    assert.equal(argv[argv.indexOf('--timeout') + 1], '1200');
  });

  it('reads the smallest valid filesystem report and validates custom floor and interval settings', () => {
    const code = `import sys, os, argparse
sys.path.insert(0, ${JSON.stringify(dirname(DELEGATE_PY))})
from delegate_lib.remote_disk import remote_free_mb, remote_min_free_mb, remote_gc_interval_s
assert remote_free_mb({"noise": {}, "remote-disk-1": None,
    "remote-disk-2": {"detail": "unreadable"},
    "remote-disk-3": {"detail": "2097152 kB free under /"},
    "remote-disk-4": {"detail": "1048576 kB free under /data"}}) == 1024
assert remote_free_mb(None) is None
os.environ["DELEGATE_REMOTE_MIN_FREE_GB"] = "0.5"
assert remote_min_free_mb() == 512
os.environ["DELEGATE_REMOTE_GC_INTERVAL"] = "90m"
assert remote_gc_interval_s() == 5400
os.environ["DELEGATE_REMOTE_GC_INTERVAL"] = "invalid"
try:
    remote_gc_interval_s()
except SystemExit as exc:
    assert exc.code == 2
else:
    raise AssertionError("invalid interval accepted")
`;
    const res = spawnSync(PYTHON3, ['-B', '-c', code], {
      encoding: 'utf8', env: { ...process.env, ...baseEnv }, timeout: 60000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /DELEGATE_REMOTE_GC_INTERVAL must be a duration/);
  });

  // Two floor callers can disagree: one wins the claim and collects while the
  // other already read the disk below the floor. The loser must decide again
  // from a new reading, not collect on the winner's behalf.

  function runScenario(aboveFloorGb, body, ageStampOnCollect = false) {
    const code = `import os, sys, threading
sys.path.insert(0, ${JSON.stringify(dirname(DELEGATE_PY))})
from delegate_lib import remote_disk as d
os.environ["DELEGATE_REMOTE_MIN_FREE_GB"] = "20"
os.environ["DELEGATE_REMOTE_GC_INTERVAL"] = "0"
gb = 1024 * 1024
after_gb = ${aboveFloorGb}
state = {"kb": 1 * gb}
collections = []
reads = {}
read_at_collect = {}
first_done = threading.Event()
both_read = threading.Barrier(2)
results = {}
real_reason = d._remote_gc_reason

def checks():
    name = threading.current_thread().name
    reads[name] = reads.get(name, 0) + 1
    return {"remote-disk-1": {"detail": str(state["kb"]) + " kB free under /"}}

def reason(*args):
    result = real_reason(*args)
    both_read.wait(10)
    if threading.current_thread().name == "second":
        assert first_done.wait(10), "the winner never finished"
    return result

def collect(host, cwd):
    collections.append(1)
    read_at_collect[threading.current_thread().name] = reads.get(threading.current_thread().name, 0)
    state["kb"] = after_gb * gb
${ageStampOnCollect ? `    # An inode timestamp comes from a clock coarser than the callers' clock,
    # so a collection that did happen can look older than their reading. Model
    # that: roll the winner's stamp back after it wrote it.
    os.utime(d.remote_gc_stamp("race"), (0, 0))
` : ''}    return 7, "", None

def call(name):
    pending = {}
    try:
        d.check_remote_disk("race", ".", checks(), pending)
    except BaseException as exc:
        results[name] = ("error", exc)
    else:
        results[name] = ("ok", pending)
    finally:
        if name == "first":
            first_done.set()

d._remote_gc_reason = reason
d.remote_gc_automatic = collect
d.remote_checks = lambda host: checks()
first = threading.Thread(target=call, args=("first",), name="first")
second = threading.Thread(target=call, args=("second",), name="second")
first.start(); second.start()
first.join(20); second.join(20)
assert not first.is_alive() and not second.is_alive(), "a caller hung"
${body}
`;
    return spawnSync(PYTHON3, ['-B', '-c', code], {
      encoding: 'utf8', env: { ...process.env, ...baseEnv }, timeout: 60000,
    });
  }

  it('F08 a floor caller that arrives after the winner collects nothing when the host is above the floor', () => {
    const res = runScenario(64, `
assert len(collections) == 1, collections
assert results["first"][0] == "ok", results["first"]
assert results["second"][0] == "ok", results["second"]
pending = results["second"][1]
assert pending["remote_free_mb"] == 64 * 1024, pending
assert "remote_gc" not in pending, pending
assert reads["second"] == 2, reads
`);
    assert.equal(res.status, 0, res.stderr);
  });

  it('F09 a floor caller that arrives after the winner collects again when the host is still below the floor', () => {
    const res = runScenario(10, `
assert len(collections) == 2, collections
assert read_at_collect["second"] == 2, read_at_collect
for name in ("first", "second"):
    kind, outcome = results[name]
    assert kind == "error", results
    assert outcome.failure == "remote_not_ready", outcome
    assert "below the 20 GB floor" in str(outcome), outcome
`);
    assert.equal(res.status, 0, res.stderr);
  });

  it('F11 a floor caller decides from the stamp token, not its coarse inode timestamp', () => {
    const res = runScenario(64, `
assert len(collections) == 1, collections
assert results["second"][0] == "ok", results["second"]
pending = results["second"][1]
assert pending["remote_free_mb"] == 64 * 1024, pending
assert "remote_gc" not in pending, pending
assert reads["second"] == 2, reads
`, true);
    assert.equal(res.status, 0, res.stderr);
  });

  it('F12 _check_remote_host reads the gc generation before the disk report and passes it on', () => {
    const code = `import json, sys, types
sys.path.insert(0, ${JSON.stringify(dirname(DELEGATE_PY))})
import delegate_lib.remote_run as r
order = []
r.remote_gc_generation = lambda h: (order.append("gen"), "TOKEN")[1]
r.remote_checks = lambda h: (order.append("checks"), {})[1]
r.remote_ready = lambda *a, **k: None
r.check_remote_disk = lambda host, cwd, checks, pending, generation=None: order.append(("disk", generation))
r._check_remote_host(types.SimpleNamespace(host="h", cwd=".", pending={}, executor="x"))
print(json.dumps(order))
`;
    const res = spawnSync(PYTHON3, ['-B', '-c', code], {
      encoding: 'utf8', env: { ...process.env, ...baseEnv }, timeout: 60000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout.trim().split('\n').pop()),
      ['gen', 'checks', ['disk', 'TOKEN']]);
  });

  it('F10 a single floor caller reads the disk once before collecting', () => {
    const marker = join(root, 'gc-ran');
    const res = runDelegate(runArgs(), env({
      FAKE_REMOTE_DISK_KB: String(1 * gbKb),
      FAKE_REMOTE_DISK_AFTER_KB: String(64 * gbKb),
      FAKE_REMOTE_GC_MARKER: marker,
      DELEGATE_REMOTE_GC_INTERVAL: '0',
    }));
    assert.equal(res.status, 0, res.stderr);
    const calls = readFileSync(remote.argvLog, 'utf8').trim().split('\n').map(JSON.parse);
    const gcAt = calls.findIndex(args => args.includes('remote-gc.sh'));
    assert.ok(gcAt >= 0, 'the collection ran');
    const doctors = calls.slice(0, gcAt).filter(args => args.includes('doctor'));
    assert.equal(doctors.length, 1, `one reading before the collection: ${JSON.stringify(calls)}`);
  });

});

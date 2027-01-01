import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync, execFileSync, spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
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
  runDelegateAsync,
} from './helpers/delegate-runner-kit.js';
import { delegateSkillText } from './helpers/delegate-skill-text.js';

describe('delegate.py runner', () => {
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

    const fakes = makeFakeBin(root);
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

  let reviewInputRound = 0;
  function reviewRange(separator = '...') {
    const base = git(repoDir, 'rev-parse', 'HEAD');
    const name = `review-input-${++reviewInputRound}.md`;
    writeFileSync(join(repoDir, name), 'changed `````` content\n');
    git(repoDir, 'add', name);
    git(repoDir, 'commit', '-m', 'review input');
    return `${base}${separator}HEAD`;
  }
  function reviewArgs(extra = [], profile = 'agy-review') {
    return ['run', '--id', 'D8', '--task', 'review input', '--role', 'review', '--author-family', 'anthropic',
      '--profile', profile, '--cwd', repoDir, '--card', reviewCardPath,
      '--out', outDir, '--confirmed', ...extra];
  }
  function pythonHarness(code, env = {}) {
    const prelude = `import importlib.util, pathlib, os, sys, json, subprocess, time, signal, threading
spec = importlib.util.spec_from_file_location('delegate', ${JSON.stringify(DELEGATE_PY)})
sys.path.insert(0, str(__import__('pathlib').Path(spec.origin).parent))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)
`;
    return spawnSync(PYTHON3, ['-B', '-c', prelude + code], {
      env: { ...process.env, ...baseEnv, ...env }, encoding: 'utf8', timeout: 60000, detached: true,
    });
  }
  async function waitFor(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await pause(50);
    }
    throw new Error(`${label} timed out after ${timeoutMs}ms`);
  }

  // AS-D10a: the runner leaves no process behind.
  function pidAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  // The writer creates the pid file before it writes the digits, so existence
  // is not enough: wait for a complete number, and read it as tolerantly when
  // cleaning up a test that failed early.
  function readPidFile(pidFile) {
    try {
      const text = readFileSync(pidFile, 'utf8').trim();
      return /^\d+$/.test(text) ? Number(text) : null;
    } catch {
      return null;
    }
  }

  async function waitForPidFile(pidFile, what) {
    let pid = null;
    await waitFor(() => {
      pid = readPidFile(pidFile);
      return pid !== null;
    }, 20000, what);
    return pid;
  }

  function detachedExecutorFake(pidFile, releaseFile, heartbeatFile) {
    writeFileSync(fakePaths.opencode, `#!${PYTHON3}
import pathlib, subprocess, sys, time
if sys.argv[1:] == ["--version"]: print("opencode v2.3.2"); sys.exit(0)
child_code = """import pathlib, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
h = pathlib.Path(sys.argv[1])
i = 0
while True:
    i += 1
    h.write_text(str(i))
    time.sleep(0.05)
"""
child = subprocess.Popen([sys.executable, "-c", child_code, ${JSON.stringify(heartbeatFile)}],
                         start_new_session=True,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
pathlib.Path(${JSON.stringify(pidFile)}).write_text(str(child.pid))
release = pathlib.Path(${JSON.stringify(releaseFile)})
deadline = time.time() + 60
while not release.exists() and time.time() < deadline:
    time.sleep(0.02)
sys.exit(0 if release.exists() else 1)
`);
    chmodSync(fakePaths.opencode, 0o755);
  }

  async function waitForDetachedPoll(heartbeat) {
    // The child heartbeat is the observable; 25 beats (at least 1.25 s) mean
    // the 0.5 s fast poll has run while the child was still attached, so its
    // new group is remembered before the executor exits.
    await waitFor(() => {
      try {
        return Number(readFileSync(heartbeat, 'utf8')) >= 25;
      } catch {
        return false;
      }
    }, 20000, 'detached child poll window');
  }

  function implementArgs(id = 'T-ORPHAN') {
    return ['run', '--id', id, '--task', 'orphan sweep', '--role', 'implement',
      '--profile', 'flash', '--cwd', repoDir, '--card', cardPath,
      '--out', outDir, '--confirmed'];
  }

  it('AS-D10a kills a detached descendant, counts it, and status warns about it', async () => {
    const pidFile = join(root, 'detached.pid');
    const release = join(root, 'detached.release');
    const heartbeat = join(root, 'detached.heartbeat');
    detachedExecutorFake(pidFile, release, heartbeat);
    const run = runDelegateAsync(implementArgs(), baseEnv);
    let detachedPid = null;
    try {
      detachedPid = await waitForPidFile(pidFile, 'detached child start');
      await waitForDetachedPoll(heartbeat);
      writeFileSync(release, 'go');
      const res = await run.done;
      assert.equal(res.status, 0, res.stderr);
      const [rec] = readLogRecords(atomicHome);
      assert.equal(rec.failure, 'none');
      assert.ok(rec.orphans, JSON.stringify(rec));
      assert.equal(rec.orphans.found, 1, JSON.stringify(rec.orphans));
      assert.equal(rec.orphans.killed, 1, JSON.stringify(rec.orphans));
      assert.equal(rec.orphans.tracked, true, JSON.stringify(rec.orphans));
      assert.ok(rec.orphans.polls >= 1, JSON.stringify(rec.orphans));
      assert.match(rec.orphans.method, /^(subreaper\+poll|poll)$/);
      assert.equal(rec.orphans.sample.length, 1, JSON.stringify(rec.orphans));
      assert.equal(typeof rec.orphans.sample[0], 'string');
      assert.ok(rec.orphans.sample[0].length <= 80, rec.orphans.sample[0]);
      await waitFor(() => !pidAlive(detachedPid), 20000, 'detached descendant end');
      const status = runDelegate(['status'], baseEnv);
      assert.equal(status.status, 0, status.stderr);
      assert.match(status.stdout, /warning: recent runs left 1 orphan process/);
    } finally {
      writeFileSync(release, 'go');
      if (detachedPid === null) {
        detachedPid = readPidFile(pidFile);
      }
      if (detachedPid) {
        try { process.kill(detachedPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      if (run.child.exitCode === null) {
        try { run.child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
  });

  it('best-effort platform, login and slot cleanup drop only their own failures', () => {
    const res = pythonHarness(`
import ctypes

def broken(*args, **kwargs):
    raise OSError('no such platform call')

ctypes.CDLL = broken
d.sys.platform = 'linux'
tracker = d.ProcessTracker()
print('tracker', tracker.method)
tracker._subreaper = True
tracker._restore_subreaper()
print('restored')
d.getpass.getuser = broken
text = d.claude_login_help('no login')
print('help', 'Command:' in text)
lock = d.SlotLock()
lock.f = open(d.os.devnull, 'w')
lock.f.close()
lock.__exit__(None, None, None)
print('unlocked')
running = d.RUNNING
running.mkdir(parents=True, exist_ok=True)
broken_json = running / 'opencode-BROKEN.json'
broken_json.write_text('{not json')
list_json = running / 'opencode-LIST.json'
list_json.write_text('[]')
d._clean_stale_slots()
print('cleaned', broken_json.exists(), list_json.exists())
`);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split('\n'), [
      'tracker poll', 'restored', 'help True', 'unlocked', 'cleaned False False',
    ]);
  });

  it('slot cleanup absorbs a pid the kernel cannot name and a lost run with an unhashable profile', () => {
    const res = pythonHarness(`
running = d.RUNNING
running.mkdir(parents=True, exist_ok=True)
huge = running / 'opencode-HUGE.json'
huge.write_text(d.json.dumps({
    'id': 'HUGE', 'pid': 2 ** 100, 'pgid': 2 ** 100,
    'runner_pid': 2 ** 100, 'runner_start': 'darwin:1:2',
    'started': '2026-01-01T00:00:00+00:00', 'profile': 'flash',
}))
remote = d.RUNNING_REMOTE
remote.mkdir(parents=True, exist_ok=True)
bad_profile = remote / 'codex-BAD-t.json'
bad_profile.write_text(d.json.dumps({
    'id': 'BAD', 'profile': [], 'runner_pid': d.os.getpid(),
    'runner_start': 'not-this-process',
    'started': '2026-01-01T00:00:00+00:00',
    'expires': '2026-01-01T00:00:00+00:00', 'token': 't',
}))
d._clean_stale_slots()
print('cleaned', huge.exists(), bad_profile.exists())
`);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split('\n'), ['cleaned False False']);
  });

  it('repo_identity keeps its None fallback on malformed and undecodable git output', () => {
    git(repoDir, 'remote', 'add', 'origin', 'https://example.com/owner/name.git');
    const res = pythonHarness(`
import os

real_git = d.git
d.repo_identity.__globals__["git"] = lambda *args, **kwargs: 'a\\u0000b'
print(d.repo_identity(${JSON.stringify(repoDir)}))
d.repo_identity.__globals__["git"] = real_git

os.environb[b'GIT_CONFIG_COUNT'] = b'1'
os.environb[b'GIT_CONFIG_KEY_0'] = b'url.https://b\\xffd.example/owner/.insteadOf'
os.environb[b'GIT_CONFIG_VALUE_0'] = b'https://example.com/owner/'
print(d.repo_identity(${JSON.stringify(repoDir)}))
print(d.repo_identity(${JSON.stringify(repoDir + '/missing')}))
`);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split('\n'), ['None', 'None', 'None']);
  });

  it('each narrowed error handler propagates a failure outside its expected set', () => {
    const res = pythonHarness(`
import ctypes, types

def injected(*args, **kwargs):
    raise RuntimeError('injected')

def injected_attribute(*args, **kwargs):
    raise AttributeError('injected')

def check(label, exception, call):
    try:
        call()
    except exception:
        print(label, 'propagated')
    except BaseException as exc:
        print(label, 'wrong', type(exc).__name__)
    else:
        print(label, 'swallowed')

real = d.git
d.repo_identity.__globals__["git"] = injected_attribute
check('repo_identity', AttributeError, lambda: d.repo_identity(d.os.getcwd()))
d.repo_identity.__globals__["git"] = real

real = d.getpass.getuser
d.getpass.getuser = injected
check('claude_login_help', RuntimeError, lambda: d.claude_login_help('no login'))
d.getpass.getuser = real

running = d.RUNNING
running.mkdir(parents=True, exist_ok=True)
slot = running / 'opencode-PROP.json'
slot.write_text('{}')
real = d.slot_owned
d._clean_stale_slots.__globals__['slot_owned'] = d.slot_owned = injected
check('slot_cleanup_local', RuntimeError, d._clean_stale_slots)
d._clean_stale_slots.__globals__['slot_owned'] = d.slot_owned = real

real = d._clean_stale_remote
d._clean_stale_slots.__globals__['_clean_stale_remote'] = d._clean_stale_remote = injected
check('slot_cleanup_remote', RuntimeError, d._clean_stale_slots)
d._clean_stale_slots.__globals__['_clean_stale_remote'] = d._clean_stale_remote = real

real_clean = d._clean_stale_slots
d._get_active_slots.__globals__['_clean_stale_slots'] = d._clean_stale_slots = lambda: None
active = running / 'opencode-ACTIVE.json'
active.write_text('{}')
real_loads = d.json.loads
d.json.loads = injected
check('active_slots', RuntimeError, d._get_active_slots)
d.json.loads = real_loads
d._get_active_slots.__globals__['_clean_stale_slots'] = d._clean_stale_slots = real_clean

real = ctypes.CDLL
ctypes.CDLL = injected
platform = d.sys.platform
d.sys.platform = 'linux'
check('tracker_enable', RuntimeError, d.ProcessTracker)
d.sys.platform = platform
ctypes.CDLL = real

tracker = object.__new__(d.ProcessTracker)
tracker._subreaper = True
tracker._previous_subreaper = 0
ctypes.CDLL = injected
check('tracker_restore', RuntimeError, tracker._restore_subreaper)
ctypes.CDLL = real

zone = types.ModuleType('zoneinfo')
class BrokenZone:
    def __init__(self, key):
        raise RuntimeError('injected')
zone.ZoneInfo = BrokenZone
saved = d.sys.modules.get('zoneinfo')
d.sys.modules['zoneinfo'] = zone
check('parse_reset', RuntimeError,
      lambda: d.parse_reset('resets at 5:00 pm (America/New_York)', d.now()))
if saved is None:
    del d.sys.modules['zoneinfo']
else:
    d.sys.modules['zoneinfo'] = saved

class BrokenLock:
    def fileno(self):
        raise RuntimeError('injected')

lock = d.SlotLock()
lock.f = BrokenLock()
check('slot_lock', RuntimeError, lambda: lock.__exit__(None, None, None))

log = d.LOG
log.parent.mkdir(parents=True, exist_ok=True)
log.write_text('{"kind": "run"}\\n')
real_active = d.active_runs
d.cmd_status.__globals__['active_runs'] = d.active_runs = lambda: []
real_loads = d.json.loads
d.json.loads = injected
check('status_log', RuntimeError, lambda: d.cmd_status(types.SimpleNamespace(json=False)))
d.json.loads = real_loads

real_dt = d.dt
class BrokenDateTime(real_dt.datetime):
    @classmethod
    def fromisoformat(cls, value):
        raise RuntimeError('injected')

fake_dt = types.SimpleNamespace(datetime=BrokenDateTime, timedelta=real_dt.timedelta,
                                timezone=real_dt.timezone)
log.write_text(d.json.dumps({
    'kind': 'run', 'id': 'L', 'executor': 'codex', 'failure': 'provider_limit',
    'completed': '2026-01-01T00:00:00+00:00',
}) + '\\n')
d.provider_limit_state.__globals__['dt'] = d.dt = fake_dt
check('status_limit', RuntimeError, lambda: d.cmd_status(types.SimpleNamespace(json=False)))
d.provider_limit_state.__globals__['dt'] = d.dt = real_dt

log.write_text(d.json.dumps({
    'kind': 'run', 'id': 'L2', 'executor': 'codex', 'failure': 'provider_limit',
    'completed': d.now().isoformat(), 'stderr': '/nonexistent/stderr.txt',
}) + '\\n')
class BrokenPath:
    def __init__(self, value):
        self.value = value

    def read_text(self, *args, **kwargs):
        raise RuntimeError('injected')

real_path = d.Path
d.provider_limit_state.__globals__['Path'] = d.Path = BrokenPath
check('status_stderr', RuntimeError, lambda: d.cmd_status(types.SimpleNamespace(json=False)))
d.provider_limit_state.__globals__['Path'] = d.Path = real_path
d.cmd_status.__globals__['active_runs'] = d.active_runs = real_active
`);
    assert.equal(res.status, 0, res.stderr);
    const labels = [
      'repo_identity', 'claude_login_help', 'slot_cleanup_local', 'slot_cleanup_remote',
      'active_slots', 'tracker_enable', 'tracker_restore', 'parse_reset', 'slot_lock',
      'status_log', 'status_limit', 'status_stderr',
    ];
    const lines = res.stdout.trim().split('\n')
      .filter(line => labels.some(label => line.startsWith(`${label} `)));
    assert.deepEqual(lines, labels.map(label => `${label} propagated`), res.stdout);
  });

  it('status skips a malformed log line and an unreadable limit detail', () => {
    const log = join(atomicHome, 'delegate', 'runs.jsonl');
    mkdirSync(dirname(log), { recursive: true });
    const nowIso = new Date().toISOString().replace('Z', '+00:00');
    const good = {
      kind: 'run', id: 'LIMIT-2', profile: 'flash', role: 'implement', executor: 'codex',
      started: nowIso, completed: nowIso,
      failure: 'provider_limit', stderr: join(root, 'missing-stderr.txt'),
    };
    writeFileSync(log, [
      'not json',
      JSON.stringify({ ...good, id: 'LIMIT-1', completed: 'not-a-date' }),
      JSON.stringify(good),
    ].join('\n') + '\n');
    const res = runDelegate(['status'], baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /codex: provider_limit/);
    assert.doesNotMatch(res.stdout, /LIMIT-1/);
  });

  it('AS-D10a never signals a process the executor did not start', async () => {
    const decoy = spawn(PYTHON3, ['-c', 'import time; time.sleep(600)'],
      { detached: true, stdio: 'ignore' });
    decoy.unref();
    const pidFile = join(root, 'detached.pid');
    const release = join(root, 'detached.release');
    const heartbeat = join(root, 'detached.heartbeat');
    detachedExecutorFake(pidFile, release, heartbeat);
    const run = runDelegateAsync(implementArgs('T-NOT-MINE'), baseEnv);
    let detachedPid = null;
    try {
      detachedPid = await waitForPidFile(pidFile, 'detached child start');
      await waitForDetachedPoll(heartbeat);
      writeFileSync(release, 'go');
      const res = await run.done;
      assert.equal(res.status, 0, res.stderr);
      const [rec] = readLogRecords(atomicHome);
      assert.equal(rec.orphans.found, 1, JSON.stringify(rec.orphans));
      assert.ok(!rec.orphans.sample.some(line => line.includes(String(decoy.pid))),
        JSON.stringify(rec.orphans.sample));
      assert.ok(pidAlive(decoy.pid), 'a process outside the executor tree must survive');
    } finally {
      writeFileSync(release, 'go');
      if (detachedPid === null) {
        detachedPid = readPidFile(pidFile);
      }
      if (detachedPid) {
        try { process.kill(detachedPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      try { process.kill(decoy.pid, 'SIGKILL'); } catch { /* already gone */ }
      if (run.child.exitCode === null) {
        try { run.child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
  });

  it('AS-D10a ends a child detached immediately before the executor exits', () => {
    const res = pythonHarness(`
pid_file = pathlib.Path(${JSON.stringify(join(root, 'immediate.pid'))})
release = pathlib.Path(${JSON.stringify(join(root, 'immediate.release'))})
child_code = """import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
time.sleep(600)
"""
leader_code = """import pathlib, subprocess, sys, time
child = subprocess.Popen([sys.executable, "-c", %r], start_new_session=True)
pathlib.Path(%r).write_text(str(child.pid))
release = pathlib.Path(%r)
deadline = time.time() + 20
while not release.exists() and time.time() < deadline:
    time.sleep(.01)
""" % (child_code, str(pid_file), str(release))
leader = subprocess.Popen([sys.executable, "-c", leader_code], start_new_session=True)
tracker = d.ProcessTracker()
try:
 deadline = time.time() + 20
 while True:
  text = pid_file.read_text().strip() if pid_file.exists() else ""
  if text.isdigit():
   break
  assert time.time() < deadline, "the pid file stayed unreadable"
  time.sleep(.01)
 assert text.isdigit(), text
 tracker.watch(leader.pid)
 child_pid = int(text)
 deadline = time.time() + 20
 while child_pid not in tracker.seen and time.time() < deadline: time.sleep(.01)
 assert child_pid in tracker.seen, tracker.seen
 release.write_text("go")
 leader.wait(timeout=20)
 tracker.poll(force=True)
 result = tracker.sweep()
 assert result["found"] >= 1, result
 assert result["killed"] >= 1, result
 assert result["tracked"] is True, result
 assert result["polls"] >= 1, result
 deadline = time.time() + 20
 while time.time() < deadline:
  try: os.kill(child_pid, 0)
  except ProcessLookupError: break
  time.sleep(.05)
 else: raise AssertionError("detached child survived the sweep")
finally:
 release.write_text("go")
 if pid_file.exists():
  text = pid_file.read_text().strip()
  if text.isdigit():
   try: os.kill(int(text), signal.SIGKILL)
   except ProcessLookupError: pass
 if leader.poll() is None: leader.kill(); leader.wait()
`);
    assert.equal(res.status, 0, res.stderr);
  });

  it('AS-D10a polls immediately for a run shorter than the interval', () => {
    const res = pythonHarness(`
pid_file = pathlib.Path(${JSON.stringify(join(root, 'short.pid'))})
release = pathlib.Path(${JSON.stringify(join(root, 'short.release'))})
child_code = """import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
time.sleep(600)
"""
leader_code = """import pathlib, subprocess, sys, time
child = subprocess.Popen([sys.executable, "-c", %r], start_new_session=True)
pathlib.Path(%r).write_text(str(child.pid))
release = pathlib.Path(%r)
deadline = time.time() + 20
while not release.exists() and time.time() < deadline:
    time.sleep(.01)
""" % (child_code, str(pid_file), str(release))
leader = subprocess.Popen([sys.executable, "-c", leader_code], start_new_session=True)
tracker = d.ProcessTracker(interval=60)
try:
 deadline = time.time() + 20
 while True:
  text = pid_file.read_text().strip() if pid_file.exists() else ""
  if text.isdigit():
   break
  assert time.time() < deadline, "the pid file stayed unreadable"
  time.sleep(.01)
 assert text.isdigit(), text
 child_pid = int(text)
 tracker.watch(leader.pid)
 assert tracker.polls == 1, tracker.polls
 assert child_pid in tracker.seen, tracker.seen
 started = time.monotonic()
 release.write_text("go")
 leader.wait(timeout=20)
 assert time.monotonic() - started < 60
 result = tracker.sweep()
 assert result["found"] >= 1, result
 assert result["killed"] >= 1, result
finally:
 release.write_text("go")
 if pid_file.exists():
  text = pid_file.read_text().strip()
  if text.isdigit():
   try: os.kill(int(text), signal.SIGKILL)
   except ProcessLookupError: pass
 if leader.poll() is None: leader.kill(); leader.wait()
`);
    assert.equal(res.status, 0, res.stderr);
  });

  it('AS-D10a never signals a remembered pid whose identity changed', () => {
    const res = pythonHarness(`
pid_file = pathlib.Path(${JSON.stringify(join(root, 'identity.pid'))})
child_code = """import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
time.sleep(600)
"""
leader_code = """import pathlib, subprocess, sys, time
child = subprocess.Popen([sys.executable, "-c", %r], start_new_session=True)
pathlib.Path(%r).write_text(str(child.pid))
time.sleep(60)
""" % (child_code, str(pid_file))
leader = subprocess.Popen([sys.executable, "-c", leader_code], start_new_session=True)
tracker = d.ProcessTracker()
try:
 deadline = time.time() + 20
 while True:
  text = pid_file.read_text().strip() if pid_file.exists() else ""
  if text.isdigit():
   break
  assert time.time() < deadline, "the pid file stayed unreadable"
  time.sleep(.01)
 assert text.isdigit(), text
 child_pid = int(text)
 tracker.watch(leader.pid)
 deadline = time.time() + 20
 while child_pid not in tracker.seen and time.time() < deadline: time.sleep(.01)
 assert child_pid in tracker.seen, tracker.seen
 original = tracker.seen[child_pid]
 table = tracker._table()
 tracker.seen[child_pid] = "forged"
 tracker._remember(child_pid, table)
 assert tracker.seen[child_pid] == original, tracker.seen[child_pid]
 tracker.seen[child_pid] = "forged"
 tracker.poll = lambda *args, **kwargs: None
 calls = []
 original_kill = os.kill
 def guarded(pid, sig):
  if pid == child_pid:
   calls.append((pid, sig))
   return None
  return original_kill(pid, sig)
 os.kill = guarded
 try:
  result = tracker.sweep()
 finally:
  os.kill = original_kill
 assert not calls, calls
 assert result["found"] == 0, result
 os.kill(child_pid, 0)
finally:
 if pid_file.exists():
  text = pid_file.read_text().strip()
  if text.isdigit():
   try: os.kill(int(text), signal.SIGKILL)
   except ProcessLookupError: pass
 if leader.poll() is None: leader.kill(); leader.wait()
`);
    assert.equal(res.status, 0, res.stderr);
  });

  it('AS-D10a the timeout path still sweeps a detached child', () => {
    const pidFile = join(root, 'timeout.pid');
    writeFileSync(fakePaths.opencode, `#!${PYTHON3}
import pathlib, subprocess, sys, time
if sys.argv[1:] == ["--version"]: print("opencode v2.3.2"); sys.exit(0)
child = subprocess.Popen([sys.executable, "-c",
                          "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(600)"],
                         start_new_session=True,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
pathlib.Path(${JSON.stringify(pidFile)}).write_text(str(child.pid))
time.sleep(60)
`);
    chmodSync(fakePaths.opencode, 0o755);
    let detachedPid = null;
    try {
      const res = runDelegate([...implementArgs('T-TIMEOUT'), '--timeout', '1'], baseEnv);
      assert.notEqual(res.status, 0);
      const [rec] = readLogRecords(atomicHome);
      assert.equal(rec.timed_out, true, JSON.stringify(rec));
      assert.equal(rec.failure, 'timeout', JSON.stringify(rec));
      assert.equal(rec.orphans.found, 1, JSON.stringify(rec.orphans));
      assert.equal(rec.orphans.killed, 1, JSON.stringify(rec.orphans));
      assert.equal(rec.orphans.tracked, true, JSON.stringify(rec.orphans));
      detachedPid = readPidFile(pidFile);
      assert.notEqual(detachedPid, null);
      assert.equal(pidAlive(detachedPid), false, 'detached child survived the timeout sweep');
    } finally {
      if (detachedPid === null) {
        detachedPid = readPidFile(pidFile);
      }
      if (detachedPid) {
        try { process.kill(detachedPid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  });

  it('AS-D10a A1 slot timeout exits non-zero and records slot_timeout, launching nothing', () => {
    const res = runDelegate([
      'run', '--id', 'T-SLOT-A1', '--task', 'slot gate', '--role', 'implement',
      '--profile', 'codex', '--cwd', repoDir, '--card', cardPath,
      '--out', outDir, '--wait', '0', '--confirmed',
    ], { ...baseEnv, DELEGATE_MAX_CODEX: '0' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /no free codex slot \(slot wait timed out\)/);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.failure, 'slot_timeout');
    assert.equal(rec.exit_code, null);
    assert.equal(rec.orphans.tracked, false, JSON.stringify(rec.orphans));
    assert.equal(rec.orphans.polls, 0, JSON.stringify(rec.orphans));
    assert.match(rec.orphans.method, /^(subreaper\+poll|poll)$/);
    assert.throws(() => readFileSync(argvFile), { code: 'ENOENT' });
  });

  it('AS-D10a A2 a plain review run with empty output is empty_output and exits non-zero', () => {
    const res = runDelegate(reviewArgs(['--diff-range', reviewRange()], 'agy-review'),
      { ...baseEnv, FAKE_STDOUT: '' });
    assert.equal(res.status, 1, res.stderr);
    const [rec] = readLogRecords(atomicHome);
    assert.equal(rec.failure, 'empty_output');
    assert.equal(rec.exit_code, 0);
    assert.equal(readFileSync(rec.stdout, 'utf8'), '');
  });

  it('AS-D10a A2 refuses a review card with {{DIFF_RANGE}} when no --diff-range is given', () => {
    const args = (extra = []) => ['run', '--id', 'T-PLACEHOLDER', '--task', 'placeholder',
      '--role', 'review', '--author-family', 'anthropic', '--profile', 'codex-review', '--cwd', repoDir,
      '--card', reviewCardPath, '--out', outDir, '--confirmed', ...extra];
    const refused = runDelegate(args(), baseEnv);
    assert.equal(refused.status, 2, refused.stderr);
    assert.equal(refused.stderr.trim().split('\n').length, 1, refused.stderr);
    assert.match(refused.stderr, /^delegate: .*\{\{DIFF_RANGE\}\}.*--diff-range/);
    assert.throws(() => readFileSync(argvFile), { code: 'ENOENT' });
    assert.throws(() => readLogRecords(atomicHome), { code: 'ENOENT' });

    const accepted = runDelegate(args(['--diff-range', reviewRange()]), baseEnv);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(readLogRecords(atomicHome)[0].failure, 'none');
  });

  it('AS-D10a standalone --diff-range replaces {{DIFF_RANGE}} in the card', () => {
    const range = reviewRange();
    const res = runDelegate(reviewArgs(['--diff-range', range], 'codex-review'), baseEnv);
    assert.equal(res.status, 0, res.stderr);
    const stdin = readFileSync(stdinFile, 'utf8');
    assert.doesNotMatch(stdin, /\{\{DIFF_RANGE\}\}/);
    const [base] = range.split('...');
    assert.ok(stdin.includes(`${base}...${git(repoDir, 'rev-parse', 'HEAD')}`), stdin);
  });

  it('AS-D10a reserves a distinct output stem per concurrent run of one id', () => {
    const res = pythonHarness(`
out = pathlib.Path(${JSON.stringify(join(root, 'stems'))})
out.mkdir(parents=True, exist_ok=True)
stems, errors = [], []
def choose():
 try:
  stems.append(d.run_output_paths(out, "same-id", 1)[0].name)
 except Exception as exc:
  errors.append(repr(exc))
threads = [threading.Thread(target=choose) for _ in range(8)]
for thread in threads: thread.start()
for thread in threads: thread.join()
assert not errors, errors
assert len(stems) == 8, stems
assert len(set(stems)) == 8, stems
for name in stems:
 prompt = out / name.replace(".out.md", ".prompt.md")
 assert prompt.exists(), prompt
`);
    assert.equal(res.status, 0, res.stderr);
  });

  it('AS-D10a names a taken pipeline step and a later attempt of a step', () => {
    const res = pythonHarness(`
out = pathlib.Path(${JSON.stringify(join(root, 'step-stems'))})
out.mkdir(parents=True, exist_ok=True)
(out / "ID.step2.prompt.md").write_text("an earlier run of this step")
taken = [path.name for path in d.run_output_paths(out, "ID", 1, step=2)]
later = [path.name for path in d.run_output_paths(out, "ID", 3, step=4)]
print(json.dumps({"taken": taken, "later": later}))
`);
    assert.equal(res.status, 0, res.stderr);
    const stems = JSON.parse(res.stdout.trim().split('\n').at(-1));
    assert.deepEqual(stems.taken, [
      'ID.step2.attempt2.out.md', 'ID.step2.attempt2.err',
      'ID.step2.attempt2.last.md', 'ID.step2.attempt2.prompt.md',
    ]);
    assert.deepEqual(stems.later, [
      'ID.step4.attempt3.out.md', 'ID.step4.attempt3.err',
      'ID.step4.attempt3.last.md', 'ID.step4.attempt3.prompt.md',
    ]);
  });

  it('AS-D10a A4 reusing an id keeps the earlier round output and points each record at its own', () => {
    const first = runDelegate(implementArgs('T-REUSE'), { ...baseEnv, FAKE_STDOUT: 'first round\n' });
    assert.equal(first.status, 0, first.stderr);
    const second = runDelegate(implementArgs('T-REUSE'), { ...baseEnv, FAKE_STDOUT: 'second round\n' });
    assert.equal(second.status, 0, second.stderr);
    const [firstRec, secondRec] = readLogRecords(atomicHome);
    assert.notEqual(secondRec.stdout, firstRec.stdout);
    assert.notEqual(secondRec.prompt, firstRec.prompt);
    assert.match(secondRec.stdout, /T-REUSE\.attempt2\.out\.md$/);
    assert.equal(readFileSync(firstRec.stdout, 'utf8'), 'first round\n');
    assert.equal(readFileSync(secondRec.stdout, 'utf8'), 'second round\n');
    assert.match(readFileSync(secondRec.prompt, 'utf8'), /^# Task CARD-1/);
  });

  it('process tables parse injected /proc and ps output on any host', () => {
    const res = pythonHarness(`
mod = d.ProcessTracker._proc_table.__globals__
real_path = mod['Path']
real_platform = d.sys.platform
real_listdir = d.os.listdir
real_run = d.subprocess.run

stats = {
    '/proc/1/stat': '1 (init) S 0 1 1 0 -1',
    '/proc/22/stat': '22 (bash) R 1 22 22 0',
    '/proc/44/stat': '44 broken',
    '/proc/55/stat': '55 (x) S 1',
    '/proc/66/stat': '66 (z) Z 22 66 66 0',
}
class ProcPath:
    def __init__(self, value):
        self.value = value
    def read_text(self):
        if self.value not in stats:
            raise FileNotFoundError(self.value)
        return stats[self.value]

names = ['self', '1', '22', '33', '44', '55', '66']
mod['Path'] = ProcPath
d.os.listdir = lambda path: names
print('proc', d.ProcessTracker._proc_table())
d.os.listdir = lambda path: ['self', 'cpuinfo']
print('proc-empty', d.ProcessTracker._proc_table())
def denied(path):
    raise PermissionError(path)
d.os.listdir = denied
print('proc-denied', d.ProcessTracker._proc_table())
d.os.listdir = real_listdir
mod['Path'] = real_path

class PsResult:
    def __init__(self, code, out):
        self.returncode, self.stdout = code, out

ps_lines = chr(10).join([
    '  10     1    10 Ss',
    '  11     1    11 R',
    '   1     0     1 S',
    'bad 1 2 S',
    '1 2 3',
    '',
]) + chr(10)
ps_mode = ['ok']
def fake_ps(args, **kwargs):
    if ps_mode[0] == 'oserror':
        raise OSError('ps missing')
    if ps_mode[0] == 'spawn':
        raise d.subprocess.SubprocessError('ps failed')
    return PsResult(1 if ps_mode[0] == 'code' else 0, ps_lines)
d.subprocess.run = fake_ps
print('ps', d.ProcessTracker._ps_table())
for mode in ('code', 'oserror', 'spawn'):
    ps_mode[0] = mode
    print('ps-' + mode, d.ProcessTracker._ps_table())
d.subprocess.run = real_run

real_proc_table = d.ProcessTracker._proc_table
real_ps_table = d.ProcessTracker._ps_table
d.ProcessTracker._proc_table = staticmethod(lambda: {7: (1, 7, 7, 'S')})
d.ProcessTracker._ps_table = staticmethod(lambda: {8: (1, 8, 8, 'S')})
d.sys.platform = 'linux'
print('table-proc', d.ProcessTracker._table())
d.ProcessTracker._proc_table = staticmethod(lambda: None)
print('table-fallback', d.ProcessTracker._table())
d.sys.platform = 'darwin'
print('table-darwin', d.ProcessTracker._table())
d.ProcessTracker._proc_table = real_proc_table
d.ProcessTracker._ps_table = real_ps_table
d.sys.platform = real_platform

nul = bytes([0])
cmdlines = {
    '/proc/5/cmdline': b'python' + nul + b'script.py' + nul,
    '/proc/6/cmdline': b'',
    '/proc/7/cmdline': OSError('gone'),
}
class CmdPath:
    def __init__(self, value):
        self.value = value
    def is_dir(self):
        return self.value == '/proc'
    def read_bytes(self):
        content = cmdlines.get(self.value)
        if isinstance(content, Exception):
            raise content
        return content
mod['Path'] = CmdPath
d.sys.platform = 'linux'
print('commands-proc', d.ProcessTracker._commands([5, 6, 7]))
d.sys.platform = 'darwin'
cmd_text = chr(10).join(['5 python script.py', '  6', 'bad command', '7 tool --flag']) + chr(10)
cmd_mode = ['ok']
def fake_cmd_ps(args, **kwargs):
    if cmd_mode[0] == 'oserror':
        raise OSError('ps missing')
    return PsResult(0, cmd_text)
d.subprocess.run = fake_cmd_ps
print('commands-ps', d.ProcessTracker._commands([5, 7]))
cmd_mode[0] = 'oserror'
print('commands-oserror', d.ProcessTracker._commands([5]))
print('commands-empty', d.ProcessTracker._commands([]))
d.subprocess.run = real_run
mod['Path'] = real_path
`);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split('\n'), [
      "proc {1: (0, 1, 1, 'S'), 22: (1, 22, 22, 'R'), 66: (22, 66, 66, 'Z')}",
      'proc-empty None',
      'proc-denied None',
      "ps {10: (1, 10, 0, 'S'), 11: (1, 11, 0, 'R'), 1: (0, 1, 0, 'S')}",
      'ps-code None',
      'ps-oserror None',
      'ps-spawn None',
      "table-proc {7: (1, 7, 7, 'S')}",
      "table-fallback {8: (1, 8, 8, 'S')}",
      "table-darwin {8: (1, 8, 8, 'S')}",
      "commands-proc {5: 'python script.py'}",
      "commands-ps {5: 'python script.py', 7: 'tool --flag'}",
      'commands-oserror {}',
      'commands-empty {}',
    ]);
  });

  it('subreaper enable and restore take the previous value and fall back silently', () => {
    const res = pythonHarness(`
import ctypes
real_platform = d.sys.platform
real_cdll, real_c_int, real_byref = ctypes.CDLL, ctypes.c_int, ctypes.byref

class Holder:
    def __init__(self, value=0):
        self.value = value
class Libc:
    def __init__(self, fails=(), previous=3):
        self.fails, self.previous, self.calls = set(fails), previous, []
    def prctl(self, option, ref, *rest):
        self.calls.append(option)
        if option == d.PR_GET_CHILD_SUBREAPER:
            ref.value = self.previous
        return -1 if option in self.fails else 0

def install(libc):
    ctypes.CDLL = lambda *args, **kwargs: libc
    ctypes.c_int = Holder
    ctypes.byref = lambda holder: holder
    return libc

d.sys.platform = 'linux'
libc = install(Libc())
tracker = d.ProcessTracker()
print('enable', tracker.method, tracker._subreaper, tracker._previous_subreaper, libc.calls)
tracker._restore_subreaper()
print('restore', tracker._subreaper, libc.calls)
libc = install(Libc(fails=(d.PR_SET_CHILD_SUBREAPER,)))
tracker = d.ProcessTracker()
print('set-fails', tracker.method, tracker._subreaper, libc.calls)
tracker._restore_subreaper()
print('set-fails-restore', libc.calls)
libc = install(Libc(fails=(d.PR_GET_CHILD_SUBREAPER,)))
tracker = d.ProcessTracker()
print('get-fails', tracker.method, tracker._subreaper, tracker._previous_subreaper)
tracker._restore_subreaper()
print('get-fails-restore', libc.calls)
d.sys.platform = 'darwin'
calls = []
tracker = d.ProcessTracker()
print('nonlinux', tracker.method, tracker._subreaper, calls)
ctypes.CDLL, ctypes.c_int, ctypes.byref = real_cdll, real_c_int, real_byref
d.sys.platform = real_platform
`);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split('\n'), [
      "enable subreaper+poll True 3 [37, 36]",
      'restore False [37, 36, 36]',
      'set-fails poll False [37, 36]',
      'set-fails-restore [37, 36]',
      'get-fails subreaper+poll True None',
      'get-fails-restore [37, 36, 36]',
      'nonlinux poll False []',
    ]);
  });

  it('tracker ownership keeps the remembered start identity and scope', () => {
    const res = pythonHarness(`
mod = d.ProcessTracker._proc_table.__globals__
real_platform = d.sys.platform
real_path = mod['Path']
real_identity = mod['process_identity']
real_kill = d.os.kill
real_waitpid = d.os.waitpid

statmap = {
    '/proc/10/stat': '10 (x) Z 1 10 10',
    '/proc/11/stat': '11 (x) S 1 11 11',
    '/proc/12/stat': 'no-paren',
    '/proc/13/stat': '13 (x) X 1 13 13',
}
class StatPath:
    def __init__(self, value):
        self.value = value
    def read_text(self):
        if self.value not in statmap:
            raise FileNotFoundError(self.value)
        return statmap[self.value]
mod['Path'] = StatPath
d.sys.platform = 'linux'
print('zombie', [d.ProcessTracker._zombie(pid) for pid in (10, 11, 12, 13, 14)])
d.sys.platform = 'darwin'
print('zombie-darwin', d.ProcessTracker._zombie(10))
d.sys.platform = real_platform
mod['Path'] = real_path

def bare(**attrs):
    t = object.__new__(d.ProcessTracker)
    t.runner_pid, t.runner_pgid = 1000, 1000
    t.roots, t.own_children = set(), set()
    t.seen, t.pgids, t.sessions = {}, set(), set()
    t.interval, t.slow_interval, t.grace = 0.0, 0.0, 0.0
    t.last_poll, t.started, t.polls = 0.0, None, 0
    t.method, t._subreaper = 'poll', False
    t._previous_subreaper, t._closed = None, False
    t._zombie = lambda pid: False
    for key, value in attrs.items():
        setattr(t, key, value)
    return t

identities = {10: 'id10', 20: 'id20', 30: 'id30', 40: 'id40', 60: 'id60',
              70: 'id70', 80: 'id80', 90: 'id90', 96: 'id96', 97: 'id97',
              200: 'id200', 201: 'id201', 202: 'id202', 203: 'id203'}
mod['process_identity'] = lambda pid: identities.get(pid)

t = bare(seen={pid: 'id%s' % pid for pid in (10, 20, 30, 40, 60, 70, 80, 90, 96, 97)})
identities[10] = 'other'
table = {
    10: (999, 10, 10, 'S'),
    20: (1000, 20, 20, 'S'),
    30: (50, 30, 30, 'S'),
    40: (10, 40, 40, 'S'),
    60: (999, 77, 0, 'S'),
    70: (999, 0, 88, 'S'),
    80: (999, 0, 0, 'Z'),
}
t.roots, t.pgids, t.sessions = {50}, {77}, {88}
t._subreaper = True
print('owned', [t._owned(pid, table) for pid in (10, 20, 30, 40, 60, 70, 80, 90, 95)])
t._subreaper = False
print('owned-nosubreaper', t._owned(20, table))
t._table = lambda: table
print('owned-own-table', t._owned(30))
t.own_children = {96}
print('alive-own-child', t._alive(96))
t._zombie = lambda pid: pid == 97
print('alive-zombie', t._alive(97))
print('alive-unknown', t._alive(95))
t._subreaper = True
print('scope', [t._in_scope(row) for row in [
    (1000, 20, 0, 'S'), (1000, 1000, 0, 'S'), (1, 77, 0, 'S'),
    (1, 0, 88, 'S'), (1, 0, 0, 'S'), (1, 0, 0, 'Z')]])

t2 = bare(roots={5}, own_children={6})
print('remember-missing', t2._remember(7, {}))
print('remember-zombie', t2._remember(7, {7: (1, 7, 7, 'Z')}))
print('remember-runner', t2._remember(1000, {1000: (1, 1000, 1000, 'S')}))
print('remember-root', t2._remember(5, {5: (1, 5, 5, 'S')}))
print('remember-child', t2._remember(6, {6: (1, 6, 6, 'S')}))
print('remember-no-identity', t2._remember(8, {8: (1, 8, 8, 'S')}))
row = {200: (1, 200, 200, 'S')}
print('remember-new', t2._remember(200, row), sorted(t2.seen), sorted(t2.pgids),
      sorted(t2.sessions))
print('remember-again', t2._remember(200, row))
print('remember-narrow', t2._remember(201, {201: (1, 1, 0, 'S')}))
t2._remember_root(9, {})
print('root-missing', 'ok')
t2._remember_root(202, {202: (1, 202, 202, 'S')})
t2._remember_root(203, {203: (1, 1, 0, 'S')})
print('root', sorted(t2.pgids), sorted(t2.sessions))

t3 = bare(roots={1, 2})
identities.update({1: 'id1', 2: 'id2', 3: 'id3'})
tree = {1: (0, 1, 1, 'S'), 2: (1, 2, 2, 'S'), 3: (2, 3, 3, 'S')}
print('walk', sorted(t3._walk_descendants(tree)), sorted(t3.seen))

t4 = bare(pgids={300}, roots={402})
identities[400] = 'id400'
visited = {403}
t4._adopt_scope({400: (9, 300, 300, 'S'), 401: (9, 401, 401, 'S'),
                 402: (9, 300, 300, 'S'), 403: (9, 300, 300, 'S'),
                 409: (9, 9, 9, 'S')}, visited)
print('adopt', sorted(visited), sorted(t4.seen))

t5 = bare(roots={1})
t5._table = lambda: {1: (0, 1, 1, 'S')}
t5.interval = t5.slow_interval = 60
t5.poll(force=True)
print('poll-skip', t5.polls)
t5.poll()
print('poll-skip-again', t5.polls)
t5._table = lambda: None
t5.poll(force=True)
print('poll-empty', t5.polls)
t5.watch(0)
t5.watch('x')
t5.watch(-3)
print('watch-invalid', t5.roots == {1})

t6 = bare(pgids={200}, seen={200: 'id200'})
identities[200] = 'id200'
t6._table = lambda: {200: (1, 200, 200, 'S')}
kills = []
d.os.kill = lambda pid, sig: kills.append((pid, sig))
print('signal', t6._signal([200, 999], 15), kills)
def refuse(pid, sig):
    raise PermissionError('no')
d.os.kill = refuse
print('signal-refused', t6._signal([200], 15))
d.os.kill = real_kill

t7 = bare(seen={300: 'id300'})
identities[300] = 'id300'
print('wait-gone', t7._wait_gone([300, 301], 0))
def no_child(pid, options):
    raise ChildProcessError()
d.os.waitpid = no_child
d.ProcessTracker._reap([1, 2])
d.os.waitpid = real_waitpid
print('reap', 'ok')

mod['process_identity'] = real_identity
`);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split('\n'), [
      'zombie [True, False, True, True, True]',
      'zombie-darwin False',
      'owned [False, True, True, True, True, True, False, False, False]',
      'owned-nosubreaper False',
      'owned-own-table True',
      'alive-own-child False',
      'alive-zombie False',
      'alive-unknown False',
      'scope [True, False, True, True, False, False]',
      'remember-missing False',
      'remember-zombie False',
      'remember-runner False',
      'remember-root False',
      'remember-child False',
      'remember-no-identity False',
      'remember-new True [200] [200] [200]',
      'remember-again False',
      'remember-narrow True',
      'root-missing ok',
      'root [200, 202] [200, 202]',
      'walk [1, 2, 3] [3]',
      'adopt [400, 403] [400]',
      'poll-skip 1',
      'poll-skip-again 1',
      'poll-empty 2',
      'watch-invalid True',
      'signal [200] [(200, 15)]',
      'signal-refused []',
      'wait-gone [300]',
      'reap ok',
    ]);
  });

  it('duration, progress, child observation and termination cover their branches', () => {
    const res = pythonHarness(`
import ctypes
mod = d.wait_for_exit.__globals__

print('duration', [d.duration_arg(v) for v in ('300', '300s', '90m', '2h', '1.5', ' 2H ')])
for bad in ('5d', '-5', '', 'm'):
    try:
        d.duration_arg(bad)
    except d.argparse.ArgumentTypeError as exc:
        print('invalid', repr(bad), 'invalid time' in str(exc))
    else:
        print('invalid', repr(bad), 'accepted')

print('groups', d.group_alive(0), d.group_alive(-1), d.group_alive(os.getpgrp()))
real_killpg = d.os.killpg
d.os.killpg = lambda pgid, sig: (_ for _ in ()).throw(ProcessLookupError())
print('group-missing', d.group_alive(424242))
d.os.killpg = lambda pgid, sig: (_ for _ in ()).throw(PermissionError())
print('group-denied', d.group_alive(424242))
d.os.killpg = real_killpg

class Proc:
    def __init__(self, pid):
        self.pid, self.args, self.returncode = pid, ['fake'], None

def spawn(code, **kwargs):
    return d.subprocess.Popen([d.sys.executable, '-c', code], **kwargs)

live = spawn('import time; time.sleep(60)', start_new_session=True)
try:
    print('child-live', d.child_exited(live.pid))
finally:
    live.kill()
    live.wait()
def wait_exited(proc, probe):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if probe(proc.pid):
            return True
        time.sleep(0.05)
    return False

done = spawn('pass')
try:
    print('child-exited', wait_exited(done, d.child_exited))
finally:
    done.wait()

saved_waitid = d.os.waitid
del d.os.waitid
try:
    live = spawn('import time; time.sleep(60)', start_new_session=True)
    try:
        print('fallback-live', d.child_exited(live.pid))
    finally:
        live.kill()
        live.wait()
    done = spawn('pass')
    try:
        print('fallback-exited', wait_exited(done, d.child_exited))
    finally:
        done.wait()

    real_cdll, real_get_errno = ctypes.CDLL, ctypes.get_errno
    class FakeWait:
        def __init__(self, results):
            self.results = list(results)
            self.argtypes, self.restype = None, None
        def __call__(self, *args):
            return self.results.pop(0)
    class FakeLib:
        def __init__(self, results):
            self.waitid = FakeWait(results)
    try:
        ctypes.CDLL = lambda *args, **kwargs: FakeLib([-1, 0])
        ctypes.get_errno = lambda: d.errno.EINTR
        print('fallback-eintr', d.child_exited(424242))
        ctypes.CDLL = lambda *args, **kwargs: FakeLib([-1])
        ctypes.get_errno = lambda: d.errno.EACCES
        try:
            d.child_exited(424242)
        except OSError as exc:
            print('fallback-error', exc.errno == d.errno.EACCES)
    finally:
        ctypes.CDLL, ctypes.get_errno = real_cdll, real_get_errno
finally:
    d.os.waitid = saved_waitid

real_child_exited = mod['child_exited']
real_getppid = d.os.getppid
class Tracker:
    def __init__(self):
        self.calls = []
    def poll(self, force=False):
        self.calls.append(force)
class Progress:
    def stalled(self):
        return True
mod['child_exited'] = lambda pid: False
try:
    tracker = Tracker()
    d.os.getppid = lambda: 1
    try:
        d.wait_for_exit(Proc(424242), 30, parent_pid=2, tracker=tracker)
    except d.ParentGone:
        print('parent-gone', tracker.calls)
    d.os.getppid = real_getppid
    tracker = Tracker()
    try:
        d.wait_for_exit(Proc(424242), 30, tracker=tracker, progress=Progress())
    except d.Stalled:
        print('stalled', tracker.calls)
    tracker = Tracker()
    try:
        d.wait_for_exit(Proc(424242), 0, tracker=tracker)
    except d.subprocess.TimeoutExpired:
        print('timeout', tracker.calls)
finally:
    mod['child_exited'] = real_child_exited
    d.os.getppid = real_getppid

proc = spawn('import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)',
             start_new_session=True)
try:
    d.terminate_process(proc, grace=0.2)
    print('terminated', proc.returncode is not None)
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait()

short = spawn('import time; time.sleep(0.2)')
try:
    mod['child_exited'] = lambda pid: (_ for _ in ()).throw(ChildProcessError())
    d.stop_process(short)
    print('stop-unowned', short.returncode is not None)
finally:
    mod['child_exited'] = real_child_exited
    if short.poll() is None:
        short.kill()
        short.wait()

raised = []
real_killpg = d.os.killpg
def raising_once(pgid, sig):
    if not raised:
        raised.append(1)
        raise RuntimeError('signal handler')
    return real_killpg(pgid, sig)
victim = spawn('import time; time.sleep(60)', start_new_session=True)
try:
    d.os.killpg = raising_once
    try:
        d.stop_process(victim)
    except RuntimeError:
        print('stop-raising', victim.returncode is not None)
finally:
    d.os.killpg = real_killpg
    if victim.poll() is None:
        victim.kill()
        victim.wait()

class Stuck:
    returncode = 0
    _group_stopped = True
    def wait(self, timeout=None):
        raise d.subprocess.TimeoutExpired('stuck', timeout)
d.stop_process(Stuck())
print('stop-timeout', 'ok')
`);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split('\n'), [
      'duration [300, 300, 5400, 7200, 1.5, 7200]',
      "invalid '5d' True",
      "invalid '-5' True",
      "invalid '' True",
      "invalid 'm' True",
      'groups False False True',
      'group-missing False',
      'group-denied True',
      'child-live False',
      'child-exited True',
      'fallback-live False',
      'fallback-exited True',
      'fallback-eintr False',
      'fallback-error True',
      'parent-gone [True]',
      'stalled [False, True]',
      'timeout [False, True]',
      'terminated True',
      'stop-unowned True',
      'stop-raising True',
      'stop-timeout ok',
    ]);
  });

  it('ProgressWatch publishes progress, times out, and survives a failed write', () => {
    const res = pythonHarness(`
repo = ${JSON.stringify(repoDir)}
data_file = pathlib.Path(repo, 'watch-data.txt')
data_file.write_text('one')
missing = pathlib.Path(repo, 'watch-missing.txt')
slot = pathlib.Path(${JSON.stringify(join(root, 'progress.json'))})
slot_data = {'id': 'P'}
watch = d.ProgressWatch(repo, [data_file, missing], 0, slot, slot_data)
print('init', watch.interval > 0, len(watch.signature[0]))
watch.next_check = 0
print('quiet', watch.stalled())
data_file.write_text('one two')
watch.next_check = 0
print('moved', watch.stalled(), slot.exists(),
      d.json.loads(slot.read_text())['last_progress'] == slot_data['last_progress'])
print('idle', watch.idle_s() >= 0)
watch.idle_timeout, watch.interval = 0.01, 0.0
watch.last = time.monotonic() - 1
watch.next_check = 0
print('timeout', watch.stalled())
plain = d.ProgressWatch(repo, [], 0)
plain.next_check = 0
plain.signature = ('forced',)
print('noslot', plain.stalled())
watch.slot_file = pathlib.Path(repo, 'no-such-dir', 'slot.json')
watch.idle_timeout = 0
data_file.write_text('one two three')
watch.next_check = 0
print('write-fails', watch.stalled())
`);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split('\n'), [
      'init True 2',
      'quiet False',
      'moved False True True',
      'idle True',
      'timeout True',
      'noslot False',
      'write-fails False',
    ]);
  });

  it('AS-D10a text: detached processes are ended and host-only gates stay on the host', () => {
    const skill = delegateSkillText();
    const card = readFileSync(join(REPO_ROOT, 'skills/shared/delegate-assets/card-template.md'), 'utf8');
    for (const text of [skill, card]) {
      assert.match(text, /afterEach/);
      assert.match(text, /`ps`/);
      assert.match(text, /Xcode|simulator|GUI/);
    }
    assert.match(skill, /orphans/);
    assert.match(skill, /every 0\.5 s for the first 10 s and then every 3 s/);
    assert.match(skill, /double-forks between two polls/);
    assert.match(skill, /last 10 runs/);
    assert.match(skill, /`tracked`, `polls`, and `method`/);
    assert.match(skill, /codex.*SSH|SSH.*codex/);
  });

  it('DG-9 text: the card names its worktree and forbids branching, new worktrees and foreign signals', () => {
    const card = readFileSync(join(REPO_ROOT, 'skills/shared/delegate-assets/card-template.md'), 'utf8');
    assert.doesNotMatch(card, /already in the right worktree/);
    assert.match(card, /Your worktree is `<absolute path of the worktree>`: if `pwd` prints anything else, `cd` there before any other command\./);
    assert.match(card, /Do not switch branches, and do not create a branch or a worktree\./);
    assert.match(card, /Never send a signal \(`kill`, `pkill`, `killall`\) to a process you did not start yourself\./);
  });

});

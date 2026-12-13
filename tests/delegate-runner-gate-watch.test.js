import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  initGitRepo,
  makeFakeBin,
  runDelegate,
  runDelegateAsync,
  readLogRecords,
} from './helpers/delegate-runner-kit.js';

// Polls a condition; the pause between polls is the event loop's, not a wait for time to pass.
async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for ${what}`);
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('delegate.py gate timeout, gate status and watch', () => {
  let root;
  let atomicHome;
  let repoDir;
  let outDir;
  let cardPath;
  let reviewCardPath;
  let seqDir;
  let baseEnv;
  const children = [];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-gate-')));
    atomicHome = join(root, 'atomic-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    seqDir = join(root, 'seq');
    for (const dir of [atomicHome, join(root, 'home'), repoDir, seqDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    const fakes = makeFakeBin(root, ['codex', 'agy', 'opencode', 'claude']);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task G1\nImplement feature X.\n');
    reviewCardPath = join(root, 'review.md');
    writeFileSync(reviewCardPath, '# Review G1\nReview the diff.\n');
    writeFileSync(join(seqDir, 'step_0.json'), JSON.stringify({ FAKE_COMMIT_FILE: 'feature.txt' }));
    const review = 'Reviewed.\nTOTAL major=0 medium=0 minor=0\n';
    writeFileSync(join(seqDir, 'step_1.json'), JSON.stringify({ FAKE_STDOUT: review, FAKE_LAST_MESSAGE: review }));
    baseEnv = {
      PATH: `${fakes.binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'home'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_NO_FALLBACK_PATHS: '1',
      FAKE_SEQ_DIR: seqDir,
    };
  });

  afterEach(() => {
    for (const child of children.splice(0)) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
    rmSync(root, { recursive: true, force: true });
  });

  function pipelineArgs(id, gate, extra = []) {
    return ['pipeline', '--id', id, '--task', 'gate case', '--role', 'implement', '--cwd', repoDir,
      '--card', cardPath, '--route', 'flash', '--gate', gate, '--review-card', reviewCardPath,
      '--review-route', 'codex-review', '--out', outDir, '--confirmed', ...extra];
  }

  it('a gate past --gate-timeout is killed with every process it started, and recorded', () => {
    const pidFile = join(root, 'child.pid');
    const res = runDelegate(pipelineArgs('G-TIMEOUT', `sleep 300 & echo $! > ${pidFile}; wait`,
      ['--gate-timeout', '2']), baseEnv);
    assert.equal(res.status, 1, res.stderr);
    const rec = readLogRecords(atomicHome).at(-1);
    assert.equal(rec.kind, 'pipeline');
    assert.equal(rec.outcome, 'gate_failed');
    assert.equal(rec.gate_timed_out, true);
    assert.equal(rec.gate_timeout_s, 2);
    assert.match(rec.error, /gate timed out after 2 s \(--gate-timeout\)/);
    const child = Number(readFileSync(pidFile, 'utf8'));
    assert.equal(alive(child), false, 'the gate child is killed');
    // The gate marker is gone once the gate ends.
    assert.deepEqual(JSON.parse(runDelegate(['status', '--json'], baseEnv).stdout).gates, []);
  });

  it('--gate-timeout defaults to 90 minutes, apart from --timeout, and refuses a short value', () => {
    const res = runDelegate(pipelineArgs('G-DEFAULT', 'true'), baseEnv);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readLogRecords(atomicHome).at(-1).gate_timeout_s, 5400);
    const strict = runDelegate(pipelineArgs('G-SHORT', 'true', ['--gate-timeout', '5']),
      { ...baseEnv, DELEGATE_TEST_STRICT_TIME: '1' });
    assert.equal(strict.status, 2);
    assert.match(strict.stderr, /--gate-timeout 5 is 5 seconds/);
  });

  it('status shows a running gate with its age and idle log; watch wakes on it, then on the end', async () => {
    const ready = join(root, 'gate-ready');
    const release = join(root, 'gate-release');
    const run = runDelegateAsync(pipelineArgs('G-LIVE',
      `touch ${ready}; while [ ! -f ${release} ]; do sleep 0.1; done`), baseEnv);
    children.push(run.child);
    await waitFor(() => existsSync(ready), 30000, 'the gate to start');
    const json = await waitFor(() => {
      const out = JSON.parse(runDelegate(['status', '--json'], baseEnv).stdout);
      return out.gates.length === 1 && out.gates[0].log_idle_s >= 1 ? out : null;
    }, 30000, 'the gate log to be idle for a second');
    assert.equal(json.gates.length, 1);
    const [gate] = json.gates;
    assert.equal(gate.id, 'G-LIVE');
    assert.equal(gate.runner_gone, false);
    assert.equal(gate.log_bytes, 0);
    assert.ok(gate.log_idle_s >= 1, JSON.stringify(gate));
    assert.match(gate.log, /G-LIVE\.gate\.log$/);
    const text = runDelegate(['status'], baseEnv).stdout;
    assert.match(text, /^G-LIVE \| \S+ \| gate \| 0m \| log idle 0m \(0 bytes\)$/m);

    const stuck = runDelegate(['watch', '--id', 'G-LIVE', '--gate-max', '0', '--every', '1', '--max', '30'], baseEnv);
    assert.equal(stuck.status, 0, stuck.stderr);
    assert.match(stuck.stdout, /^watch: gate G-LIVE log idle 0m \(0 bytes\), gate pid \d+$/m);

    // The watcher notes where the log ends when it starts; release the gate only after that.
    const waiting = runDelegateAsync(['watch', '--id', 'G-LIVE', '--every', '0.2', '--max', '60'],
      { ...baseEnv, DELEGATE_WATCH_READY_FILE: join(root, 'watch-ready') });
    children.push(waiting.child);
    await waitFor(() => existsSync(join(root, 'watch-ready')), 30000, 'the watcher to start');
    writeFileSync(release, '');
    const ended = await waiting.done;
    assert.match(ended.stdout, /^watch: end G-LIVE reviewed$/m);
    assert.equal((await run.done).status, 0);
    assert.deepEqual(JSON.parse(runDelegate(['status', '--json'], baseEnv).stdout).gates, []);
  });

  it('watch reports a pipeline that is not running, and a timeout with nothing to report', () => {
    const gone = runDelegate(['watch', '--id', 'NOPE', '--every', '0.1', '--max', '30'],
      { ...baseEnv, DELEGATE_WATCH_GRACE_S: '0' });
    assert.equal(gone.status, 0, gone.stderr);
    assert.match(gone.stdout, /^watch: gone NOPE no running pipeline of this id$/m);
    const quiet = runDelegate(['watch', '--id', 'NOPE', '--every', '0.1', '--max', '1'], baseEnv);
    assert.match(quiet.stdout, /^watch: timeout 0m with no event$/m);
    const none = runDelegate(['watch'], baseEnv);
    assert.equal(none.status, 2);
    assert.match(none.stderr, /watch needs --id <ids> or --pr <number>/);
  });

  it('watch names a runner that died while its gate ran', () => {
    const markers = join(atomicHome, 'delegate', 'gates');
    mkdirSync(markers, { recursive: true });
    writeFileSync(join(markers, 'proj__G-DEAD.json'), JSON.stringify({
      id: 'G-DEAD', project: 'proj', runner_pid: 999999, runner_start: 'gone-for-good',
      started: new Date().toISOString(), gate_pid: 999998, log: join(root, 'none.log'),
    }));
    const res = runDelegate(['watch', '--id', 'G-DEAD', '--every', '0.1', '--max', '10'], baseEnv);
    assert.match(res.stdout, /^watch: runner G-DEAD runner_gone$/m);
    const status = runDelegate(['status'], baseEnv).stdout;
    assert.match(status, /^G-DEAD \| proj \| gate \| .*runner gone$/m);
    assert.match(status, /the runner of the gate of G-DEAD died/);
    // A dead runner's marker is reported once, then removed.
    assert.deepEqual(JSON.parse(runDelegate(['status', '--json'], baseEnv).stdout).gates, []);
  });
});

import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  REPO_ROOT, PYTHON3, initGitRepo, makeFakeBin, readLogRecords, runDelegate, runDelegateAsync,
} from './helpers/delegate-runner-kit.js';

// A5: the queue of each executor in `status`, the limits of days apart from the
// hourly ones in `status` and `route`, and at most DELEGATE_MAX_PIPELINES
// pipelines per orchestrator.
const ASSETS = join(REPO_ROOT, 'skills/shared/delegate-assets');
const CLEAN = 'RAN | node --test x.test.js | exit 0\nnothing wrong.\nFINDINGS 0\n';

function identityOf(pid) {
  return execFileSync(PYTHON3, ['-c', 'import sys; sys.path.insert(0, sys.argv[1]); '
    + 'from delegate_lib.slots import process_identity; print(process_identity(int(sys.argv[2])))',
  ASSETS, String(pid)], { encoding: 'utf8' }).trim();
}

describe('delegate.py queues, long limits and the pipeline cap', () => {
  let root;
  let atomicHome;
  let delegateDir;
  let repoDir;
  let outDir;
  let cardPath;
  let reviewCardPath;
  let baseEnv;
  let bg = null;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-queues-')));
    atomicHome = join(root, 'atomic-home');
    delegateDir = join(atomicHome, 'delegate');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    for (const dir of [delegateDir, join(root, 'empty-home'), repoDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    const { binDir } = makeFakeBin(root);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task Q-1\nImplement feature X.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath, '# Review Q-1\nReview the diff below.\n');
    baseEnv = {
      PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'empty-home'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_CODEX_MODEL: undefined,
      DELEGATE_MAX_PIPELINES: undefined,
      DELEGATE_ORCHESTRATOR: undefined,
      FAKE_STDOUT: CLEAN,
      FAKE_LAST_MESSAGE: CLEAN,
    };
  });

  afterEach(() => {
    if (bg) {
      try { process.kill(-bg.pid, 'SIGKILL'); } catch { /* gone */ }
      bg = null;
    }
    rmSync(root, { recursive: true, force: true });
  });

  // One live process holds the one Codex slot.
  function busyCodexSlot(started) {
    mkdirSync(join(delegateDir, 'running'), { recursive: true });
    bg = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    writeFileSync(join(delegateDir, 'running', `codex-HOLD-${bg.pid}.json`), JSON.stringify({
      id: 'HOLD', project: 'repo', profile: 'codex', role: 'implement',
      pid: bg.pid, pgid: bg.pid, process_start: identityOf(bg.pid), started,
    }));
  }
  function logRuns(records) {
    writeFileSync(join(delegateDir, 'runs.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }

  it('status shows the queue of an executor and when its next slot is likely free', () => {
    busyCodexSlot('2026-12-13T10:00:00+00:00');
    logRuns([600, 900, 1200].map((s, i) => ({ kind: 'run', id: `R${i}`, executor: 'codex', model: 'm',
      failure: 'none', duration_s: s, started: '2026-12-12T10:00:00+00:00' })));
    mkdirSync(join(delegateDir, 'waiting'), { recursive: true });
    writeFileSync(join(delegateDir, 'waiting', 'repo__W1.1.json'), JSON.stringify({
      id: 'W1.1', project: 'repo', task: 'W1', executor: 'codex', profile: 'codex', role: 'implement',
      started: '2026-12-13T10:01:00+00:00',
    }));
    const env = { ...baseEnv, DELEGATE_NOW: '2026-12-13T10:05:00Z' };
    const res = runDelegate(['status'], env);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^queue: codex 1 waiting \(oldest 4m\), 1\/1 slots busy; next slot likely in about 10m \(median run 15m\)\. /m);
    const json = JSON.parse(runDelegate(['status', '--json'], env).stdout);
    assert.deepEqual(json.queues.codex, { waiting: 1, oldest_wait_s: 240, active: 1, slots: 1,
      next_free_s: 600, median_s: 900 });
  });

  it('a run waiting for a slot leaves its marker only while it waits', async () => {
    busyCodexSlot(new Date().toISOString());
    const child = runDelegateAsync(['run', '--id', 'WAIT1', '--task', 'wait', '--role', 'implement',
      '--profile', 'codex', '--cwd', repoDir, '--card', cardPath, '--out', outDir, '--confirmed',
      '--wait', '4'], baseEnv);
    const waitingDir = join(delegateDir, 'waiting');
    const deadline = Date.now() + 8000;
    let seen = [];
    while (Date.now() < deadline && !seen.length) {
      seen = existsSync(waitingDir) ? readdirSync(waitingDir) : [];
      if (!seen.length) await pause(100);
    }
    assert.equal(seen.length, 1, 'no waiting marker');
    const marker = JSON.parse(readFileSync(join(waitingDir, seen[0]), 'utf8'));
    assert.equal(marker.executor, 'codex');
    assert.equal(marker.task, 'WAIT1');
    const res = await child.done;
    assert.notEqual(res.status, 0);
    assert.deepEqual(readdirSync(waitingDir), []);
  });

  it('a limit of days stands apart in status and route', () => {
    const err = join(root, 'limit.err');
    writeFileSync(err, 'error: Individual quota reached. Resets in 80h0m0s.\n');
    logRuns([{ kind: 'run', id: 'L1', role: 'review', executor: 'agy', model: 'gemini-4-hydrogen-high',
      failure: 'provider_limit', started: '2026-12-13T10:00:00+00:00', completed: '2026-12-13T10:00:00+00:00',
      duration_s: 1, stderr: err }]);
    const env = { ...baseEnv, DELEGATE_NOW: '2026-12-13T12:00:00Z', FAKE_AGY_QUOTA: undefined };
    const status = runDelegate(['status'], env);
    assert.match(status.stdout, /^LONG LIMIT: agy\/gemini until 2026-12-16T18:00:00\+00:00 \(in 3d 6h, provider\): a weekly limit; tell the operator now$/m);
    const route = runDelegate(['route', '--role', 'implement'], env);
    assert.equal(route.status, 0, route.stderr);
    const lines = route.stdout.split('\n');
    assert.match(lines[2], /^LONG LIMIT: agy, agy-review.* until 2026-12-16T18:00:00\+00:00 \(in 3d 6h, provider\)/);
    const json = JSON.parse(runDelegate(['route', '--role', 'implement', '--json'], env).stdout);
    assert.equal(json.long_limits[0].hours, 78);
    assert.ok(json.long_limits[0].profiles.includes('agy'));
  });

  it('an hourly limit is not a long one', () => {
    const err = join(root, 'limit.err');
    writeFileSync(err, 'error: Individual quota reached. Resets in 3h0m0s.\n');
    logRuns([{ kind: 'run', id: 'L2', role: 'review', executor: 'agy', model: 'gemini-4-hydrogen-high',
      failure: 'provider_limit', started: '2026-12-13T10:00:00+00:00', completed: '2026-12-13T10:00:00+00:00',
      duration_s: 1, stderr: err }]);
    const env = { ...baseEnv, DELEGATE_NOW: '2026-12-13T11:00:00Z' };
    assert.doesNotMatch(runDelegate(['status'], env).stdout, /LONG LIMIT/);
    assert.doesNotMatch(runDelegate(['route', '--role', 'implement'], env).stdout, /LONG LIMIT/);
  });

  function pipelineMarkers(ids) {
    mkdirSync(join(delegateDir, 'pipelines'), { recursive: true });
    for (const id of ids) {
      writeFileSync(join(delegateDir, 'pipelines', `repo__${id}.json`), JSON.stringify({
        id, project: 'repo', cwd: join(root, id), started: '2026-12-13T10:00:00+00:00',
      }));
    }
  }
  // The executor commits `file`; the reviewer only answers.
  function pipeline(env = {}, file = 'feature.txt') {
    const seqDir = join(root, `seq-${file}`);
    mkdirSync(seqDir, { recursive: true });
    writeFileSync(join(seqDir, 'step_0.json'), JSON.stringify({ FAKE_COMMIT_FILE: file }));
    return runDelegate(['pipeline', '--id', 'P3', '--task', 'third queue', '--role', 'implement',
      '--cwd', repoDir, '--card', cardPath, '--route', 'flash', '--gate', 'true',
      '--review-card', reviewCardPath, '--review-route', 'codex-review', '--out', outDir, '--confirmed'],
    { ...baseEnv, FAKE_SEQ_DIR: seqDir, ...env });
  }

  it('refuses a third pipeline of the same orchestrator before anything runs', () => {
    pipelineMarkers(['P1', 'P2']);
    const res = pipeline();
    assert.equal(res.status, 1);
    assert.match(res.stderr, /2 pipelines of this orchestrator \(project:repo\) are running: P1 \(.*\), P2 \(.*\)\. The limit is 2 \(DELEGATE_MAX_PIPELINES\)/);
    assert.equal(existsSync(join(delegateDir, 'runs.jsonl')), false);
  });

  it('pipelines that start together cannot pass the cap together (L4-REV F02)', async () => {
    const script = `
import sys, time
sys.path.insert(0, sys.argv[1])
from delegate_lib.queues import pipeline_marker
start = float(sys.argv[3])
while time.time() < start:
    time.sleep(0.005)
with pipeline_marker("repo", sys.argv[2], "/tmp/x"):
    print("in", flush=True)
    time.sleep(1.5)
`;
    const start = String(Date.now() / 1000 + 1.0);
    const children = ['A', 'B', 'C', 'D'].map((id) => new Promise((resolve) => {
      const child = spawn(PYTHON3, ['-B', '-c', script, ASSETS, id, start], {
        env: { ...process.env, ATOMIC_SKILLS_HOME: atomicHome, DELEGATE_MAX_PIPELINES: '2' },
      });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('close', (code) => resolve({ code, out }));
    }));
    const results = await Promise.all(children);
    assert.equal(results.filter((r) => r.out.includes('in')).length, 2, JSON.stringify(results));
    assert.equal(results.filter((r) => r.code !== 0).length, 2);
  });

  it('runs it under a higher cap or for another orchestrator', () => {
    pipelineMarkers(['P1', 'P2']);
    const higher = pipeline({ DELEGATE_MAX_PIPELINES: '3' });
    assert.equal(higher.status, 0, higher.stdout + higher.stderr);
    const other = pipeline({ DELEGATE_ORCHESTRATOR: 'sda' }, 'other.txt');
    assert.equal(other.status, 0, other.stderr);
    const rec = readLogRecords(atomicHome).filter((r) => r.kind === 'pipeline').at(-1);
    assert.equal(rec.outcome, 'reviewed');
  });
});

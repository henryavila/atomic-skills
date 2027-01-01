import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  REPO_ROOT, PYTHON3, initGitRepo, makeFakeBin, runDelegate, readLogRecords,
} from './helpers/delegate-runner-kit.js';

// The host gate as the runner owns it (A3.2, A3.3): it waits for a quiet
// machine, hashes the files its command names, and runs a failed gate once more
// on the same HEAD; a second run that passes makes the gate `flaky`.
const CLEAN = 'RAN | node --test x.test.js | exit 0\nnothing wrong.\nFINDINGS 0\n';
const ASSETS = join(REPO_ROOT, 'skills/shared/delegate-assets');

describe('delegate.py host gate: quiet wait, repeat and script hash', () => {
  let root;
  let atomicHome;
  let repoDir;
  let outDir;
  let cardPath;
  let reviewCardPath;
  let seqDir;
  let gateRuns;
  let baseEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'as-delegate-gate-')));
    atomicHome = join(root, 'atomic-home');
    repoDir = join(root, 'repo');
    outDir = join(root, 'out');
    seqDir = join(root, 'seq');
    for (const dir of [atomicHome, join(root, 'empty-home'), repoDir, seqDir]) mkdirSync(dir, { recursive: true });
    initGitRepo(repoDir);
    const { binDir } = makeFakeBin(root);
    cardPath = join(root, 'card.md');
    writeFileSync(cardPath, '# Task G-1\nImplement feature X.\n');
    reviewCardPath = join(root, 'review-card.md');
    writeFileSync(reviewCardPath, '# Review G-1\nReview the diff below.\n');
    gateRuns = join(root, 'gate-runs.txt');
    baseEnv = {
      PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
      HOME: join(root, 'empty-home'),
      ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_PEAK_WINDOWS: '',
      DELEGATE_CODEX_MODEL: undefined,
      FAKE_STDOUT: CLEAN,
      FAKE_LAST_MESSAGE: CLEAN,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(gate, extra = [], env = {}) {
    rmSync(seqDir, { recursive: true, force: true });
    mkdirSync(seqDir, { recursive: true });
    writeFileSync(join(seqDir, 'step_0.json'), JSON.stringify({ FAKE_COMMIT_FILE: 'feature.txt' }));
    return runDelegate(['pipeline', '--id', 'G1', '--task', 'gate case', '--role', 'implement',
      '--cwd', repoDir, '--card', cardPath, '--route', 'flash', '--gate', gate,
      '--review-card', reviewCardPath, '--review-route', 'codex-review',
      '--out', outDir, '--confirmed', ...extra], { ...baseEnv, FAKE_SEQ_DIR: seqDir, ...env });
  }
  function summary() { return readFileSync(join(outDir, 'G1.summary.md'), 'utf8'); }
  function records() { return readLogRecords(atomicHome); }
  function pipeRec() { return records().filter((r) => r.kind === 'pipeline').at(-1); }
  function verdict() { return records().filter((r) => r.kind === 'verdict').at(-1); }
  function gateCount() { return existsSync(gateRuns) ? readFileSync(gateRuns, 'utf8').trim().split('\n').length : 0; }
  // Fails on its first run, passes from the second on.
  function flakyGate() { return `n=$(cat ${gateRuns} 2>/dev/null | wc -l); echo ran >> ${gateRuns}; test "$n" -ge 1`; }

  it('a gate that fails and passes on the same HEAD is flaky, and the review still runs', () => {
    const res = run(flakyGate());
    assert.equal(res.status, 0, res.stderr);
    assert.equal(gateCount(), 2);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'reviewed');
    assert.equal(rec.gate_exit, 0);
    assert.equal(rec.gate_flaky, true);
    assert.equal(rec.gate_first_run.exit, 1);
    assert.ok(existsSync(rec.gate_first_run.log), rec.gate_first_run.log);
    assert.match(rec.gate_first_run.log, /G1\.gate\.first\.log$/);
    assert.equal(verdict().gate_flaky, true);
    assert.equal(verdict().gate_host, 'pass');
    assert.match(summary(), /^- gate flaky: failed with exit 1 \(log: .*\) and passed on run 2 on the same HEAD/m);
  });

  it('a gate that fails twice ends gate_failed and is not flaky', () => {
    const res = run(`echo ran >> ${gateRuns}; exit 3`);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(gateCount(), 2);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'gate_failed');
    assert.equal(rec.gate_exit, 3);
    assert.equal(rec.gate_flaky, false);
    assert.equal(rec.gate_first_run.exit, 3);
    assert.equal(verdict().gate_flaky, undefined);
    assert.match(summary(), /^- gate failed 2 times on the same HEAD \(first exit 3, /m);
  });

  // remote-runner prepare (and `ultron run`) end with 78 and one `ENVIRONMENT: <step>: <reason>`
  // line when the checkout could not be made ready: the command never ran, so the work was not judged.
  it('a gate that ends 78 with an ENVIRONMENT line is an environment failure, said in the record and the summary', () => {
    const line = 'ENVIRONMENT: api-deps: composer install failed (exit 1)';
    const res = run(`echo ran >> ${gateRuns}; echo noise; echo '${line}' >&2; exit 78`);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(gateCount(), 2, 'an environment failure still runs again once');
    const rec = pipeRec();
    assert.equal(rec.outcome, 'gate_failed');
    assert.equal(rec.gate_exit, 78);
    assert.equal(rec.gate_environment, line);
    assert.match(rec.error, /environment/);
    assert.match(summary(), /^- gate stopped on the environment \(exit 78\), not on the work: ENVIRONMENT: api-deps: composer install failed \(exit 1\)/m);
  });

  it('exit 78 without the ENVIRONMENT line is an ordinary failure', () => {
    run(`echo ran >> ${gateRuns}; echo 'the ENVIRONMENT: word inside a line'; exit 78`);
    assert.equal(pipeRec().gate_exit, 78);
    assert.equal(pipeRec().gate_environment, undefined);
    assert.doesNotMatch(summary(), /stopped on the environment/);
  });

  it('an ENVIRONMENT line followed by other output is an ordinary failure: the gate went on', () => {
    run(`echo 'ENVIRONMENT: api-deps: composer install failed (exit 1)'; echo 'then the tests ran and failed'; exit 78`);
    assert.equal(pipeRec().gate_exit, 78);
    assert.equal(pipeRec().gate_environment, undefined);
    assert.doesNotMatch(summary(), /stopped on the environment/);
  });

  it('the last line decides: of two ENVIRONMENT lines the last is kept, blank lines after it do not count', () => {
    run(`echo 'ENVIRONMENT: first: one'; echo between; echo 'ENVIRONMENT: second: two'; echo; echo '   '; exit 78`);
    assert.equal(pipeRec().gate_environment, 'ENVIRONMENT: second: two');
  });

  it('a long ENVIRONMENT line is kept to 400 characters, and bytes that are not UTF-8 do not break it', () => {
    run(`printf 'ENVIRONMENT: step: \\377\\376 %s\\n' "$(head -c 1000 /dev/zero | tr '\\0' x)"; exit 78`);
    const kept = pipeRec().gate_environment;
    assert.equal(kept.length, 400);
    assert.match(kept, /^ENVIRONMENT: step: \S* x+$/);
  });

  it('only the end of a large log is read: the line after 70 KB of output is found', () => {
    run(`head -c 70000 /dev/zero | tr '\\0' y; echo; echo 'ENVIRONMENT: late: after a long log'; exit 78`);
    assert.equal(pipeRec().gate_environment, 'ENVIRONMENT: late: after a long log');
  });

  it('the ENVIRONMENT line with another exit code is an ordinary failure', () => {
    run(`echo 'ENVIRONMENT: api-deps: quoted by a test'; exit 1`);
    assert.equal(pipeRec().gate_exit, 1);
    assert.equal(pipeRec().gate_environment, undefined);
    assert.doesNotMatch(summary(), /stopped on the environment/);
  });

  it('an environment failure that passes on the repeat is flaky and carries no environment field', () => {
    const once = `n=$(cat ${gateRuns} 2>/dev/null | wc -l); echo ran >> ${gateRuns}; `
      + `if [ "$n" -ge 1 ]; then exit 0; fi; echo 'ENVIRONMENT: web-deps: npm ci failed (exit 1)'; exit 78`;
    const res = run(once);
    assert.equal(res.status, 0, res.stderr);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'reviewed');
    assert.equal(rec.gate_flaky, true);
    assert.equal(rec.gate_first_run.exit, 78);
    assert.equal(rec.gate_environment, undefined);
  });

  it('--gate-retries 2 runs a failed gate up to three times (L4-REV F04)', () => {
    const third = `n=$(cat ${gateRuns} 2>/dev/null | wc -l); echo ran >> ${gateRuns}; test "$n" -ge 2`;
    const res = run(third, ['--gate-retries', '2']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(gateCount(), 3);
    const rec = pipeRec();
    assert.equal(rec.gate_flaky, true);
    assert.equal(rec.gate_runs, 3);
    assert.equal(rec.gate_first_run.exit, 1);
    assert.match(summary(), /passed on run 3 on the same HEAD/);
  });

  it('a pause that comes during the last wait stops the gate before it runs (L4-REV F08)', () => {
    const marker = join(root, 'gate-ran');
    const out = execFileSync(PYTHON3, ['-c', `
import sys, pathlib
sys.path.insert(0, sys.argv[1])
from delegate_lib import gate_host, slots
from delegate_lib.config import HOME
calls = []
def busy(marker):
    calls.append(1)
    return "busy" if len(calls) == 1 else None
def sleep(_):
    (HOME / "delegate").mkdir(parents=True, exist_ok=True)
    (HOME / "delegate" / "PAUSED").touch()
gate_host.machine_busy = busy
gate_host.time.sleep = sleep
spec = gate_host.GateSpec("touch " + sys.argv[2], sys.argv[3], 60, pathlib.Path(sys.argv[3]) / "g.log")
try:
    gate_host.run_host_gate(spec, {})
    print("ran")
except slots.PausedError:
    print("paused")
`, ASSETS, marker, root], { encoding: 'utf8', env: { ...process.env, ATOMIC_SKILLS_HOME: atomicHome,
      DELEGATE_GATE_QUIET_WAIT_S: '30' } });
    assert.equal(out.trim(), 'paused');
    assert.equal(existsSync(marker), false);
  });

  it('--gate-retries 0 runs a failed gate once', () => {
    const res = run(`echo ran >> ${gateRuns}; exit 1`, ['--gate-retries', '0']);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(gateCount(), 1);
    const rec = pipeRec();
    assert.equal(rec.outcome, 'gate_failed');
    assert.equal(rec.gate_flaky, undefined);
    assert.equal(rec.gate_first_run, undefined);
  });

  it('a gate that timed out is not run again', () => {
    const res = run(`echo ran >> ${gateRuns}; sleep 5`, ['--gate-timeout', '1']);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(gateCount(), 1);
    const rec = pipeRec();
    assert.equal(rec.gate_timed_out, true);
    assert.equal(rec.gate_flaky, undefined);
  });

  it('records the hash of the script the gate names and warns when it changed during the run', () => {
    const script = join(root, 'gate.sh');
    writeFileSync(script, `echo ran >> ${gateRuns}\necho '# edited while running' >> "$0"\n`);
    const res = run(`bash ${script}`);
    assert.equal(res.status, 0, res.stderr);
    const rec = pipeRec();
    assert.match(rec.gate_script.command, /^[0-9a-f]{16}$/);
    assert.deepEqual(Object.keys(rec.gate_script.files), [script]);
    assert.match(rec.gate_script.files[script], /^[0-9a-f]{16}$/);
    assert.deepEqual(rec.gate_script_changed, [script]);
    assert.match(summary(), /^- warning: a file the gate command names changed while it ran: .*gate\.sh;/m);
  });

  it('a gate whose script did not change has no warning', () => {
    const script = join(root, 'gate.sh');
    writeFileSync(script, `echo ran >> ${gateRuns}\n`);
    const res = run(`bash ${script} fast`);
    assert.equal(res.status, 0, res.stderr);
    const rec = pipeRec();
    assert.deepEqual(Object.keys(rec.gate_script.files), [script]);
    assert.equal(rec.gate_script_changed, undefined);
    assert.doesNotMatch(summary(), /changed while it ran/);
  });

  it('waits for a quiet machine up to the cap, then runs the gate and says it was busy', () => {
    const res = run(`echo ran >> ${gateRuns}`, [],
      { DELEGATE_GATE_QUIET_LOAD: '-1', DELEGATE_GATE_QUIET_WAIT_S: '1' });
    assert.equal(res.status, 0, res.stderr);
    const rec = pipeRec();
    assert.ok(rec.gate_load_wait_s >= 1, String(rec.gate_load_wait_s));
    assert.match(rec.gate_busy_at_start, /^load [\d.]+ over -[\d.]+$/);
    assert.match(summary(), /^- gate waited \d+s for a quiet machine$/m);
    assert.match(summary(), /^- warning: gate started on a busy machine after the wait: load /m);
  });

  it('another running gate makes the machine busy; its own marker does not', () => {
    const out = execFileSync(PYTHON3, ['-c', `
import sys
sys.path.insert(0, sys.argv[1])
from delegate_lib import gate_host
gate_host.active_gates = lambda: [{"project": "p", "id": "other"}]
gate_host.os.getloadavg = lambda: (0.0, 0.0, 0.0)
print(gate_host.machine_busy(("p", "mine")))
print(gate_host.machine_busy(("p", "other")))
`, ASSETS], { encoding: 'utf8' });
    assert.deepEqual(out.trim().split('\n'), ['another gate is running (p/other)', 'None']);
  });

  it('gate_files names only existing files, never options or plain words', () => {
    const out = execFileSync(PYTHON3, ['-c', `
import sys, json
sys.path.insert(0, sys.argv[1])
from delegate_lib.gate_host import gate_files
print(json.dumps(gate_files("npm test && bash scripts/qa.sh fast --x ./missing.sh", sys.argv[2])))
`, ASSETS, REPO_ROOT], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out), ['scripts/qa.sh']);
  });
});

"""The host gate as the runner runs it (A3.2, A3.3).

Before it runs, and before it runs again, the gate waits for the machine to be
quiet: no other host gate running and a load under the cap. The runner hashes
every file the gate command names before and after, and says when one changed
while the gate ran. A gate that fails (not one that timed out) runs once more on
the same HEAD; when that second run passes, the gate is `flaky`: the work passed
and the first failure came from the machine, not from the commits.
"""
from contextlib import nullcontext
from pathlib import Path
import dataclasses
import hashlib
import os
import shlex
import subprocess
import time

from delegate_lib.availability import cpu_count
from delegate_lib.core import git
from delegate_lib.markers import GATES, active_gates, tracked
from delegate_lib.process import stop_process, wait_for_exit
from delegate_lib.slots import check_paused

# The 1-minute load per core above which a gate waits, the longest it waits for
# the load to drop, and how often it looks again.
QUIET_LOAD_PER_CORE = 1.0
QUIET_WAIT_S = 600
QUIET_POLL_S = 15
# How many times a failed gate runs again on the same HEAD.
DEFAULT_GATE_RETRIES = 1


@dataclasses.dataclass
class GateSpec:
    """One host gate: the command, where it runs, its cap and its log; with
    `marker` (project, id) the gate shows in `status` and `watch` while it runs."""
    command: str
    cwd: str
    timeout: float
    log: object
    marker: object = None


def run_gate(spec, result):
    """Run the host gate in cwd with bash and no startup files, its output in
    `log`. `result` (ran, exit, timed_out, duration_s, log) is filled in as it
    goes, so a stop signal still leaves what happened. With `marker` (project,
    id) the gate is visible to `status` and `watch` while it runs. On timeout the
    gate's whole process group is killed, the children it started included."""
    command, cwd, timeout, log, marker = spec.command, spec.cwd, spec.timeout, spec.log, spec.marker
    t0 = time.monotonic()
    result.update(ran=False, exit=None, timed_out=False, duration_s=0, log=str(log))
    with open(log, "w") as gf:
        result["ran"] = True
        process = subprocess.Popen(["bash", "--noprofile", "--norc", "-p", "-c", command], cwd=cwd,
                                   stdout=gf, stderr=subprocess.STDOUT, start_new_session=True)
        project, task_id = marker or (None, None)
        try:
            with (tracked(GATES, project, task_id, gate_pid=process.pid, log=str(log), timeout_s=timeout)
                  if marker else nullcontext()):
                wait_for_exit(process, timeout)
        except subprocess.TimeoutExpired:
            result["timed_out"] = True
        finally:
            try:
                stop_process(process)
                result["exit"] = process.returncode
            finally:
                result["duration_s"] = round(time.monotonic() - t0)
    return result


def gate_failed(result):
    """True when a gate that ran did not pass."""
    return bool(result.get("ran")) and (result.get("exit") != 0 or bool(result.get("timed_out")))


ENVIRONMENT_EXIT = 78
ENVIRONMENT_MARK = "ENVIRONMENT: "


def gate_environment(result):
    """The `ENVIRONMENT: <step>: <reason>` line of a gate that ended with exit 78, or None. That is
    how remote-runner prepare (and a wrapper that runs it before the command) says the checkout
    could not be made ready: the command never ran, so the work was not judged. Both the exit code
    and the line are needed, and the line must be the last one of the output that is not blank: a
    gate that printed it and then went on is an ordinary failure."""
    if result.get("exit") != ENVIRONMENT_EXIT or result.get("timed_out"):
        return None
    try:
        with open(result["log"], "rb") as log:
            log.seek(0, 2)
            log.seek(max(0, log.tell() - 65536))
            text = log.read().decode("utf-8", "replace")
    except (OSError, KeyError):
        return None
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines or not lines[-1].startswith(ENVIRONMENT_MARK):
        return None
    return lines[-1][:400]


def _env_number(name, default):
    try:
        return float(os.environ.get(name, ""))
    except ValueError:
        return default


def machine_busy(marker):
    """Why the machine is too busy for a gate now, or None. `marker` is the
    gate's own (project, id): its own marker never counts against it."""
    own = tuple(marker) if marker else (None, None)
    others = [g for g in active_gates() if (g.get("project"), g.get("id")) != own]
    if others:
        return f"another gate is running ({others[0].get('project')}/{others[0].get('id')})"
    try:
        load = os.getloadavg()[0]
    except (AttributeError, OSError):
        return None
    cap = _env_number("DELEGATE_GATE_QUIET_LOAD", QUIET_LOAD_PER_CORE) * (cpu_count() or 1)
    if load > cap:
        return f"load {load:.1f} over {cap:.1f}"
    return None


def wait_for_quiet(marker):
    """Wait until the machine is quiet or the cap passes: (seconds waited, the
    reason it was still busy at the cap, or None)."""
    cap = max(0.0, _env_number("DELEGATE_GATE_QUIET_WAIT_S", QUIET_WAIT_S))
    t0 = time.monotonic()
    reason = machine_busy(marker)
    while reason and time.monotonic() - t0 < cap:
        check_paused()
        time.sleep(max(0.05, min(QUIET_POLL_S, cap - (time.monotonic() - t0))))
        reason = machine_busy(marker)
    return round(time.monotonic() - t0), reason


def gate_files(command, cwd):
    """The files the gate command names, as written: `bash scripts/qa.sh fast`
    names `scripts/qa.sh`. A script the named one calls is not followed."""
    try:
        tokens = shlex.split(command)
    except ValueError:
        tokens = command.split()
    names = []
    for token in tokens:
        if not token or token.startswith("-") or token in names:
            continue
        path = Path(token) if os.path.isabs(token) else Path(cwd) / token
        if path.is_file():
            names.append(token)
    return names


def _digest(data):
    return hashlib.sha256(data).hexdigest()[:16]


def gate_fingerprint(command, cwd):
    """The hash of the command and of every file it names: {"command", "files"}."""
    files = {}
    for name in gate_files(command, cwd):
        path = Path(name) if os.path.isabs(name) else Path(cwd) / name
        try:
            files[name] = _digest(path.read_bytes())
        except OSError:
            files[name] = None
    return {"command": _digest(command.encode()), "files": files}


def changed_files(before, after):
    """The files whose hash differs between two fingerprints, appeared or gone included."""
    names = set(before["files"]) | set(after["files"])
    return sorted(n for n in names if before["files"].get(n) != after["files"].get(n))


def _keep_first_run(spec, result):
    """Move the first run's log aside and note how that run ended."""
    first_log = Path(spec.log).with_name(Path(spec.log).stem + ".first.log")
    try:
        Path(spec.log).replace(first_log)
    except OSError:
        first_log = Path(spec.log)
    result["first_run"] = {"exit": result["exit"], "duration_s": result["duration_s"],
                           "log": str(first_log)}


def _repeat(spec, result, head):
    """Run a failed gate once more on the same HEAD and fold the run into
    `result`; return False when it could not run (HEAD moved)."""
    if "first_run" not in result:
        _keep_first_run(spec, result)
    waited, busy = wait_for_quiet(spec.marker)
    result["first_run"]["load_wait_before_repeat_s"] = (
        result["first_run"].get("load_wait_before_repeat_s", 0) + waited)
    if busy:
        result["first_run"]["busy_before_repeat"] = busy
    if git(spec.cwd, "rev-parse", "HEAD") != head:
        result["repeat_skipped"] = "HEAD moved after the first run"
        return False
    check_paused()
    again: dict = {}
    run_gate(spec, again)
    result.update(exit=again["exit"], timed_out=again["timed_out"], log=again["log"],
                  duration_s=result["duration_s"] + again["duration_s"],
                  repeated=True, repeats=result.get("repeats", 0) + 1, flaky=not gate_failed(again))
    return True


def run_host_gate(spec, result, retries=DEFAULT_GATE_RETRIES):
    """Run the host gate the way the runner owns it: wait for a quiet machine,
    hash what it calls, run it, and run a failed (not timed out) gate once more
    on the same HEAD. `result` gets run_gate's keys plus `load_wait_s`,
    `script` (the fingerprint), and when they apply `busy_at_start`,
    `script_changed`, `repeated`, `first_run`, `flaky` and `repeat_skipped`."""
    before = gate_fingerprint(spec.command, spec.cwd)
    waited, busy = wait_for_quiet(spec.marker)
    head = git(spec.cwd, "rev-parse", "HEAD")
    # A pause that came during the wait stops the gate before it runs (L4-REV F08).
    check_paused()
    run_gate(spec, result)
    result["load_wait_s"] = waited
    if busy:
        result["busy_at_start"] = busy
    left = retries
    while gate_failed(result) and not result["timed_out"] and left > 0 and _repeat(spec, result, head):
        left -= 1
    environment = gate_environment(result)
    if environment:
        result["environment"] = environment
    result["script"] = before
    changed = changed_files(before, gate_fingerprint(spec.command, spec.cwd))
    if changed:
        result["script_changed"] = changed
    return result


def gate_note_lines(result, prefix="gate"):
    """The summary lines that say how the gate ran beyond its exit."""
    lines: list = []
    if not result:
        return lines
    if result.get("load_wait_s"):
        lines.append(f"- {prefix} waited {result['load_wait_s']}s for a quiet machine")
    if result.get("busy_at_start"):
        lines.append(f"- warning: {prefix} started on a busy machine after the wait: {result['busy_at_start']}")
    first = result.get("first_run")
    runs = result.get("repeats", 0) + 1
    if result.get("flaky"):
        lines.append(f"- {prefix} flaky: failed with exit {first['exit']} (log: {first['log']}) and passed "
                     f"on run {runs} on the same HEAD; the work passed, the first failure came from the machine")
    elif result.get("repeated"):
        lines.append(f"- {prefix} failed {runs} times on the same HEAD (first exit {first['exit']}, "
                     f"log: {first['log']})")
    if result.get("environment"):
        lines.append(f"- {prefix} stopped on the environment (exit {ENVIRONMENT_EXIT}), not on the work: "
                     f"{result['environment']}; make the environment ready and run it again, "
                     "do not change the code for it")
    if result.get("repeat_skipped"):
        lines.append(f"- {prefix} not run again: {result['repeat_skipped']}")
    if result.get("script_changed"):
        lines.append(f"- warning: a file the {prefix} command names changed while it ran: "
                     + ", ".join(result["script_changed"]) + "; its result may not be the committed script's")
    return lines


def gate_record_fields(result, prefix="gate"):
    """The record fields of a gate beyond exit, timeout and duration."""
    if not result:
        return {}
    fields = {f"{prefix}_load_wait_s": result.get("load_wait_s", 0)}
    if result.get("script"):
        fields[f"{prefix}_script"] = result["script"]
    for key in ("script_changed", "busy_at_start", "repeat_skipped", "environment"):
        if result.get(key):
            fields[f"{prefix}_{key}"] = result[key]
    if result.get("repeated"):
        fields[f"{prefix}_flaky"] = bool(result.get("flaky"))
        fields[f"{prefix}_first_run"] = result["first_run"]
        fields[f"{prefix}_runs"] = result.get("repeats", 0) + 1
    return fields

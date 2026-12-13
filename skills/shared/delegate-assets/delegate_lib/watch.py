"""`delegate.py watch`: wait without a model for the first thing worth waking for.

The orchestrator launches it as a background command next to the pipelines it
depends on; it exits, and so wakes the orchestrator, at the first event below,
with one line `watch: <event> <id> <detail>`:

  end       a new `pipeline` record of the id in runs.jsonl (its outcome follows);
  gone      the pipeline of the id is no longer running and wrote no record;
  runner    the runner of the id died (`runner_gone`);
  stalled   the id's executor showed no progress for more than --idle-max;
  gate      the id's host gate log has not changed for more than --gate-max;
  pr        the pull request (--pr) was merged or closed, or its CI finished;
  timeout   --max passed with none of these.

It signals nothing and changes nothing.
"""
import json
import os
import subprocess
import time

from delegate_lib.config import LOG
from delegate_lib.core import usage_error
from delegate_lib.markers import active_gates, active_pipelines
from delegate_lib.process import duration_arg
from delegate_lib.status import active_runs

# A pipeline started just before `watch` may not have written its marker yet.
START_GRACE_S = float(os.environ.get("DELEGATE_WATCH_GRACE_S") or 120)
FAILED = ("FAILURE", "CANCELLED", "TIMED_OUT", "ERROR", "ACTION_REQUIRED", "STARTUP_FAILURE")


class LogTail:
    """The `pipeline` records appended to runs.jsonl since `watch` started."""

    def __init__(self):
        try:
            self.offset = LOG.stat().st_size
        except OSError:
            self.offset = 0

    def new_pipelines(self, ids):
        try:
            with open(LOG, "rb") as f:
                f.seek(self.offset)
                chunk = f.read()
        except OSError:
            return []
        # Keep a partly written last line for the next poll.
        end = chunk.rfind(b"\n") + 1
        self.offset += end
        found = []
        for line in chunk[:end].decode("utf-8", "replace").splitlines():
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if isinstance(rec, dict) and rec.get("kind") == "pipeline" and rec.get("id") in ids:
                found.append(rec)
        return found


def pr_event(number, cwd):
    """`merged`, `closed`, `ci-green` or `ci-failed <checks>` once the PR is settled, else None."""
    try:
        out = subprocess.run(["gh", "pr", "view", str(number), "--json", "state,statusCheckRollup"],
                             cwd=cwd, capture_output=True, text=True, timeout=60).stdout
        data = json.loads(out)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None
    if data.get("state") in ("MERGED", "CLOSED"):
        return data["state"].lower()
    checks = data.get("statusCheckRollup") or []
    if not checks:
        return None
    # A check run has status/conclusion; a commit status has only state.
    if any((c.get("status") or "COMPLETED") != "COMPLETED" or c.get("state") in ("PENDING", "EXPECTED")
           for c in checks):
        return None
    bad = [c.get("name") or c.get("context") or "?" for c in checks
           if (c.get("conclusion") or c.get("state")) in FAILED]
    return "ci-failed " + ",".join(bad) if bad else "ci-green"


def _by_id(items, ids):
    return {item.get("id"): item for item in items if item.get("id") in ids}


def check_once(ids, a, tail, seen, started):
    """The first event line for this poll, or None."""
    for rec in tail.new_pipelines(ids):
        return f"end {rec['id']} {rec.get('outcome', '')}".rstrip()
    runs = _by_id(active_runs(), ids)
    gates = _by_id(active_gates(clean=False), ids)
    pipes = _by_id(active_pipelines(clean=False), ids)
    for task_id in ids:
        run, gate, pipe = runs.get(task_id), gates.get(task_id), pipes.get(task_id)
        if any(item and item.get("runner_gone") for item in (run, gate, pipe)):
            return f"runner {task_id} runner_gone"
        if run and run.get("idle_s") is not None and run["idle_s"] > a.idle_max:
            return f"stalled {task_id} executor idle {run['idle_s'] // 60}m"
        if gate and (gate.get("log_idle_s") or 0) > a.gate_max:
            return (f"gate {task_id} log idle {gate['log_idle_s'] // 60}m "
                    f"({gate.get('log_bytes', 0)} bytes), gate pid {gate.get('gate_pid')}")
        if pipe or run:
            seen.add(task_id)
        elif task_id in seen:
            return f"gone {task_id} the pipeline ended without a record"
        elif time.monotonic() - started > START_GRACE_S:
            return f"gone {task_id} no running pipeline of this id"
    if a.pr:
        state = pr_event(a.pr, a.cwd)
        if state:
            return f"pr #{a.pr} {state}"
    return None


def cmd_watch(a):
    ids = [part.strip() for part in (a.id or "").split(",") if part.strip()]
    if not ids and not a.pr:
        usage_error("watch needs --id <ids> or --pr <number>")
    tail, started = LogTail(), time.monotonic()
    seen: set = set()
    ready = os.environ.get("DELEGATE_WATCH_READY_FILE")
    if ready:
        # A test seam: the file says the log offset is taken.
        open(ready, "w").close()
    while True:
        event = check_once(ids, a, tail, seen, started)
        if event:
            print(f"watch: {event}")
            return
        if time.monotonic() - started > a.max:
            print(f"watch: timeout {int(a.max) // 60}m with no event")
            return
        time.sleep(a.every)


def add_watch_parser(sub):
    p = sub.add_parser("watch", help="wait, without a model, for the first event of these pipelines")
    p.add_argument("--id", help="comma-separated task ids to watch")
    p.add_argument("--pr", type=int, help="also wake when this pull request is merged, closed or its CI ends")
    p.add_argument("--cwd", default=".", help="repository of --pr, default: the current directory")
    p.add_argument("--gate-max", type=duration_arg, default=45 * 60,
                   help="wake when a host gate's log has not changed for this long, default 45m")
    p.add_argument("--idle-max", type=duration_arg, default=25 * 60,
                   help="wake when an executor shows no progress for this long, default 25m")
    p.add_argument("--every", type=duration_arg, default=60, help="poll interval, default 60s")
    p.add_argument("--max", type=duration_arg, default=6 * 3600,
                   help="give up after this long with no event, default 6h")
    p.set_defaults(f=cmd_watch)

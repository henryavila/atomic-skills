"""What waits, and what holds the orchestrator back (A5).

- A run waiting for a free slot leaves a marker, so `status` shows the queue of
  each executor (Codex has one slot, OpenCode a few) and when the next slot is
  likely to free: the orchestrator can pick another route before it waits.
- A provider limit that comes back in more than a day (the weekly limit of
  Codex) is shown apart in `status` and `route`: the orchestrator tells the
  operator at once.
- One orchestrator runs at most `DELEGATE_MAX_PIPELINES` pipelines at once
  (default 2): the cost of parallel queues is in the orchestrator, who reads
  every result.
"""
from contextlib import ExitStack, contextmanager
import datetime as dt
import fcntl
import json
import os
import sys

from delegate_lib.config import HOME, LOG
from delegate_lib.core import now
from delegate_lib.markers import PIPELINES, active_pipelines, read_markers, tracked
from delegate_lib.slots import get_active_slots, get_max_slots

WAITING = HOME / "delegate" / "waiting"
# A limit that comes back later than this is a long one (weekly, not hourly).
LONG_LIMIT_S = 24 * 3600
DEFAULT_MAX_PIPELINES = 2
# How many recent completed runs of an executor give its typical duration.
DURATION_SAMPLE = 50


def waiting_marker(identity, setup):
    """The context that shows this run in its executor's queue while it waits."""
    return tracked(WAITING, setup.project, f"{setup.task_id}.{os.getpid()}",
                   task=setup.task_id, executor=identity.executor,
                   profile=identity.profile, role=setup.role)


def _median_duration(executor):
    """The median duration in seconds of the executor's recent completed runs, or None."""
    if not LOG.exists():
        return None
    durations = []
    try:
        lines = LOG.read_text(errors="replace").splitlines()
    except OSError:
        return None
    for line in reversed(lines):
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if (isinstance(rec, dict) and rec.get("kind") == "run" and rec.get("executor") == executor
                and rec.get("failure") == "none" and isinstance(rec.get("duration_s"), (int, float))):
            durations.append(rec["duration_s"])
            if len(durations) >= DURATION_SAMPLE:
                break
    if not durations:
        return None
    durations.sort()
    return int(durations[len(durations) // 2])


def _age_s(started, at):
    try:
        moment = dt.datetime.fromisoformat(str(started))
    except (TypeError, ValueError):
        return 0
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=dt.timezone.utc)
    return max(0, int((at - moment).total_seconds()))


def queues():
    """{executor: {"waiting", "oldest_wait_s", "active", "slots", "next_free_s", "median_s"}}
    for every executor with a run waiting; `next_free_s` is None when it cannot be told."""
    at = now()
    waiting: dict = {}
    for marker in read_markers(WAITING):
        if marker.get("runner_gone"):
            continue
        entry = waiting.setdefault(marker.get("executor") or "?", [])
        entry.append(marker.get("age_s") or 0)
    out = {}
    for executor, ages in sorted(waiting.items()):
        active = get_active_slots(executor)
        slots = get_max_slots(executor) if executor != "?" else None
        median = _median_duration(executor)
        next_free = None
        if median is not None and active:
            oldest = max(_age_s(data.get("started"), at) for _, data in active)
            next_free = max(0, median - oldest)
        out[executor] = {"waiting": len(ages), "oldest_wait_s": max(ages), "active": len(active),
                         "slots": slots, "next_free_s": next_free, "median_s": median}
    return out


def queue_lines(state=None):
    """The `status` lines of the queues: one per executor with a run waiting."""
    lines = []
    for executor, q in (queues() if state is None else state).items():
        guess = ("next slot likely in about "
                 f"{q['next_free_s'] // 60}m (median run {q['median_s'] // 60}m)"
                 if q["next_free_s"] is not None else "no estimate for the next slot")
        lines.append(f"queue: {executor} {q['waiting']} waiting (oldest {q['oldest_wait_s'] // 60}m), "
                     f"{q['active']}/{q['slots']} slots busy; {guess}. "
                     "Consider another route before adding to it.")
    return lines


def long_limits(avail, at=None):
    """The profiles whose provider limit comes back in more than a day, grouped
    by reset: [{"profiles", "until", "source", "hours"}]."""
    at = at or now()
    groups: dict = {}
    for name, state in avail.items():
        until = state.get("cooling_until")
        if not until:
            continue
        try:
            moment = dt.datetime.fromisoformat(until)
        except ValueError:
            continue
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=dt.timezone.utc)
        left = (moment - at).total_seconds()
        if left >= LONG_LIMIT_S:
            key = (until, state.get("reset_source"))
            groups.setdefault(key, {"profiles": [], "until": until, "source": key[1],
                                    "hours": int(left // 3600)})["profiles"].append(name)
    return [groups[key] for key in sorted(groups)]


def long_limit_lines(avail):
    """The lines that show a limit of days apart from the hourly ones."""
    return [f"LONG LIMIT: {', '.join(g['profiles'])} until {g['until']} (in {g['hours'] // 24}d "
            f"{g['hours'] % 24}h, {g['source']}): a weekly limit; tell the operator now"
            for g in long_limits(avail)]


def max_pipelines():
    try:
        value = int(os.environ.get("DELEGATE_MAX_PIPELINES", ""))
    except ValueError:
        return DEFAULT_MAX_PIPELINES
    return value if value > 0 else DEFAULT_MAX_PIPELINES


def orchestrator_key(project):
    """Who a pipeline belongs to: `DELEGATE_ORCHESTRATOR` when the orchestrator
    names itself, else the project (one orchestrator per project by default)."""
    return os.environ.get("DELEGATE_ORCHESTRATOR") or f"project:{project}"


def check_pipeline_limit(project, task_id):
    """Refuse a pipeline when its orchestrator already runs the most it may."""
    key = orchestrator_key(project)
    mine = [m for m in active_pipelines()
            if not m.get("runner_gone") and m.get("orchestrator", f"project:{m.get('project')}") == key
            and m.get("id") != task_id]
    cap = max_pipelines()
    if len(mine) >= cap:
        names = ", ".join(f"{m.get('id')} ({m.get('cwd')})" for m in mine)
        sys.exit(f"delegate: {len(mine)} pipelines of this orchestrator ({key}) are running: {names}. "
                 f"The limit is {cap} (DELEGATE_MAX_PIPELINES); start this one when one of them ends. "
                 "Never raise it without the operator's yes.")
    return key


def print_lines(lines):
    """Print each line; a helper so a caller stays one statement."""
    for line in lines:
        print(line)


def limits_by_key(limits):
    """The log's provider limits ({(executor, model): {"until", "source"}}) in the
    shape `long_limits` reads, named `executor/model`."""
    return {f"{key[0]}/{key[1]}": {"cooling_until": value["until"].isoformat(timespec="seconds"),
                                   "reset_source": value["source"]}
            for key, value in limits.items()}


@contextmanager
def pipeline_marker(project, task_id, cwd):
    """Check the orchestrator's pipeline cap and publish this pipeline's marker
    under one lock, so two pipelines that start together cannot both pass the
    check (L4-REV F02); the marker stays for the length of the block."""
    lock_path = PIPELINES.parent / "pipelines.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with ExitStack() as stack:
        with open(lock_path, "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            key = check_pipeline_limit(project, task_id)
            stack.enter_context(tracked(PIPELINES, project, task_id, cwd=cwd, orchestrator=key))
        yield key

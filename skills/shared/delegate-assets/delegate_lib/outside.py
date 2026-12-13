import datetime as dt
import json
import os

from delegate_lib.config import LOG
from delegate_lib.core import git, now
from delegate_lib.markers import active_pipelines
from delegate_lib.slots import _get_active_slots, get_active_slots


BRANCHES = "refs/heads/"


def _absolute(path):
    try:
        return os.path.realpath(os.path.abspath(str(path)))
    except (OSError, ValueError):
        return str(path)


def _short(ref):
    ref = (ref or "").strip()
    return ref[len(BRANCHES):] if ref.startswith(BRANCHES) else ref


def _busy_cwds(slots_locked=False):
    """Absolute cwd of every local slot active now; never fails.

    Outside the slot lock the public reader takes it, so the stale-slot
    cleaning it does (which may log a lost runner) runs under the same lock as
    every other cleaner: two runs ending together cannot both log that runner.
    `_acquire_and_wait` calls this while already holding SlotLock; flock is not
    re-entrant in one process, so a second acquisition would deadlock and that
    call keeps the private reader the lock already protects.
    """
    try:
        active = _get_active_slots() if slots_locked else get_active_slots()
        return [_absolute(data["cwd"]) for _, data in active if data.get("cwd")]
    except (OSError, ValueError, TypeError, AttributeError):
        return []


def _pipeline_cwds():
    """Absolute worktree of every pipeline running now; never fails."""
    try:
        # A marker whose runner died says nothing about who wrote there (L4-REV F03).
        return [_absolute(m["cwd"]) for m in active_pipelines()
                if m.get("cwd") and not m.get("runner_gone")]
    except (OSError, ValueError, TypeError, AttributeError):
        return []


# How much of the end of the log a run reads for the pipelines that ended
# while it ran: enough for a day of records, never the whole file.
LOG_TAIL_BYTES = 4 * 1024 * 1024


def _parse_time(text):
    try:
        moment = dt.datetime.fromisoformat(str(text))
    except (TypeError, ValueError):
        return None
    return moment if moment.tzinfo else moment.replace(tzinfo=dt.timezone.utc)


def _pipelines_ended_since(since):
    """Absolute worktree of every pipeline whose record was written after
    `since` (an ISO time): it ran, at least in part, while this run did."""
    start = _parse_time(since)
    if start is None:
        return []
    try:
        with open(LOG, "rb") as log:
            log.seek(0, os.SEEK_END)
            log.seek(max(0, log.tell() - LOG_TAIL_BYTES))
            lines = log.read().decode("utf-8", errors="replace").splitlines()
    except OSError:
        return []
    found = []
    for line in lines:
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict) or rec.get("kind") != "pipeline" or not rec.get("cwd"):
            continue
        ended = _parse_time(rec.get("at"))
        if ended is not None and ended >= start:
            found.append(_absolute(rec["cwd"]))
    return found


def _worktree_entries(cwd):
    """Path and short branch (None when detached) of every worktree, parsed once."""
    entries, current = [], None
    for line in git(cwd, "worktree", "list", "--porcelain").splitlines():
        if line.startswith("worktree "):
            current = {"path": _absolute(line[len("worktree "):]), "branch": None}
            entries.append(current)
        elif line.startswith("branch ") and current is not None:
            current["branch"] = _short(line[len("branch "):])
    return entries


def _worktrees(cwd):
    return [entry["path"] for entry in _worktree_entries(cwd)]


def _worktree_branches(cwd):
    """Map of absolute worktree path to short branch name, from git's listing."""
    return {entry["path"]: entry["branch"] for entry in _worktree_entries(cwd)
            if entry["branch"]}


def outside_snapshot(cwd, slots_locked=False):
    """Branches, worktrees and busy worktrees of the repository of `cwd`.

    `slots_locked` says the caller already holds the slot lock (see
    `_busy_cwds`). A git command that fails leaves its key empty; this never
    raises.
    """
    branches = {}
    for line in git(cwd, "for-each-ref", "--format=%(refname) %(objectname)",
                    "refs/heads").splitlines():
        parts = line.split()
        if len(parts) == 2:
            branches[parts[0]] = parts[1]
    return {
        "branch": git(cwd, "symbolic-ref", "-q", "HEAD"),
        "branches": branches,
        "worktrees": _worktrees(cwd),
        "busy": _busy_cwds(slots_locked),
        "pipelines": _pipeline_cwds(),
        "at": now().isoformat(timespec="seconds"),
    }


def outside_changes(before, after, cwd):
    """What changed outside `cwd` between two snapshots, sorted and short.

    The branch of `cwd` is not a change this run should account for, and
    neither is a worktree another delegate run or pipeline had busy (A3.5):
    one with a run in a slot, a pipeline running at the start or the end of
    this run, or a pipeline whose record was written while it ran. The
    branch checked out there and the worktree itself, when it is new, belong
    to that run.
    """
    before = before if isinstance(before, dict) else {}
    after = after if isinstance(after, dict) else {}
    skipped = {_short(before.get("branch"))} - {""}
    busy = {_absolute(path) for path in (before.get("busy") or []) + (after.get("busy") or [])
            + (before.get("pipelines") or []) + (after.get("pipelines") or [])}
    if before.get("at"):
        busy |= set(_pipelines_ended_since(before["at"]))
    if busy:
        mapped = _worktree_branches(cwd)
        skipped |= {mapped[path] for path in busy if path in mapped}

    old, new = before.get("branches") or {}, after.get("branches") or {}
    branches_new = sorted({_short(ref) for ref in new if ref not in old} - skipped)
    branches_moved = sorted({_short(ref) for ref in new
                             if ref in old and new[ref] != old[ref]} - skipped)
    old_trees = {_absolute(path) for path in before.get("worktrees") or []}
    cwd = _absolute(cwd)
    worktrees_new = sorted({_absolute(path) for path in after.get("worktrees") or []
                            if _absolute(path) not in old_trees and _absolute(path) != cwd
                            and _absolute(path) not in busy})
    return {
        "branches_new": branches_new,
        "branches_moved": branches_moved,
        "worktrees_new": worktrees_new,
    }

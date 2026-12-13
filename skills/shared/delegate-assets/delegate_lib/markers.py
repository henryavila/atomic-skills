"""Files that say a pipeline, or its host gate, is running now.

A gate holds no slot, so without these `status` cannot see it and nothing tells
a gate stuck on a blocked child from one that works. One file per running
pipeline and one per running gate, removed when it ends. A file whose runner
died is reported once as `runner_gone` and removed.
"""
from contextlib import contextmanager
import datetime as dt
import json
import os

from delegate_lib.config import HOME
from delegate_lib.core import now
from delegate_lib.remote_protocol import safe_remote_name
from delegate_lib.slots import process_identity

GATES = HOME / "delegate" / "gates"
PIPELINES = HOME / "delegate" / "pipelines"


def _path(folder, project, task_id):
    return folder / f"{safe_remote_name(project or '-')}__{safe_remote_name(task_id)}.json"


@contextmanager
def tracked(folder, project, task_id, **fields):
    """Keep a marker of this process for the length of the block."""
    path = _path(folder, project, task_id)
    pid = os.getpid()
    data = {"id": task_id, "project": project, "runner_pid": pid,
            "runner_start": process_identity(pid),
            "started": now().isoformat(timespec="seconds"), **fields}
    try:
        folder.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data, ensure_ascii=False) + "\n", encoding="utf-8")
    except OSError:
        path = None
    try:
        yield
    finally:
        if path is not None:
            try:
                # Another runner of the same id may have taken the file since.
                if json.loads(path.read_text(encoding="utf-8")).get("runner_pid") == pid:
                    path.unlink()
            except (OSError, ValueError):
                pass


def _seconds_since(text, at):
    try:
        return max(0, int((at - dt.datetime.fromisoformat(text)).total_seconds()))
    except (TypeError, ValueError):
        return None


def read_markers(folder, clean=True):
    """The markers of a folder, with age and whether their runner is gone."""
    at = now()
    found = []
    for path in sorted(folder.glob("*.json")) if folder.is_dir() else []:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        start = data.get("runner_start")
        data["runner_gone"] = bool(start) and process_identity(data.get("runner_pid")) != start
        data["age_s"] = _seconds_since(data.get("started"), at) or 0
        log = data.get("log")
        if log:
            try:
                mtime = dt.datetime.fromtimestamp(os.stat(log).st_mtime, dt.timezone.utc)
                data["log_idle_s"] = max(0, int((at - mtime).total_seconds()))
                data["log_bytes"] = os.stat(log).st_size
            except OSError:
                data["log_idle_s"], data["log_bytes"] = data["age_s"], 0
        if data["runner_gone"] and clean:
            path.unlink(missing_ok=True)
        found.append(data)
    return found


def active_gates(clean=True):
    """Every host gate running now, for `status` and `watch`."""
    return [{key: gate.get(key) for key in ("id", "project", "gate_pid", "started", "age_s", "log",
                                            "log_idle_s", "log_bytes", "timeout_s", "runner_gone")}
            for gate in read_markers(GATES, clean)]


def active_pipelines(clean=True):
    return read_markers(PIPELINES, clean)

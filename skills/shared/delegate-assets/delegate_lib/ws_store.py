"""Where a workstream lives: the local registry key and the folder in the home worktree.

Only the runner writes here. Every state change is one event file committed on
the home branch with a pathspec that names the workstream folder and nothing
else, so unrelated staged or modified files in the home worktree stay where
they are.
"""
import fcntl
import json
import os
import re
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict

from delegate_lib.config import HOME
from delegate_lib.core import common_dir_path, git, local_machine, now, repo_identity


def repo_slug(cwd):
    """Registry key of the repository `cwd` belongs to; None outside git."""
    identity = repo_identity(cwd)
    if not identity:
        return None
    return re.sub(r"[^A-Za-z0-9._-]", "_", identity)


def registry_root(slug):
    return HOME / "delegate" / "workstreams" / slug


def registry_dir(slug, ws_id):
    return registry_root(slug) / ws_id


def registry_file(slug, ws_id):
    return registry_dir(slug, ws_id) / "home.json"


def read_registry(slug, ws_id):
    """The registered home of one workstream, or None when it is not registered."""
    path = registry_file(slug, ws_id)
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except OSError:
        return None
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def write_registry(slug, ws_id, home, branch=None):
    target = registry_file(slug, ws_id)
    target.parent.mkdir(parents=True, exist_ok=True)
    value: Dict[str, Any] = {"home": str(home), "created": now().isoformat()}
    if branch is not None:
        value["branch"] = branch
    target.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return target


def read_registries(slug):
    """`(ws_id, registry_dict)` for every readable registry entry, sorted by id."""
    base = registry_root(slug)
    if not base.is_dir():
        return []
    found = []
    for entry in sorted(base.iterdir(), key=lambda item: item.name):
        if not entry.is_dir():
            continue
        registry = read_registry(slug, entry.name)
        if registry and isinstance(registry.get("home"), str) and registry.get("home"):
            found.append((entry.name, registry))
    return found


def resolved_path(raw):
    """Resolved path string for comparison, or None on an OS error."""
    if not raw:
        return None
    try:
        return str(Path(raw).resolve())
    except OSError:
        return None


def current_git_context(cwd=None):
    """`(resolved_toplevel, branch)` of `cwd`; either element is None when unavailable."""
    where = str(cwd or os.getcwd())
    top = git(where, "rev-parse", "--show-toplevel")
    top_resolved = resolved_path(top) if top and "\n" not in top else None
    branch = git(where, "rev-parse", "--abbrev-ref", "HEAD")
    if not branch or branch == "HEAD" or "\n" in branch:
        branch = None
    return top_resolved, branch


def matches_binding(registry, top_resolved, branch):
    """Whether `top_resolved` or `branch` matches a registered workstream's fixed binding."""
    reg_home = resolved_path(registry.get("home") if registry else None)
    if top_resolved and reg_home and reg_home == top_resolved:
        return True
    reg_branch = registry.get("branch") if registry else None
    return bool(branch and reg_branch and reg_branch == branch)


def local_folder(slug, ws_id):
    """The machine-local facts folder of one workstream."""
    return registry_dir(slug, ws_id)


def read_jsonl(path):
    """Read one JSON object per line; a missing file is empty and a bad line is skipped."""
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError:
        return []
    rows = []
    for line in text.splitlines():
        if not line.strip():
            continue
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            rows.append(value)
    return rows


def read_inbox(slug, ws_id):
    return read_jsonl(local_folder(slug, ws_id) / "inbox.jsonl")


def read_runs(slug, ws_id):
    return read_jsonl(local_folder(slug, ws_id) / "runs.jsonl")


def workstream_rel(ws_id):
    return Path(".atomic-skills") / "workstreams" / ws_id


def workstream_folder(home, ws_id):
    return Path(home) / workstream_rel(ws_id)


def event_folder(home, ws_id):
    return workstream_folder(home, ws_id) / "events"


def read_events(home, ws_id):
    """Every readable event, sorted by file name, plus the names that were skipped."""
    folder = event_folder(home, ws_id)
    if not folder.is_dir():
        return [], []
    events, skipped = [], []
    for path in sorted(folder.glob("*.json"), key=lambda item: item.name):
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except OSError:
            skipped.append(path.name)
            continue
        except ValueError:
            skipped.append(path.name)
            continue
        if not isinstance(value, dict) or not value.get("type"):
            skipped.append(path.name)
            continue
        events.append(value)
    return events, skipped


def git_run(home, args):
    try:
        return subprocess.run(["git", "-C", str(home), *args], capture_output=True, text=True)
    except OSError as exc:  # git missing: report it like a git failure, not a traceback
        return subprocess.CompletedProcess(args, 127, "", str(exc))


def last_line(result):
    text = (result.stderr or result.stdout).strip()
    return text.splitlines()[-1] if text else "git failed"


def _commit_folder(home, folder, message):
    rel = str(folder)
    staged = git_run(home, ["add", "--", rel])
    if staged.returncode != 0:
        print(last_line(staged), file=sys.stderr)
        sys.exit(1)
    committed = git_run(home, ["commit", "-q", "--no-verify", "-m", message, "--", rel])
    if committed.returncode != 0:
        print(last_line(committed), file=sys.stderr)
        sys.exit(1)


_HELD: Dict[str, int] = {}


def _lock_path(home, ws_id):
    common = common_dir_path(home)
    return os.path.join(common, "atomic-skills-ws-%s.lock" % ws_id) if common else ""


@contextmanager
def workstream_lock(home, ws_id):
    """Hold the event lock of one workstream; the same process may take it again.

    A command that decides from the events and then writes (add stamps the
    open batch, batch close checks and carries) reads and writes under it, so
    another session cannot add an event in between. The lock file lives in the
    common git directory, outside the committed folder.
    """
    path = _lock_path(home, ws_id)
    if not path or _HELD.get(path):
        _HELD[path] = _HELD.get(path, 0) + 1
        try:
            yield
        finally:
            _HELD[path] -= 1
        return
    with open(path, "a", encoding="utf-8") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        _HELD[path] = 1
        try:
            yield
        finally:
            _HELD[path] = 0
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def write_events(home, ws_id, events, render):
    """Write event files, call `render(home, ws_id)` and commit the workstream folder.

    The renderer is passed in: the store knows the folder and the commit, not
    the text of STATUS.md, and importing the renderer here would close a cycle
    through the state module. The write runs under `workstream_lock`.
    """
    with workstream_lock(home, ws_id):
        return _write_events(home, ws_id, events, render)


def _write_events(home, ws_id, events, render):
    when = now()
    folder = event_folder(home, ws_id)
    folder.mkdir(parents=True, exist_ok=True)
    paths = []
    for event_type, data in events:
        event_id = os.urandom(4).hex()
        name = "%s-%s.json" % (when.strftime("%Y%m%dT%H%M%S%fZ"), event_id)
        event = {
            "id": event_id,
            "at": when.isoformat(),
            "machine": local_machine(),
            "session": os.environ.get("ATOMIC_SKILLS_SESSION") or None,
            "type": event_type,
            "data": data,
        }
        path = folder / name
        path.write_text(json.dumps(event, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        paths.append(path)
    render(home, ws_id)
    label = "+".join(event_type for event_type, _ in events)
    _commit_folder(home, workstream_rel(ws_id), "chore(workstream): %s %s" % (ws_id, label))
    return paths


def write_event(home, ws_id, event_type, data, render):
    """Write one event file and commit exactly the workstream folder."""
    return write_events(home, ws_id, [(event_type, data)], render)[0]


def append_run(slug, ws_id, event, **fields):
    """Append one run event to the local `runs.jsonl`, under a file lock.

    Two pipelines of the same workstream can finish at the same time; the lock
    keeps their lines whole, and one line per event keeps the log append-only.
    """
    folder = local_folder(slug, ws_id)
    folder.mkdir(parents=True, exist_ok=True)
    record = {"event": event, "at": now().isoformat(timespec="microseconds"), **fields}
    line = json.dumps(record, ensure_ascii=False) + "\n"
    with open(folder / "runs.jsonl", "a", encoding="utf-8") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            handle.write(line)
            handle.flush()
            os.fsync(handle.fileno())
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def unpushed_count(home, ws_id):
    """Commits touching the folder that are not on the upstream; None without one."""
    upstream = git(str(home), "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
    if not upstream or "\n" in upstream:
        return None
    count = git(str(home), "rev-list", "--count", upstream + "..HEAD", "--",
                str(workstream_rel(ws_id)))
    return int(count) if count.isdigit() else 0

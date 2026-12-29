"""The open fix of a card the orchestrator wrote: what a review asked it to fix.

The review of an executor's work is followed by a fix run the pipeline launches
itself. The orchestrator is not launched, so the pipeline ends `fix_needed` and
leaves one file here; `pipeline --fix-done --id <ID>` reads it once.
"""
import contextlib
import fcntl
import json

from delegate_lib.config import HOME
from delegate_lib.core import now, usage_error
from delegate_lib.remote_protocol import safe_remote_name

FIXES = HOME / "delegate" / "fixes"


def _path(project, task_id):
    return FIXES / safe_remote_name(project) / f"{safe_remote_name(task_id)}.json"


def _write(path, facts):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(facts, ensure_ascii=False, indent=1), encoding="utf-8")


def open_fix(facts, review):
    """Write the fix a review with a major asks for; `review` holds what it found.

    `facts` is what a pending review carries; its `head` is the reviewed commit.
    """
    path = _path(facts["project"], facts["id"])
    _write(path, {**facts, **review, "closed": None,
                  "created": now().isoformat(timespec="seconds")})
    return path


def refuse_open_fix(project, task_id):
    """A card with a fix open is not reviewed from the start again."""
    path = _path(project, task_id)
    if path.is_file() and not json.loads(path.read_text(encoding="utf-8"))["closed"]:
        usage_error(f"{task_id} waits for its fix: fix the majors, commit and run "
                    f"`pipeline --fix-done --id {task_id} --project {project}` "
                    f"(or delete {path} to give the review up)")


def load_fix(task_id, project=None):
    """(file, facts) of the one open fix `--id` names; a used one is refused."""
    paths = [path for path in sorted(FIXES.glob("*/*.json"))
             if path.stem == safe_remote_name(task_id)
             and (project is None or path.parent.name == safe_remote_name(project))]
    if not paths:
        usage_error(f"no fix is open for {task_id}")
    found = [(path, json.loads(path.read_text(encoding="utf-8"))) for path in paths]
    waiting = [entry for entry in found if not entry[1]["closed"]]
    if not waiting:
        usage_error(_used(found[0][1]))
    if len(waiting) > 1:
        usage_error(f"{task_id} has a fix open in several projects; add --project "
                    + " or ".join(path.parent.name for path, _ in waiting))
    return waiting[0]


@contextlib.contextmanager
def claimed_fix(path):
    """The facts of an open fix, for one command at a time.

    The kernel drops the lock with the process, so a killed run leaves the fix
    open. The file is read again under the lock: another run may have closed it.
    """
    with open(path.with_suffix(".lock"), "a", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            usage_error(f"--fix-done of {path.stem} is already running")
        facts = json.loads(path.read_text(encoding="utf-8"))
        if facts["closed"]:
            usage_error(_used(facts))
        yield facts


def _used(facts):
    return f"the one fix of {facts['id']} already ran ({facts['closed']}); no other review follows it"


def close_fix(path, facts, outcome):
    """Mark the fix used, so a third call finds it closed."""
    _write(path, {**facts, "closed": outcome})

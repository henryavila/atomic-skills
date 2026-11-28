import json
import os
import shutil
import time
from pathlib import Path

from delegate_lib.core import tree_snapshot
from delegate_lib.slots import is_pid_alive, process_identity

REMOTE_STAGING_PREFIXES = {
    "remote-run": ".delegate-remote-stage-",
    "remote-clean": ".delegate-clean-",
    "remote-gc": ".delegate-gc-",
}
REMOTE_STAGING_OWNER = "delegate-owner.json"
REMOTE_STAGING_UNOWNED_S = 10 * 60


def is_remote_staging_entry(entry, cwd):
    """True when a `git status --porcelain=v1 -z` entry is a top-level staging dir.

    With `--untracked-files=all` git lists the files inside the directory, so the
    test is on the first path component. Only a real directory is staging: a file
    or a symlink with the name stays dirt, as does a staging name below the top
    level.
    """
    if len(entry) < 4 or entry[:2] != "??" or entry[2] != " ":
        return False
    name = entry[3:].split("/", 1)[0]
    if not name.startswith(tuple(REMOTE_STAGING_PREFIXES.values())):
        return False
    path = Path(cwd) / name
    return path.is_dir() and not path.is_symlink()


def without_remote_staging(status, cwd):
    """A status string with the runner's own staging entries removed."""
    if not status:
        return status
    kept = [entry for entry in status.split("\0")
            if entry and not is_remote_staging_entry(entry, cwd)]
    return "\0".join(kept)


def remote_tree_snapshot(cwd):
    """`tree_snapshot` as a --host run sees it: its own staging is not dirt."""
    head, status, diff_hash = tree_snapshot(cwd)
    return (head, without_remote_staging(status, cwd), diff_hash)


def write_remote_staging_owner(staging):
    """Record the process that owns a staging directory, for the next run's sweep."""
    owner = Path(staging) / ".git" / REMOTE_STAGING_OWNER
    try:
        owner.parent.mkdir(parents=True, exist_ok=True)
        tmp = owner.with_suffix(".tmp")
        tmp.write_text(json.dumps({
            "pid": os.getpid(), "start": process_identity(os.getpid())}))
        os.replace(tmp, owner)
    except OSError:
        pass


def remote_staging_owner_alive(path):
    """Whether the process that made this staging directory is still the one owning it."""
    try:
        owner = json.loads((path / ".git" / REMOTE_STAGING_OWNER).read_text())
    except (OSError, ValueError):
        owner = None
    if not isinstance(owner, dict):
        try:
            return time.time() - path.stat().st_mtime < REMOTE_STAGING_UNOWNED_S
        except OSError:
            return True
    pid = owner.get("pid")
    start = owner.get("start")
    if not isinstance(pid, int) or pid <= 0 or not is_pid_alive(pid):
        return False
    if not start:
        return True
    return process_identity(pid) == start


def cleanup_remote_staging(cwd):
    """Remove the staging directories left by dead runs, before a dirty check."""
    try:
        entries = list(Path(cwd).iterdir())
    except OSError:
        return
    for path in entries:
        if not path.name.startswith(tuple(REMOTE_STAGING_PREFIXES.values())):
            continue
        if path.is_symlink() or not path.is_dir():
            continue
        if remote_staging_owner_alive(path):
            continue
        shutil.rmtree(path, ignore_errors=True)


def remote_staging_path(cwd, digest, token):
    """The staging directory of this run.

    The base name depends only on the task and the commit, so two runs of the same
    task on the same HEAD would share it. A directory a live process owns is not
    removed: the later run takes a token-suffixed name beside it. A path that is
    not a real directory at all is left alone the same way.
    """
    prefix = REMOTE_STAGING_PREFIXES["remote-run"]
    base = Path(cwd) / f"{prefix}{digest}"
    own = Path(cwd) / f"{prefix}{digest}-{token}"
    if base.is_symlink() or (base.exists() and not base.is_dir()):
        return own
    if base.is_dir() and remote_staging_owner_alive(base):
        return own
    return base



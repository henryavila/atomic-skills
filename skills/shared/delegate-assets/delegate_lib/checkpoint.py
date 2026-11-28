import json, subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from delegate_lib.config import (
    CHECKPOINT_SUFFIX, LOG, RESUME_TAIL_LINES, STOP_REASONS,
)
from delegate_lib.core import (
    git,
)
from delegate_lib.prompts import (
    fenced,
)


def output_tail(paths, limit=RESUME_TAIL_LINES):
    """The last non-empty lines of the first capture that has any, with its path."""
    for path in paths:
        try:
            lines = [line for line in Path(path).read_text(errors="replace").splitlines() if line.strip()]
        except OSError:
            continue
        if lines:
            return path, lines[-limit:]
    return None, []


@dataclass
class CheckpointSpec:
    """Everything a stopped local run keeps: where it ran, why, and its output."""
    task_id: str
    cwd: str
    out_path: Path
    base: Optional[str]
    failure: str
    timeout: float
    idle_timeout: float
    captures: tuple


def write_checkpoint(spec):
    """Keep the work of a stopped run: commit a dirty tree and write the resume note.

    Called after the executor's processes are gone. The commit uses the
    repository's own identity and hooks, like the pipeline's runner commit; a
    refused commit leaves the files in the tree and is written in the note.
    """
    task_id, cwd, out_path, base = spec.task_id, spec.cwd, spec.out_path, spec.base
    failure, timeout, idle_timeout = spec.failure, spec.timeout, spec.idle_timeout
    captures = spec.captures
    reason = STOP_REASONS[failure].format(idle=idle_timeout, cap=timeout)
    commits = git(cwd, "log", "--oneline", f"{base}..HEAD") if base else ""
    status = git(cwd, "status", "--short", "--untracked-files=all")
    commit, commit_line = None, "nothing to commit: the working tree was clean"
    if status:
        message = f"{task_id}: {CHECKPOINT_SUFFIX}"
        identity = [] if git(cwd, "config", "user.email") else [
            "-c", "user.name=Delegate Runner", "-c", "user.email=delegate@localhost"]
        detail = ""
        for args in (["add", "-A"], [*identity, "commit", "-q", "-m", message]):
            try:
                done = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True)
            except OSError as exc:
                detail = str(exc)
                break
            if done.returncode != 0:
                detail = " ".join((done.stderr or done.stdout).split())[:300]
                break
        if not detail and not git(cwd, "status", "--short", "--untracked-files=all"):
            commit = git(cwd, "rev-parse", "HEAD")
            commit_line = f"{commit[:10]} {message}"
        else:
            commit_line = ("the checkpoint commit failed, the changes are still in the working tree"
                           + (f": {detail}" if detail else ""))
    source, tail = output_tail(captures)
    note = out_path / f"{task_id}.resume.md"
    text = "\n".join([
        f"# Resume note for {task_id}",
        "",
        f"- Stopped because: {reason}.",
        f"- Worktree: {cwd}",
        f"- Base of the run: {base[:10] if base else 'unknown'}",
        "",
        "## Commits made in this run",
        "",
        fenced(commits or "(none)"),
        "## Working tree when it stopped",
        "",
        fenced(status or "(clean)"),
        "## Checkpoint",
        "",
        commit_line,
        "",
        f"## Last lines of the executor's output ({source})" if source
        else "## Last lines of the executor's output",
        "",
        fenced("\n".join(tail) if tail else "(no output)"),
    ])
    note.write_text(text, encoding="utf-8")
    return {"commit": commit, "resume": str(note)}


def find_resume(task_id, project):
    """The resume note of the last run of this id, or the reason there is none."""
    last = None
    if LOG.exists():
        for line in LOG.read_text().splitlines():
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if (isinstance(rec, dict) and rec.get("kind") == "run" and rec.get("id") == task_id
                    and rec.get("project") == project):
                last = rec
    if last is None:
        return None, f"no resume note for {task_id}: no run of that id is recorded for project {project}"
    note = (last.get("checkpoint") or {}).get("resume")
    if not note:
        return None, (f"no resume note for {task_id}: its last run ended with "
                      f"failure={last.get('failure')} and left no checkpoint")
    try:
        text = Path(note).read_text(encoding="utf-8")
    except OSError as exc:
        return None, f"no resume note for {task_id}: cannot read {note}: {exc}"
    return {"text": text, "path": note, "completed": last.get("completed"),
            "attempt": last.get("attempt") or 1}, None

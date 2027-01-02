"""What ties the records of the log together: the task, the session and the tokens.

A card, its corrections and its reviews carry different ids (`C-01`,
`C-01-FIX2`, `C-01-REV`). `task_id` is the id they share, and `session` is the
agent session that launched them, so one question of the log needs no guessing.
"""
import os
import re
from pathlib import Path

SUFFIX_RE = re.compile(r"(?<=.)[-_](?:FIX|REV|REVIEW)\d*[a-z]?$", re.IGNORECASE)
FIX_RE = re.compile(r"(?<=.)[-_]FIX\d*[a-z]?$", re.IGNORECASE)
# The first one set wins: an explicit name, then the id each host gives its session.
SESSION_ENV = ("ATOMIC_SKILLS_SESSION", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID",
               "GROK_SESSION_ID", "OPENCODE_SESSION_ID")
CODEX_TOKENS_RE = re.compile(r"^tokens used:?\s+([\d,]+)\s*$", re.MULTILINE)
TAIL_BYTES = 4000


def task_root(task_id):
    """The id of the card behind a correction or a review of it."""
    root = str(task_id or "")
    while SUFFIX_RE.search(root):
        root = SUFFIX_RE.sub("", root)
    return root


def is_fix_id(task_id):
    """Whether an id names a correction of another card."""
    return bool(FIX_RE.search(str(task_id or "")))


def session_id():
    """The session that runs the runner, or None when its host names none."""
    return next((os.environ[name] for name in SESSION_ENV if os.environ.get(name)), None)


def link_fields(rec):
    """The fields that tie a record to its task and session; the ones it has stay."""
    fields = {"task_id": task_root(rec.get("id")) or None, "session": session_id()}
    return {key: value for key, value in fields.items() if value and key not in rec}


def codex_usage(stderr):
    """The tokens Codex prints when it ends, as a run's `usage`, or None."""
    try:
        tail = Path(stderr).read_bytes()[-TAIL_BYTES:].decode("utf-8", "replace")
    except OSError:
        return None
    found = CODEX_TOKENS_RE.findall(tail)
    return {"total_tokens": int(found[-1].replace(",", ""))} if found else None

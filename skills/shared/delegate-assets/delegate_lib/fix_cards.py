"""One correction per card: another one needs the operator's reason.

The pipeline runs one fix round and stops. A card with a new id (`C-01-FIX2`)
starts that count again, so the runner looks for the corrections its card had.
"""
import json

from delegate_lib.config import LOG
from delegate_lib.core import usage_error
from delegate_lib.telemetry import is_fix_id, task_root


def _project_records(project):
    if not LOG.exists():
        return
    with open(LOG, encoding="utf-8", errors="replace") as log:
        for line in log:
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if isinstance(rec, dict) and rec.get("project") == project:
                yield rec


def _moved(rec):
    return bool(rec.get("head")) and rec.get("head") != rec.get("base")


def _correction(rec, task_id):
    """What corrected the card in this record, or None."""
    rec_id = rec.get("id")
    if rec.get("kind") == "pipeline":
        if _moved(rec.get("fix_round") or {}):
            return f"the fix round of {rec_id}"
        corrected = _moved(rec)
    else:
        corrected = rec.get("kind") == "run" and rec.get("role") == "fix" and bool(rec.get("commits"))
    return rec_id if corrected and is_fix_id(rec_id) and rec_id != task_id else None


def refuse_repeated_fix(task_id, project, reason):
    """Refuse the second correction of a card unless the operator said why."""
    if not is_fix_id(task_id) or (reason and reason.strip()):
        return
    root = task_root(task_id)
    for rec in _project_records(project):
        done = _correction(rec, task_id) if task_root(rec.get("id")) == root else None
        if done:
            usage_error(f"{root} was already corrected by {done}, and a card gets one correction: "
                        "show the operator what is still open and, if they want another one, "
                        'pass their reason with --operator-reason "<why>"')

"""Loose ends: work a fact of this machine shows and the workstream does not know.

Nothing here is stored. Every `status` and `next` computes the list from the
runner log and the pending review files, and a `triaged` event naming a key
closes it. A key is stable so the same loose end is never listed twice.
"""
import datetime as dt
import json
from typing import Dict

from delegate_lib.config import LOG
from delegate_lib.core import repo_identity
from delegate_lib.review_routes import pending_files
from delegate_lib.ws_state import triaged_ids
from delegate_lib.ws_store import read_jsonl

CLOSING_KINDS = ("verdict", "pipeline")


def _parse_time(raw):
    """A timestamp from the log or an event, or None when it is not one."""
    if not isinstance(raw, str) or not raw:
        return None
    text = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    try:
        value = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    return value if value.tzinfo else value.replace(tzinfo=dt.timezone.utc)


def _created_at(events):
    """When the workstream was created; a run before it belongs to no workstream."""
    for event in events:
        if event.get("type") == "workstream_created":
            return _parse_time(event.get("at"))
    return None


def _not_before(written, created):
    """Whether `written` is not older than `created`, at the coarser precision.

    Events keep the microseconds of `isoformat()` while pipeline and run records
    are often cut to the second. A record written in the same second as the
    workstream must not look older only because its timestamp has fewer digits,
    so a whole-second timestamp is compared whole-second on both sides.
    """
    if written is None or created is None:
        return True
    if written.microsecond == 0 or created.microsecond == 0:
        written = written.replace(microsecond=0)
        created = created.replace(microsecond=0)
    return written >= created


def _last_closers(records):
    """The index of the last verdict or pipeline record of each task id."""
    found = {}
    for index, record in enumerate(records):
        if record.get("kind") in CLOSING_KINDS and record.get("id"):
            found[str(record["id"])] = index
    return found


def _run_ends(records, identity, created, closed):
    """`run` records of this repository that no verdict or pipeline record follows."""
    closers = _last_closers(records)
    found = []
    for index, record in enumerate(records):
        if record.get("kind") != "run" or record.get("repo") != identity:
            continue
        run_id, started = record.get("id"), _parse_time(record.get("started"))
        if not run_id or started is None or not _not_before(started, created):
            continue
        key = "run:%s:%s" % (run_id, record.get("started"))
        if key in closed or closers.get(str(run_id), -1) > index:
            continue
        found.append({"key": key, "kind": "run",
                      "text": "run %s started %s has no verdict" % (run_id, record.get("started"))})
    return found


def _finding_ends(records, identity, created, closed):
    """Findings a pipeline of this repository left, one loose end each."""
    found = []
    for record in records:
        record_id = record.get("id")
        if record.get("kind") != "pipeline" or record.get("repo") != identity or not record_id:
            continue
        written = _parse_time(record.get("at"))
        if not _not_before(written, created):
            continue
        for finding in record.get("findings_left") or []:
            if not isinstance(finding, dict) or finding.get("severity") not in (
                    "major", "medium", "unclassified"):
                continue
            finding_id = finding.get("id")
            if not finding_id:
                continue
            key = "finding:%s:%s" % (record_id, finding_id)
            if key in closed:
                continue
            text = "%s %s:%s" % (finding.get("severity"), finding.get("file") or "",
                                 finding.get("line") if finding.get("line") is not None else "")
            detail = str(finding.get("text") or "").strip()
            if detail:
                text += " " + detail[:120]
            found.append({"key": key, "kind": "finding", "text": text})
    return found


def pending_loose_ends(identity, closed):
    """Pending review files whose worktree is in the repository `identity`."""
    found = []
    for path in pending_files():
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(value, dict) or not value.get("id"):
            continue
        if repo_identity(value.get("cwd")) != identity:
            continue
        key = "pending:%s" % value["id"]
        if key in closed:
            continue
        found.append({"key": key, "kind": "pending",
                      "text": "pending review %s of project %s"
                              % (value["id"], value.get("project") or "")})
    return sorted(found, key=lambda entry: entry["key"])


def loose_ends(events, identity):
    """Every open loose end of this repository, sorted by its stable key."""
    closed = triaged_ids(events)
    records = read_jsonl(LOG)
    created = _created_at(events)
    found = (_run_ends(records, identity, created, closed)
             + _finding_ends(records, identity, created, closed)
             + pending_loose_ends(identity, closed))
    unique: Dict[str, dict] = {}
    for entry in found:
        unique.setdefault(entry["key"], entry)
    return sorted(unique.values(), key=lambda entry: entry["key"])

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
from delegate_lib.review_summary import later_finding_id
from delegate_lib.ws_state import triaged_ids
from delegate_lib.ws_store import read_jsonl

CLOSING_KINDS = ("verdict", "pipeline")
# A `review` that ended without anyone reading the work.
UNFINISHED_REVIEWS = ("review_pending", "no_reviewer")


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


def _last_reviews(records, identity, outcomes):
    """The index of the last `review` record of each id that ended in `outcomes`,
    in this repository: ids repeat between repositories."""
    return {str(record["id"]): index for index, record in enumerate(records)
            if record.get("kind") == "review" and record.get("id") and record.get("repo") == identity
            and record.get("outcome") in outcomes}


def _run_ends(records, identity, created, closed):
    """`run` records of this repository that no verdict or pipeline record follows.

    A `review` record accounts for the reviewer runs of its id only: the run
    that wrote the code still needs its verdict."""
    closers = _last_closers(records)
    reviews = _last_reviews(records, identity, ("reviewed", *UNFINISHED_REVIEWS))
    found = []
    for index, record in enumerate(records):
        if (record.get("kind") != "run" or record.get("repo") != identity
                or record.get("launched") is False):
            continue
        run_id, started = record.get("id"), _parse_time(record.get("started"))
        if not run_id or started is None or not _not_before(started, created):
            continue
        key = "run:%s:%s" % (run_id, record.get("started"))
        if key in closed or closers.get(str(run_id), -1) > index:
            continue
        if record.get("role") == "review" and reviews.get(str(run_id), -1) > index:
            continue
        found.append({"key": key, "kind": "run",
                      "text": "run %s started %s has no verdict" % (run_id, record.get("started"))})
    return found


def _of_workstream(record, ws_id):
    """A review names the workstream it was asked for; one that names none
    belongs to every workstream of its repository, like a run."""
    return record.get("workstream") in (None, ws_id)


def _unfinished_review_ends(records, scope, closed):
    """The last review of each id when nobody read the work, one loose end each."""
    identity, created, ws_id = scope
    # Another workstream's review closes only one that names no workstream.
    mine = [record if _of_workstream(record, ws_id) else {} for record in records]
    done = _last_reviews(mine, identity, ("reviewed",))
    done_anywhere = _last_reviews(records, identity, ("reviewed",))
    found = []
    for review_id, index in _last_reviews(mine, identity, UNFINISHED_REVIEWS).items():
        record = records[index]
        closers = done if record.get("workstream") else done_anywhere
        if closers.get(review_id, -1) > index:
            continue
        completed = record.get("completed")
        key = "review:%s:%s" % (review_id, completed)
        if key in closed or not _not_before(_parse_time(completed), created):
            continue
        found.append({"key": key, "kind": "review",
                      "text": "review %s ended %s: %s" % (
                          review_id, record["outcome"], str(record.get("error") or "")[:120])})
    return found


def _records_with_findings(records, identity):
    """Every pipeline and finished review of this repository, with the rounds of
    reviews its id already had when it was written. A pipeline of an id with no
    `review` record before it counts none: its keys are the ids its summary shows."""
    rounds: Dict[str, int] = {}
    reviewed = set()
    for record in records:
        record_id, kind = record.get("id"), record.get("kind")
        if record.get("repo") != identity or not record_id:
            continue
        before = rounds.get(str(record_id), 0)
        if kind == "pipeline":
            rounds[str(record_id)] = before + (record.get("review_rounds") or 0)
            yield record, before if str(record_id) in reviewed else 0
        elif kind == "review" and record.get("outcome") == "reviewed":
            rounds[str(record_id)] = before + 1
            reviewed.add(str(record_id))
            yield record, before


def _finding_ends(records, scope, closed):
    """Findings a pipeline or a review of this repository left, one loose end each.

    A later review under an id already used numbers its findings from F01 again,
    so its keys carry the round: triage of the first review never hides them."""
    identity, created, ws_id = scope
    found = []
    mine = [record for record in records if _of_workstream(record, ws_id)]
    for record, before in _records_with_findings(mine, identity):
        record_id = record["id"]
        written = _parse_time(record.get("at") or record.get("completed"))
        if not _not_before(written, created):
            continue
        for finding in record.get("findings_left") or []:
            if not isinstance(finding, dict) or finding.get("severity") not in (
                    "major", "medium", "unclassified"):
                continue
            finding_id = finding.get("id")
            if not finding_id:
                continue
            key = "finding:%s:%s" % (record_id, later_finding_id(before, finding_id))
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


def loose_ends(events, identity, ws_id):
    """Every open loose end of this repository and workstream, sorted by its stable key."""
    closed = triaged_ids(events)
    records = read_jsonl(LOG)
    created = _created_at(events)
    scope = (identity, created, ws_id)
    found = (_run_ends(records, identity, created, closed)
             + _unfinished_review_ends(records, scope, closed)
             + _finding_ends(records, scope, closed)
             + pending_loose_ends(identity, closed))
    unique: Dict[str, dict] = {}
    for entry in found:
        unique.setdefault(entry["key"], entry)
    return sorted(unique.values(), key=lambda entry: entry["key"])

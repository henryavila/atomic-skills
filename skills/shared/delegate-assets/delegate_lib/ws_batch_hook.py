"""What the session hooks say about a batch (leva).

`Stop` shows a notice, never a block: `decision: block` makes Claude go on,
which is one more expensive turn. The notice is the hook's `systemMessage`,
shown to the operator and not fed back to the model. It appears once per
session and kind, only while a batch is open and nothing runs: no background
task or session cron in the `Stop` payload and no card run alive on this
machine. When the batch can close, the text is the fixed line of D1; an
unreadable event file keeps it from closing, so the hook shows the status.

`SessionStart` (startup, resume, clear) names the living state file of the
open or last batch and the skill that resumes it or starts the next, so a session that starts after
`/clear` finds the front without the old session id.

Both read only local facts: the committed events, `runs.jsonl` and the package
PR fact a command cached; no `git` call and no network.
"""
import json
import re

from delegate_lib.config import HOME
from delegate_lib.ws_batch import (
    CLOSE_MESSAGE, batch_check, budget_line, cached_pr_fact, last_batch, open_batch,
    over_budget, spent,
)
from delegate_lib.ws_items import fold_events
from delegate_lib.ws_store import read_events, read_runs, workstream_folder

RESUME_HINT = "/atomic-skills:batch"
NEXT_HINT = "/atomic-skills:workstream start"


def notices_file(session):
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", str(session))[:128]
    return HOME / "delegate" / "workstreams" / "sessions" / ("%s.notices.json" % safe)


def _shown(session):
    try:
        value = json.loads(notices_file(session).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _mark_shown(session, key, kind):
    shown = _shown(session)
    kinds = shown.get(key) if isinstance(shown.get(key), list) else []
    shown[key] = kinds + [kind]
    path = notices_file(session)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(shown, ensure_ascii=False) + "\n", encoding="utf-8")


def _background(payload):
    found = []
    for name in ("background_tasks", "session_crons"):
        value = payload.get(name)
        if isinstance(value, list):
            found.extend(value)
    return found


def _status_notice(batch, check):
    lines = ["leva %s: %d/%d items with verdict; cannot close yet: %s" % (
        batch["id"], check["with_verdict"], len(check["items"]), "; ".join(check["reasons"]))]
    if over_budget(batch):
        lines.append(budget_line({"id": batch["id"], "spent": spent(batch),
                                  "budget": batch["budget"], "over_budget": over_budget(batch)}))
    lines.append("living state: %s" % (batch["state_file"] or "-"))
    return "\n".join(lines)


def stop_notice(slug, ws_id, home, payload):
    """The non-blocking `systemMessage` of an open batch, or "" when there is none to show."""
    session = payload.get("session_id")
    if not session:
        return ""
    events, skipped = read_events(home, ws_id)
    batch = open_batch(events)
    if batch is None:
        return ""
    background = _background(payload)
    _, items = fold_events(events)
    loaded = (items, events, read_runs(slug, ws_id), workstream_folder(home, ws_id))
    check = batch_check(batch, loaded, cached_pr_fact(slug, ws_id, batch), background, skipped)
    if background or check["running"]:
        return ""
    kind = "closed" if check["can_close"] else "status"
    key = "%s/%s" % (ws_id, batch["id"])
    if kind in (_shown(session).get(key) or []):
        return ""
    _mark_shown(session, key, kind)
    text = CLOSE_MESSAGE % batch["id"] if check["can_close"] else _status_notice(batch, check)
    return json.dumps({"systemMessage": text}, ensure_ascii=False)


def session_batch_line(home, ws_id):
    """The line `SessionStart` adds for the open or last batch; "" without batches."""
    events, _ = read_events(home, ws_id)
    batch = last_batch(events)
    if batch is None:
        return ""
    state = batch["state_file"] or "-"
    if batch["closed"] is None:
        return "leva %s open; living state: %s; resume with %s" % (batch["id"], state, RESUME_HINT)
    return "leva %s closed; living state: %s; next leva: %s" % (batch["id"], state, NEXT_HINT)

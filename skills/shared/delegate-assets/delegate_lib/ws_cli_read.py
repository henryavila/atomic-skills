"""Workstream read and operator speech-capture commands: `list`, `overview`, `inbox`, `say`."""
import json
import os
from pathlib import Path
from typing import Any, Dict

from delegate_lib.core import usage_error
from delegate_lib.ws_batch import batch_value
from delegate_lib.ws_cli import load_workstream, writes_open_workstream
from delegate_lib.ws_inbox import capture_line, capture_message
from delegate_lib.ws_items import fold_events
from delegate_lib.ws_next import route_needs_approval
from delegate_lib.ws_resolve import require_slug, resolve_workstream
from delegate_lib.ws_state import CLOSED_STATES, triaged_ids, untriaged_messages
from delegate_lib.ws_store import (
    current_git_context, matches_binding, read_events, read_inbox, read_registries,
)


def _escape_line(value):
    """Keep a single-line record by escaping CR and LF as literal `\\n`."""
    text = "" if value is None else str(value)
    return text.replace("\r\n", "\\n").replace("\r", "\\n").replace("\n", "\\n")


def _list_batch(target, read, items):
    raw = batch_value(target, read, items, refresh=False)
    if raw is None:
        return None
    return {
        "id": raw["id"],
        "open": raw["open"],
        "can_close": raw["can_close"],
    }


def _list_entry(slug, ws_id, reg, git_ctx):
    home = reg["home"]
    events, skipped = read_events(home, ws_id)
    definition, items = fold_events(events)
    top_resolved, current_branch = git_ctx
    row: Dict[str, Any] = {
        "id": ws_id,
        "open": not any(event.get("type") == "workstream_closed" for event in events),
        "home": home,
        "branch": reg.get("branch"),
        "goal": definition.get("goal"),
        "done_when": definition.get("done_when"),
        "bound": matches_binding(reg, top_resolved, current_branch),
        "batch": _list_batch((slug, ws_id, home), (events, skipped), items),
    }
    return row


def _format_list_line(row):
    state = "open" if row["open"] else "closed"
    bound = "bound" if row["bound"] else "unbound"
    # Executor choice: represent missing legacy branch as "-" in text output.
    branch = row["branch"] if row["branch"] is not None else "-"
    goal = _escape_line(row["goal"])
    line = "%s %s %s branch=%s %s" % (row["id"], state, bound, branch, goal)
    batch = row["batch"]
    if isinstance(batch, dict):
        b_state = "open" if batch["open"] else "closed"
        can_close = "true" if batch["can_close"] else "false"
        line += " [batch %s %s can_close=%s]" % (batch["id"], b_state, can_close)
    return line


def cmd_list(a):
    slug = require_slug()
    git_ctx = current_git_context()
    rows = [_list_entry(slug, ws_id, reg, git_ctx) for ws_id, reg in read_registries(slug)]
    rows.sort(key=lambda row: str(row["id"]))
    if a.json:
        print(json.dumps({"workstreams": rows}, ensure_ascii=False))
        return
    for row in rows:
        print(_format_list_line(row))


def _operator_counts(slug, ws_id, home):
    """How much waits for the operator in one workstream; ids and texts stay out."""
    events, _, definition, items, states = load_workstream(slug, home, ws_id)
    waiting = [item.get("type") for item in items
               if (states.get(item.get("id")) or {}).get("state") not in CLOSED_STATES]
    return {
        "decisions": waiting.count("decision"),
        "operator_tasks": waiting.count("operator_task"),
        "inbox_items": waiting.count("inbox"),
        "untriaged_messages": len(untriaged_messages(read_inbox(slug, ws_id), events)),
        "approve_route": route_needs_approval(definition, items, states, events),
    }


def _overview_row(slug, ws_id, reg, git_ctx):
    row = _list_entry(slug, ws_id, reg, git_ctx)
    # No event at all: the home was removed or is on another branch.
    row["readable"] = bool(read_events(reg["home"], ws_id)[0])
    row["operator"] = _operator_counts(slug, ws_id, Path(reg["home"])) if row["readable"] else None
    return row


def cmd_overview(a):
    """Every open workstream with what waits for the operator, from local facts only."""
    slug = require_slug()
    git_ctx = current_git_context()
    rows = [_overview_row(slug, ws_id, reg, git_ctx) for ws_id, reg in read_registries(slug)]
    rows = [row for row in rows if row["open"]]
    if a.json:
        print(json.dumps({"workstreams": rows}, ensure_ascii=False))
        return
    for row in rows:
        if row["readable"]:
            counts = " ".join("%s=%s" % (key, str(value).lower())
                              for key, value in row["operator"].items())
            print("%s %s" % (_format_list_line(row), counts))
        else:
            print("%s unreadable home=%s" % (row["id"], row["home"]))


def _inbox_messages(inbox, triaged, show_all):
    entries = []
    for message in inbox:
        raw_id = message.get("id")
        if not raw_id:
            continue
        msg_id = str(raw_id)
        is_triaged = msg_id in triaged
        if not show_all and is_triaged:
            continue
        entry: Dict[str, Any] = {
            "id": msg_id,
            "at": message.get("at"),
            "session": message.get("session"),
        }
        if "source" in message and message["source"] is not None:
            entry["source"] = message["source"]
        entry["text"] = message.get("text")
        entry["triaged"] = is_triaged
        entries.append(entry)
    return entries


def _inbox_items(items, states, show_all):
    entries = []
    for item in items:
        if item.get("type") != "inbox":
            continue
        item_id = item.get("id")
        state = (states.get(item_id) or {}).get("state")
        if not show_all and state != "untriaged":
            continue
        entry: Dict[str, Any] = {
            "id": item_id,
            "type": "inbox",
            "title": item.get("title"),
            "text": item.get("text"),
            "state": state,
        }
        entries.append(entry)
    return entries


def _print_inbox_text(messages, items):
    # Executor choice: tab-separated single-line records matching ws_render.render_status_text;
    # empty stdout when no records match.
    for msg in messages:
        print("%s\t%s\t%s\t%s" % (
            msg["id"], msg["at"] or "-", msg["session"] or "-", _escape_line(msg["text"])))
    for item in items:
        print("%s\t%s\t%s\t%s" % (
            item["id"], item["state"] or "-", _escape_line(item["title"]),
            _escape_line(item["text"])))


def cmd_inbox(a):
    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    events, _, _, items, states = load_workstream(slug, home, ws_id, with_pr=False)
    triaged = triaged_ids(events)
    messages = _inbox_messages(read_inbox(slug, ws_id), triaged, bool(a.all))
    inbox_items = _inbox_items(items, states, bool(a.all))
    if a.json:
        print(json.dumps({
            "workstream": ws_id,
            "messages": messages,
            "items": inbox_items,
        }, ensure_ascii=False))
        return
    _print_inbox_text(messages, inbox_items)


def cmd_say(a):
    """Capture the operator's words; the text is checked before the workstream is looked up."""
    if not isinstance(a.text, str) or not a.text.strip():
        # Executor choice: refuse empty or whitespace-only --text with exit 2.
        usage_error("--text must not be empty")
    _capture_say(a)


@writes_open_workstream
def _capture_say(a, slug, ws_id, home):
    session = a.session or os.environ.get("ATOMIC_SKILLS_SESSION") or None
    message = capture_message(slug, ws_id, session, a.text, "cli")
    if a.json:
        print(json.dumps(message, ensure_ascii=False))
        return
    print(capture_line(slug, ws_id, home, message["id"]))


def add_read_parsers(commands):
    listed = commands.add_parser("list")
    listed.add_argument("--json", action="store_true")
    listed.set_defaults(f=cmd_list)

    overview = commands.add_parser("overview")
    overview.add_argument("--json", action="store_true")
    overview.set_defaults(f=cmd_overview)

    inbox = commands.add_parser("inbox")
    inbox.add_argument("--workstream")
    inbox.add_argument("--json", action="store_true")
    inbox.add_argument("--all", action="store_true")
    inbox.set_defaults(f=cmd_inbox)

    say = commands.add_parser("say")
    say.add_argument("--text", required=True)
    say.add_argument("--session")
    say.add_argument("--workstream")
    say.add_argument("--json", action="store_true")
    say.set_defaults(f=cmd_say)

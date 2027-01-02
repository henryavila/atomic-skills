"""`delegate.py workstream batch open|usage|close`: a batch (leva) inside a workstream.

The runner never reads the host's meter: the orchestrator passes the numbers
it read from `get_usage`, as it does for `delegate.py usage`, and `open` and
`close` record the `start` and `end` points of that same audit log line.
"""
import argparse
import sys
from pathlib import Path

from delegate_lib.core import usage_error
from delegate_lib.records import cmd_usage
from delegate_lib.ws_approval import message_sha256
from delegate_lib.ws_batch import (
    CLOSE_MESSAGE, POINT_KEYS, batch_check, batches, carried_items, open_batch,
    refresh_pr_fact,
)
from delegate_lib.ws_batch_gate import add_batch_gate_parser
from delegate_lib.ws_cli import consume_message, load_workstream, open_events
from delegate_lib.ws_items import fold_events
from delegate_lib.ws_quality import opening
from delegate_lib.ws_render import write_status_file
from delegate_lib.ws_resolve import require_slug, resolve_workstream, valid_id
from delegate_lib.ws_state import untriaged_messages
from delegate_lib.ws_store import (
    read_inbox, read_runs, workstream_folder, workstream_lock, write_event, write_events,
)


def _point_values(a):
    for name in ("weekly_pct", "context_pct"):
        value = getattr(a, name, None)
        if value is not None and not 0 <= value <= 100:
            usage_error("--%s is a percentage: 0 to 100" % name.replace("_", "-"))
    for name in ("context_tokens", "tokens"):
        value = getattr(a, name, None)
        if value is not None and value < 0:
            usage_error("--%s cannot be negative" % name.replace("_", "-"))
    return {key: getattr(a, key) for key in POINT_KEYS if getattr(a, key, None) is not None}


def _budget(a):
    budget = {"tokens": a.budget_tokens, "weekly_pct": a.budget_weekly_pct}
    for key, value in budget.items():
        if value is not None and value <= 0:
            usage_error("--budget-%s must be greater than 0" % key.replace("_", "-"))
    return {key: value for key, value in budget.items() if value is not None}


def _record_usage(a, batch_id, point):
    """The audit log line of `delegate.py usage`, for the batch's start or end."""
    cmd_usage(argparse.Namespace(
        batch=batch_id, point=point, weekly_pct=a.weekly_pct, context_pct=a.context_pct,
        context_tokens=a.context_tokens, source=a.source, note=None, cwd=None))


def _target(a):
    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    return slug, ws_id, home, open_events(home, ws_id)


def _adopted(events, items, extra):
    """The open items the previous batch carried, plus the ones named with --item."""
    known = {item.get("id") for item in items}
    for item_id in extra:
        if item_id not in known:
            usage_error('item "%s" names no item in this workstream' % item_id)
    found = batches(events)
    carried = (found[-1]["closed"] or {}).get("carried") or [] if found else []
    adopted = [item_id for item_id in carried if item_id in known]
    return adopted + [item_id for item_id in extra if item_id not in adopted]


def _opening(a, home, ws_id, fixed):
    """The `batch_opened` data, from events read again under the lock.

    `fixed` holds the `start` point and the `budget`, checked before the lock.
    """
    events = open_events(home, ws_id)
    current = open_batch(events)
    if current:
        usage_error('batch "%s" is still open; close it first' % current["id"])
    if any(batch["id"] == a.batch for batch in batches(events)):
        usage_error('batch "%s" was already used in this workstream' % a.batch)
    definition, items = fold_events(events)
    quality = opening(definition, home, a.package_branch)
    return {
        **({"quality": quality} if quality else {}),
        "batch": a.batch,
        "state_file": a.state,
        "package_branch": a.package_branch,
        "budget": fixed["budget"],
        "items": _adopted(events, items, a.item or []),
        "start": fixed["start"],
    }


def cmd_batch_open(a):
    _, ws_id, home, _ = _target(a)
    if not valid_id(a.batch):
        usage_error("invalid batch id: use 1 to 64 letters, digits, dots, underscores or hyphens")
    fixed = {"start": _point_values(a), "budget": _budget(a)}
    with workstream_lock(home, ws_id):
        data = _opening(a, home, ws_id, fixed)
        write_event(home, ws_id, "batch_opened", data, write_status_file)
    _record_usage(a, a.batch, "start")
    print("batch %s opened in workstream %s" % (a.batch, ws_id))
    if data["items"]:
        print("adopted: " + ", ".join(data["items"]))


def _open_or_refuse(events, named):
    batch = open_batch(events)
    if batch is None:
        usage_error("no open batch in this workstream")
        raise SystemExit(2)
    if named and named != batch["id"]:
        usage_error('the open batch is "%s", not "%s"' % (batch["id"], named))
    return batch


def cmd_batch_usage(a):
    _, ws_id, home, _ = _target(a)
    point = _point_values(a)
    with workstream_lock(home, ws_id):
        batch = _open_or_refuse(open_events(home, ws_id), a.batch)
        write_event(home, ws_id, "batch_usage", dict(point, batch=batch["id"]), write_status_file)
    print("recorded usage of batch %s" % batch["id"])


def _check_force(a):
    """`--force` closes on the owner's captured words and a reason, never alone."""
    a.reason = " ".join((a.reason or "").split())
    if a.force and not (a.message and a.reason):
        usage_error("--force needs --message <id> (the owner's captured yes) and --reason <why>")
    if not a.force and (a.message or a.reason):
        usage_error("--message and --reason go with --force")


def _force_facts(a, slug, ws_id, events):
    """What the close event says about a forced close; the message is used up by it."""
    message = consume_message(slug, ws_id, events, a.message)
    return {"message": {"id": a.message, "sha256": message_sha256(message)}, "reason": a.reason}


def _closing(a, target, batch_id, pr_fact):
    """Read the events again, under the lock, and decide; exit 1 when it cannot close.

    An unreadable event file refuses even `--force`: the item it holds can be
    neither checked nor carried.
    """
    slug, ws_id, home = target
    open_events(home, ws_id)
    events, skipped, _, items, states = load_workstream(slug, home, ws_id)
    batch = _open_or_refuse(events, batch_id)
    loaded = (items, events, read_runs(slug, ws_id), workstream_folder(home, ws_id))
    check = batch_check(batch, loaded, pr_fact, unreadable=skipped)
    if skipped or (not check["can_close"] and not a.force):
        print("batch %s cannot close: %s" % (batch_id, "; ".join(check["reasons"])))
        sys.exit(1)
    forced = bool(a.force and not check["can_close"])
    facts = _force_facts(a, slug, ws_id, events) if forced else {}
    messages = [str(message["id"]) for message in
                untriaged_messages(read_inbox(slug, ws_id), events)
                if not forced or str(message["id"]) != a.message]
    return {"batch": batch_id, "carried": carried_items(batch, loaded, states, a.force),
            "carried_messages": messages, "forced": forced, **facts,
            **({"debt": (pr_fact or {}).get("debt")} if batch["quality"] else {})}


def cmd_batch_close(a):
    _check_force(a)
    slug, ws_id, home, events = _target(a)
    batch = _open_or_refuse(events, a.batch)
    end = _point_values(a)
    # `gh` answers outside the lock; the decision and the write happen under it,
    # on events read again, so an item another session adds meanwhile is seen.
    pr_fact = refresh_pr_fact(slug, ws_id, home, batch)
    with workstream_lock(home, ws_id):
        data = _closing(a, (slug, ws_id, home), batch["id"], pr_fact)
        data["end"] = end
        closing = [("batch_closed", data)]
        if data["forced"]:
            closing.append(("triaged", {"ids": [a.message], "to": {"batch_closed": batch["id"]}}))
        write_events(home, ws_id, closing, write_status_file)
    _record_usage(a, batch["id"], "end")
    carried = data["carried"] + data["carried_messages"]
    if carried:
        print("carried to the next batch: " + ", ".join(carried))
    if not batch["package_branch"]:
        print("package PR not checked: batch %s was opened without --package-branch"
              % batch["id"])
    print(CLOSE_MESSAGE % batch["id"])


def _point_arguments(parser, weekly_required):
    parser.add_argument("--weekly-pct", type=float, required=weekly_required,
                        help="the weekly limit used, in percent, read from get_usage")
    parser.add_argument("--context-pct", type=float)
    parser.add_argument("--context-tokens", type=int)
    parser.add_argument("--tokens", type=int,
                        help="the tokens the plan's meter shows; the token budget is "
                             "measured against it")
    parser.add_argument("--workstream")


def add_batch_parser(commands):
    batch = commands.add_parser("batch")
    actions = batch.add_subparsers(dest="batch_cmd", required=True)

    opened = actions.add_parser("open")
    opened.add_argument("batch")
    opened.add_argument("--state", required=True, help="the front's living state file")
    opened.add_argument("--package-branch")
    opened.add_argument("--budget-tokens", type=int)
    opened.add_argument("--budget-weekly-pct", type=float)
    opened.add_argument("--item", action="append", help="an open item this batch adopts")
    opened.add_argument("--source", default="get_usage")
    _point_arguments(opened, True)
    opened.set_defaults(f=cmd_batch_open)

    usage = actions.add_parser("usage")
    usage.add_argument("batch", nargs="?")
    _point_arguments(usage, False)
    usage.set_defaults(f=cmd_batch_usage)

    add_batch_gate_parser(actions)

    close = actions.add_parser("close")
    close.add_argument("batch", nargs="?")
    close.add_argument("--force", action="store_true",
                       help="close although the check fails; its open items are carried. Needs "
                            "--message and --reason")
    close.add_argument("--message", help="id of the captured message where the owner asked to force it")
    close.add_argument("--reason", help="why the batch closes with its check failing")
    close.add_argument("--source", default="get_usage")
    _point_arguments(close, True)
    close.set_defaults(f=cmd_batch_close)

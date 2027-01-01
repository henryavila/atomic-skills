"""Batches (levas): closed sets of cards inside a workstream that lasts.

`workstream batch open` and `workstream batch close` bound a batch without
closing the workstream. The batch lives in the same event store
(`batch_opened`, `batch_usage`, `batch_closed`); an item added while a batch is
open carries the batch id, and the items a closed batch left open are adopted
by the next one.

Every read here is local: the committed events, `runs.jsonl` and the package
pull request fact that the last command allowed to call `gh` cached in the
machine-local folder. The `Stop` hook uses the same check, so it never calls
`git` or `gh`.
"""
import json
from typing import Any, Dict, List, Optional

from delegate_lib.core import now
from delegate_lib.ws_pr import pull_request_fact
from delegate_lib.ws_quality import add_package_facts, debt_line, leva_summary, package_reasons
from delegate_lib.ws_state import (
    ACTIVE_RUN_STATES, CLOSED_CARD_STATES, CLOSED_STATES, committed_state, event_data,
    has_item_event, last_run, run_state,
)
from delegate_lib.ws_store import local_folder, read_runs, workstream_folder

PR_OPEN_OR_MERGED = frozenset({"ci_pending", "ci_failed", "ci_green", "merged"})
PR_CACHE = "batch-pr.json"
CLOSE_MESSAGE = "LEVA %s FECHADA. Agora: /clear"
POINT_KEYS = ("weekly_pct", "context_pct", "context_tokens", "tokens")
BUDGET_KEYS = ("tokens", "weekly_pct")
TERMINAL_STATES = CLOSED_STATES | CLOSED_CARD_STATES


def _point(data, name, at):
    point = {key: data.get(key) for key in POINT_KEYS if data.get(key) is not None}
    point.update({"point": name, "at": at})
    return point


def _opened(data, at):
    return {
        "id": data.get("batch"),
        "state_file": data.get("state_file"),
        "package_branch": data.get("package_branch"),
        "budget": data.get("budget") if isinstance(data.get("budget"), dict) else {},
        "adopted": [str(value) for value in data.get("items") or []],
        "points": [_point(data.get("start") or {}, "start", at)],
        "closed": None,
        # The project's quality gate in force at the open, and its runs since.
        "quality": data.get("quality"),
        "gates": [],
    }


def batches(events) -> List[Dict[str, Any]]:
    """Every batch of the workstream, in opening order."""
    found: Dict[str, Dict[str, Any]] = {}
    for event in events:
        kind = event.get("type")
        data = event_data(event)
        batch_id = data.get("batch")
        if kind == "batch_opened" and batch_id and batch_id not in found:
            found[batch_id] = _opened(data, event.get("at"))
        elif kind == "batch_usage" and batch_id in found:
            found[batch_id]["points"].append(_point(data, "usage", event.get("at")))
        elif kind == "batch_gate" and batch_id in found:
            found[batch_id]["gates"].append(data)
        elif kind == "batch_closed" and batch_id in found:
            found[batch_id]["closed"] = data
            found[batch_id]["points"].append(_point(data.get("end") or {}, "end", event.get("at")))
    return list(found.values())


def last_batch(events) -> Optional[Dict[str, Any]]:
    found = batches(events)
    return found[-1] if found else None


def open_batch(events) -> Optional[Dict[str, Any]]:
    batch = last_batch(events)
    return batch if batch and batch["closed"] is None else None


def members(batch, items):
    """The items of one batch: added while it was open, or adopted when it opened."""
    adopted = set(batch["adopted"])
    return [item for item in items
            if item.get("batch") == batch["id"] or item.get("id") in adopted]


def item_fact(item, events, runs, folder):
    """`verdict`, `running` or `pending` for one item, from local facts only.

    A card has its verdict when its last run ended (any outcome but a fix the
    orchestrator still owes) or it was dropped; any other item when its committed state is closed. A run still
    alive wins over a drop: dropping a card does not stop its process.
    """
    item_id = item.get("id")
    if item.get("type") != "card":
        return "verdict" if committed_state(item, events, folder) in CLOSED_STATES else "pending"
    last = last_run(runs, item_id)
    alive = last is not None and last.get("event") == "run_started" \
        and run_state(last) in ACTIVE_RUN_STATES
    if alive:
        return "running"
    if has_item_event(events, "item_dropped", item_id):
        return "verdict"
    if last is None or last.get("event") == "run_started" or last.get("outcome") == "fix_needed":
        return "pending"
    return "verdict"


def spent(batch):
    """What the batch spent, per dimension, up to the latest point that read it.

    A point may carry only some numbers (a usage reading with just the weekly
    percent); each dimension keeps its own latest reading.
    """
    start = batch["points"][0]
    used = {}
    for key in BUDGET_KEYS:
        later = [point[key] for point in batch["points"][1:] if point.get(key) is not None]
        if start.get(key) is not None and later:
            used[key] = round(later[-1] - start[key], 4)
    return used


def over_budget(batch):
    used = spent(batch)
    return [key for key in BUDGET_KEYS
            if batch["budget"].get(key) is not None and used.get(key) is not None
            and used[key] > batch["budget"][key]]


def _pr_reason(batch, pr_fact):
    branch = batch.get("package_branch")
    if not branch:
        return None
    ci = (pr_fact or {}).get("ci")
    if ci in PR_OPEN_OR_MERGED:
        return None
    return "package PR of %s: %s" % (branch, ci or "not read yet")


def batch_check(batch, loaded, pr_fact=None, background=None, unreadable=None):
    """Whether the batch can close, and why not.

    `loaded` is `(items, events, runs, folder)`. `background` is the list of
    background tasks and session crons the `Stop` payload names; a command
    passes None because it cannot see them. `unreadable` names the event files
    `read_events` skipped: an item they hold is invisible, so the batch cannot
    be judged and never closes while there is one.
    """
    items, events, runs, folder = loaded
    batch_items = members(batch, items)
    facts = {item["id"]: item_fact(item, events, runs, folder) for item in batch_items}
    pending = [item_id for item_id, fact in facts.items() if fact != "verdict"]
    running = [item.get("id") for item in items if item.get("type") == "card"
               and item_fact(item, events, runs, folder) == "running"]
    reasons = []
    if unreadable:
        reasons.append("unreadable events: " + ", ".join(unreadable))
    if pending:
        reasons.append("without verdict: " + ", ".join(pending))
    if running:
        reasons.append("running: " + ", ".join(running))
    if background:
        reasons.append("background tasks: %d" % len(background))
    pr_reason = _pr_reason(batch, pr_fact)
    if pr_reason:
        reasons.append(pr_reason)
    reasons.extend(package_reasons(batch, pr_fact))
    return {
        "items": list(facts),
        "with_verdict": len(facts) - len(pending),
        "pending": pending,
        "running": running,
        "package_pr": pr_fact,
        "can_close": not reasons,
        "reasons": reasons,
    }


def carried_items(batch, loaded, states, include_members=False):
    """Open items the next batch adopts: outside this batch, or its own when forced.

    An item outside the batch is carried until its computed state (`states`, as
    `compute_states` gives it) is terminal: a card that ran and failed is still
    open work. Its own items are carried only when forced, while they lack a
    verdict.
    """
    items, events, runs, folder = loaded
    own = {item.get("id") for item in members(batch, items)}
    carried = []
    for item in items:
        item_id = item.get("id")
        if item.get("type") == "inbox":
            continue
        if item_id in own:
            if include_members and item_fact(item, events, runs, folder) != "verdict":
                carried.append(item_id)
        elif (states.get(item_id) or {}).get("state") not in TERMINAL_STATES:
            carried.append(item_id)
    return carried


def summary(batch, check):
    """The `batch` value of `status` and `next`."""
    value = {
        "id": batch["id"],
        "open": batch["closed"] is None,
        "state_file": batch["state_file"],
        "package_branch": batch["package_branch"],
        "budget": batch["budget"],
        "spent": spent(batch),
        "over_budget": over_budget(batch),
    }
    value.update(check)
    if batch["quality"]:
        value["quality"] = leva_summary(batch, check["package_pr"])
    if batch["closed"] is not None:
        value["carried"] = batch["closed"].get("carried") or []
        value["carried_messages"] = batch["closed"].get("carried_messages") or []
    return value


def budget_line(value):
    used = value["spent"]
    parts = ["%s spent %s of %s" % (key, used.get(key), value["budget"].get(key))
             for key in value["over_budget"]]
    return "batch %s over budget: %s" % (value["id"], "; ".join(parts))


def summary_lines(value):
    """The text lines of `status` and `next` for one batch."""
    state = "open" if value["open"] else "closed"
    lines = ["batch %s (%s): %d/%d items with verdict; living state: %s" % (
        value["id"], state, value["with_verdict"], len(value["items"]),
        value["state_file"] or "-")]
    if value.get("quality"):
        lines.append(debt_line(value["quality"]))
    if value["over_budget"]:
        lines.append(budget_line(value))
    if value["open"]:
        lines.append("batch %s can close: %s" % (
            value["id"], "yes" if value["can_close"] else "no (%s)" % "; ".join(value["reasons"])))
    elif value.get("carried"):
        lines.append("carried to the next batch: " + ", ".join(value["carried"]))
    return lines


def _cache_path(slug, ws_id):
    return local_folder(slug, ws_id) / PR_CACHE


def cached_pr_fact(slug, ws_id, batch):
    """The package PR fact the last `gh` reader stored for this batch and branch."""
    try:
        value = json.loads(_cache_path(slug, ws_id).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(value, dict):
        return None
    if value.get("batch") != batch["id"] or value.get("branch") != batch["package_branch"]:
        return None
    fact = value.get("fact")
    return fact if isinstance(fact, dict) else None


def refresh_pr_fact(slug, ws_id, home, batch):
    """Ask `gh` for the package PR of an open batch and cache the answer locally."""
    branch = batch.get("package_branch")
    if not branch:
        return None
    if batch["closed"] is not None:
        return cached_pr_fact(slug, ws_id, batch)
    fact = pull_request_fact(home, branch)
    if batch["quality"]:
        fact = add_package_facts(fact, home, branch)
    path = _cache_path(slug, ws_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    record = {"batch": batch["id"], "branch": branch, "fact": fact, "at": now().isoformat()}
    path.write_text(json.dumps(record, ensure_ascii=False) + "\n", encoding="utf-8")
    return fact


def batch_value(target, read, items, refresh=False):
    """The `batch` value of the open batch, else of the last one; None without batches.

    `target` is `(slug, ws_id, home)` and `read` is what `read_events` returned:
    the events and the names it skipped. `refresh` lets a command ask `gh` for
    the package PR; the hooks pass False and read the cached fact.
    """
    slug, ws_id, home = target
    events, skipped = read
    batch = last_batch(events)
    if batch is None:
        return None
    reader = refresh_pr_fact if refresh else (lambda s, w, _h, b: cached_pr_fact(s, w, b))
    pr_fact = reader(slug, ws_id, home, batch)
    loaded = (items, events, read_runs(slug, ws_id), workstream_folder(home, ws_id))
    return summary(batch, batch_check(batch, loaded, pr_fact, unreadable=skipped))

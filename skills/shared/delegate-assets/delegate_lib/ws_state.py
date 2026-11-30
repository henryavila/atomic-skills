"""Item states computed from committed events and from facts of this machine.

The card rules are a data table: `CARD_ORDER` names the states in the order
they are tried. Everything that is not an event (git, `runs.jsonl`, the clock)
is read here and never written.
"""
import datetime as dt
import re
import subprocess
from pathlib import Path
from typing import Dict, Set

from delegate_lib.core import git, local_machine, now
from delegate_lib.slots import process_identity
from delegate_lib.ws_store import read_inbox, read_runs, workstream_folder

CLOSED_STATES = frozenset({"clean", "dropped", "answered", "closed", "triaged"})
OUTCOME_STATES = {"reviewed": "passed", "fixed": "passed"}
CARD_ORDER = ("dropped", "clean", "integrated", "ci", "outcome", "running",
              "interrupted", "running_elsewhere", "written", "draft")
ACTIVE_RUN_STATES = frozenset({"running", "running_elsewhere"})
TOKEN_CHAR = "A-Za-z0-9_-"


def event_data(event):
    data = event.get("data")
    return data if isinstance(data, dict) else {}


def has_item_event(events, kind, item_id):
    return any(event.get("type") == kind and event_data(event).get("item") == item_id
               for event in events)


def triaged_ids(events):
    """Every message or inbox item id named by a `triaged` event."""
    found: Set[str] = set()
    for event in events:
        if event.get("type") != "triaged":
            continue
        ids = event_data(event).get("ids")
        if isinstance(ids, list):
            found.update(str(value) for value in ids)
    return found


def creation_times(events):
    """The `at` of each item's `item_created` event, for the oldest-first order."""
    times = {}
    for event in events:
        if event.get("type") != "item_created":
            continue
        item = event_data(event).get("item")
        if isinstance(item, dict) and item.get("id"):
            times[item["id"]] = event.get("at") or ""
    return times


def _git_ok(cwd, *args):
    try:
        result = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    except OSError:
        return False
    return result.returncode == 0


def worktree_path(home, raw):
    """The item's worktree as a path; a relative one is under the home worktree."""
    path = Path(str(raw))
    if not path.is_absolute():
        path = Path(home) / path
    return path


def _path_exists(home, raw):
    return bool(raw) and worktree_path(home, raw).exists()


def branch_exists(home, branch):
    if not branch:
        return False
    return bool(git(str(home), "rev-parse", "--verify", "refs/heads/" + str(branch)))


def _subject_has_id(home, ref, item_id):
    if not ref or not item_id:
        return False
    log = git(str(home), "log", str(ref), "--format=%s")
    if not log:
        return False
    pattern = re.compile(r"(?<![%s])%s(?![%s])" % (TOKEN_CHAR, re.escape(item_id), TOKEN_CHAR))
    return any(pattern.search(line) for line in log.splitlines())


def is_integrated(home, item, integration_ref):
    """The branch tip is on the integration ref, or a commit subject names the item."""
    branch = item.get("branch")
    if branch and integration_ref and _git_ok(home, "merge-base", "--is-ancestor",
                                              str(branch), str(integration_ref)):
        return True
    return _subject_has_id(home, integration_ref, item.get("id"))


def last_run(runs, item_id):
    """The last `run_started` or `run_ended` of `item_id`, in log order."""
    last = None
    for run in runs:
        if run.get("item") == item_id and run.get("event") in ("run_started", "run_ended"):
            last = run
    return last


def _run_state(run):
    machine = run.get("machine")
    if machine and machine != local_machine():
        return "running_elsewhere"
    pid = run.get("pid")
    recorded = run.get("process_start")
    if isinstance(pid, int) and recorded and process_identity(pid) == recorded:
        return "running"
    return "interrupted"


def _card_state(item, events, ctx, state_of):
    item_id = item.get("id")
    if has_item_event(events, "item_dropped", item_id):
        return "dropped"
    last = last_run(ctx.get("runs") or [], item_id)
    # An unfinished run is a fact of this machine even when the branch is still
    # at the integration ref: a runner that died left a trace and must be
    # resumed, not read as integrated work.
    if last and last.get("event") == "run_started":
        return _run_state(last)
    integrated = is_integrated(ctx["home"], item, ctx.get("integration_ref"))
    if integrated and not _path_exists(ctx["home"], item.get("worktree")) \
            and not branch_exists(ctx["home"], item.get("branch")):
        return "clean"
    if integrated:
        return "integrated"
    if (ctx.get("pr_facts") or {}).get(item_id):
        return "ci"
    if last:
        outcome = str(last.get("outcome") or "unknown")
        return OUTCOME_STATES.get(outcome, outcome)
    if (workstream_folder(ctx["home"], ctx["ws_id"]) / "cards" / ("%s.md" % item_id)).is_file():
        return "written"
    return "draft"


def _decision_state(item, events, ctx, state_of):
    return "answered" if has_item_event(events, "decided", item.get("id")) else "open"


def _wait_state(item, events, ctx, state_of):
    if has_item_event(events, "item_closed", item.get("id")):
        return "closed"
    raw_date = item.get("until_date")
    if raw_date:
        try:
            due_date = dt.date.fromisoformat(str(raw_date))
        except ValueError:
            return "waiting"
        return "due" if due_date <= now().date() else "waiting"
    until_item = item.get("until_item")
    if until_item:
        return "due" if state_of(str(until_item)) in CLOSED_STATES else "waiting"
    return "waiting"


def _operator_state(item, events, ctx, state_of):
    return "closed" if has_item_event(events, "item_closed", item.get("id")) else "open"


def _inbox_state(item, events, ctx, state_of):
    return "triaged" if item.get("id") in ctx["triaged"] else "untriaged"


STATE_RULES = {
    "card": _card_state,
    "decision": _decision_state,
    "wait": _wait_state,
    "operator_task": _operator_state,
    "inbox": _inbox_state,
}


def open_deps(item, states, by_id):
    """The dependencies of `item` that are still open, in the item's order."""
    found = []
    for dep in item.get("deps") or []:
        dep_state = states.get(dep)
        if dep_state in CLOSED_STATES:
            continue
        dep_item = by_id.get(dep)
        if dep_item and dep_item.get("type") == "card" and dep_state == "integrated":
            continue
        found.append(dep)
    return found


def _blocked(item, states, by_id):
    return bool(open_deps(item, states, by_id))


def compute_states(definition, items, events, ctx, pr_facts=None):
    """Every item's derived state and whether a card is blocked, keyed by item id."""
    context = dict(ctx)
    context["integration_ref"] = definition.get("integration_ref")
    context["triaged"] = triaged_ids(events)
    context["pr_facts"] = pr_facts or {}
    by_id = {item["id"]: item for item in items if item.get("id")}
    memo: Dict[str, str] = {}

    def state_of(item_id):
        if item_id in memo:
            return memo[item_id]
        item = by_id.get(item_id)
        if item is None:
            return "unknown"
        memo[item_id] = "waiting"  # cycle guard; a wait that points back is not due
        if has_item_event(events, "item_dropped", item_id):
            state = "dropped"
        else:
            rule = STATE_RULES.get(item.get("type"))
            state = rule(item, events, context, state_of) if rule else "open"
        memo[item_id] = state
        return state

    states = {item_id: state_of(item_id) for item_id in by_id}
    facts = context["pr_facts"]
    return {
        item_id: _state_info(item_id, state, facts,
                             _blocked(by_id[item_id], states, by_id))
        for item_id, state in states.items()
    }


def _state_info(item_id, state, pr_facts, blocked):
    info = {"state": state, "blocked": blocked}
    fact = pr_facts.get(item_id) if state == "ci" else None
    if fact:
        info["ci"] = fact.get("ci")
        info["url"] = fact.get("url")
        if fact.get("number") is not None:
            info["number"] = fact["number"]
    return info


def untriaged_messages(inbox, events):
    """Inbox messages no `triaged` event names, in file order."""
    triaged = triaged_ids(events)
    return [message for message in inbox
            if message.get("id") and str(message["id"]) not in triaged]


def committed_state(item, events, folder):
    """The state STATUS.md may show: committed events and attached files only."""
    item_id = item.get("id")
    if has_item_event(events, "item_dropped", item_id):
        return "dropped"
    kind = item.get("type")
    if kind == "card":
        return "written" if (Path(folder) / "cards" / ("%s.md" % item_id)).is_file() else "draft"
    if kind == "decision":
        return "answered" if has_item_event(events, "decided", item_id) else "open"
    if kind == "wait":
        return "closed" if has_item_event(events, "item_closed", item_id) else "waiting"
    if kind == "operator_task":
        return "closed" if has_item_event(events, "item_closed", item_id) else "open"
    if kind == "inbox":
        return "triaged" if item_id in triaged_ids(events) else "untriaged"
    return "open"


def load_facts(slug, home, ws_id):
    """The local reads a command needs, grouped so callers pass one value."""
    return {"home": Path(home), "ws_id": ws_id,
            "runs": read_runs(slug, ws_id), "inbox": read_inbox(slug, ws_id)}

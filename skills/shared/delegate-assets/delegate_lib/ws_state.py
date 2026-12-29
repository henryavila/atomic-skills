"""Item states computed from committed events and from facts of this machine.

The card rules are a data table: `CARD_ORDER` names the states in the order
they are tried. Everything that is not an event (git, `runs.jsonl`, the clock)
is read here and never written.
"""
import datetime as dt
import json
import subprocess
from pathlib import Path
from typing import Dict, Set

from delegate_lib.card_match import card_matches
from delegate_lib.core import git, local_machine, now
from delegate_lib.slots import process_identity
from delegate_lib.orchestrator import is_orchestrator
from delegate_lib.ws_store import read_inbox, read_runs, workstream_folder

CLOSED_STATES = frozenset({"clean", "dropped", "answered", "closed", "triaged"})
CLOSED_CARD_STATES = frozenset({"clean", "dropped", "integrated"})
OUTCOME_STATES = {"reviewed": "passed", "fixed": "passed"}
CARD_ORDER = ("dropped", "clean", "integrated", "ci", "outcome", "running",
              "interrupted", "running_elsewhere", "written", "draft")
ACTIVE_RUN_STATES = frozenset({"running", "running_elsewhere"})
MAP_PATH = ".atomic-skills/marcos.json"
MAP_UNREADABLE = "milestone map unreadable"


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
    return any(card_matches({"id": item_id}, line) for line in log.splitlines())


def _branch_integrated(home, item, integration_ref):
    branch = item.get("branch")
    return bool(branch and integration_ref and _git_ok(
        home, "merge-base", "--is-ancestor", str(branch), str(integration_ref)))


def _map_raw(home, ref):
    if not ref:
        return None
    return git(str(home), "show", "%s:%s" % (ref, MAP_PATH)) or None


def parse_map(raw):
    """The card index of the map, or None when it is not valid JSON or shape."""
    if raw is None:
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    milestones = data.get("milestones") if isinstance(data, dict) else None
    if not isinstance(milestones, list):
        return None
    index = {}
    for milestone in milestones:
        if not isinstance(milestone, dict) or not isinstance(milestone.get("cards"), list):
            continue
        milestone_id = milestone.get("id")
        for card in milestone["cards"]:
            if isinstance(card, dict) and isinstance(card.get("id"), str):
                index[card["id"]] = {"milestone": milestone_id, "card": card}
    return index


def read_map(home, ref):
    """The map's card index at `ref`, or None when it cannot be read."""
    return parse_map(_map_raw(home, ref))


def subjects_of(home, ref):
    """Every commit subject of the integration ref, in git's order."""
    if not ref:
        return []
    text = git(str(home), "log", str(ref), "--format=%s")
    return [line for line in text.splitlines() if line.strip()] if text else []


def load_milestone(home, ref):
    """The map index and the integration subjects, read once for a command."""
    return read_map(home, ref), subjects_of(home, ref)


def milestone_entry(item, index):
    """The map entry of a linked card, and the reason it is unusable."""
    card_id = item.get("milestone_card")
    if not card_id:
        return None, None
    if index is None:
        return None, MAP_UNREADABLE
    entry = index.get(card_id)
    if entry is None:
        return None, "milestone card %s not in the map" % card_id
    return entry, None


def _evidence(value):
    return isinstance(value, str) and value.strip() != ""


def card_integrated(entry, subjects):
    """`done`/`validated`, or a subject the map card's id or `match` names."""
    card = entry["card"]
    if _evidence(card.get("done")) or _evidence(card.get("validated")):
        return True
    return any(card_matches(card, subject) for subject in subjects)


def open_map_deps(entry, index, subjects):
    """The map dependencies still without integration, in the card's order."""
    found = []
    for dep in entry["card"].get("deps") or []:
        if not isinstance(dep, str):
            continue
        dep_entry = index.get(dep) if index else None
        if dep_entry is None or not card_integrated(dep_entry, subjects):
            found.append(dep)
    return found


def milestone_of(item, index):
    """The milestone id that holds the item's map card, or None."""
    entry, problem = milestone_entry(item, index)
    return entry["milestone"] if entry and not problem else None


def milestone_add_refusal(a, definition, home):
    """The one-line reason `workstream add` must refuse this card, or None."""
    if getattr(a, "item_type", None) != "card" or not getattr(a, "milestone_card", None):
        return None
    if getattr(a, "deps", None):
        return "--deps cannot be given with --milestone-card: the dependencies come from the map"
    index = read_map(home, definition.get("integration_ref"))
    if index is None:
        return MAP_UNREADABLE
    if a.milestone_card not in index:
        return "milestone card %s not in the map" % a.milestone_card
    return None


def is_integrated(home, item, integration_ref, milestone_map=None, subjects=None):
    """The branch tip, or the map card's evidence and subjects, integrated it."""
    if item.get("milestone_card"):
        entry, problem = milestone_entry(item, milestone_map)
        if problem:
            return False
        return _branch_integrated(home, item, integration_ref) \
            or card_integrated(entry, subjects or [])
    return _branch_integrated(home, item, integration_ref) \
        or _subject_has_id(home, integration_ref, item.get("id"))


def last_run(runs, item_id):
    """The last `run_started` or `run_ended` of `item_id`, in log order."""
    last = None
    for run in runs:
        if run.get("item") == item_id and run.get("event") in ("run_started", "run_ended"):
            last = run
    return last


def run_state(run):
    machine = run.get("machine")
    if machine and machine != local_machine():
        return "running_elsewhere"
    pid = run.get("pid")
    recorded = run.get("process_start")
    if isinstance(pid, int) and recorded and process_identity(pid) == recorded:
        return "running"
    return "interrupted"


def _was_cleaned(events, item_id):
    """Whether `advance` proved the branch integrated and then deleted it.

    With the branch gone, only a commit subject naming the card could still
    prove the integration, and an executor writes its own subjects.
    """
    return any(event.get("type") == "advanced" and event_data(event).get("item") == item_id
               and event_data(event).get("step") == "cleaned" for event in events)


def _card_state(item, events, ctx, state_of):
    item_id = item.get("id")
    if has_item_event(events, "item_dropped", item_id):
        return "dropped"
    last = last_run(ctx.get("runs") or [], item_id)
    # An unfinished run is a fact of this machine even when the branch is still
    # at the integration ref: a runner that died left a trace and must be
    # resumed, not read as integrated work.
    if last and last.get("event") == "run_started":
        return run_state(last)
    # The orchestrator writes in a branch cut at the integration ref: before the
    # first run, "nothing ahead of it" means not started, not integrated.
    unstarted = last is None and is_orchestrator(item.get("route"))
    integrated = not unstarted and is_integrated(
        ctx["home"], item, ctx.get("integration_ref"),
        ctx.get("milestone_map"), ctx.get("subjects"))
    if (integrated or _was_cleaned(events, item_id)) \
            and not _path_exists(ctx["home"], item.get("worktree")) \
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
    """The dependencies of `item` that are still open, in the item's order.

    A computed state carries its open dependencies; the raw state strings do
    not, so this falls back to the item's own `deps` there.
    """
    stored = states.get(item.get("id"))
    if isinstance(stored, dict) and "open_deps" in stored:
        return list(stored["open_deps"])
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


def _deps_info(item, states, by_id, ctx):
    """The open dependencies, and the map milestone or problem of a linked card."""
    if not item.get("milestone_card"):
        return {"open": open_deps(item, states, by_id)}
    if states.get(item.get("id")) in CLOSED_CARD_STATES:
        return {"open": []}
    entry, problem = milestone_entry(item, ctx.get("milestone_map"))
    if problem:
        return {"open": [], "problem": problem}
    index = ctx.get("milestone_map") or {}
    return {
        "open": open_map_deps(entry, index, ctx.get("subjects") or []),
        "milestone": milestone_of(item, index),
    }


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
                             _deps_info(by_id[item_id], states, by_id, context))
        for item_id, state in states.items()
    }


def _state_info(item_id, state, pr_facts, deps):
    open_ids = deps.get("open") or []
    problem = deps.get("problem")
    info = {
        "state": state,
        "blocked": bool(open_ids) or problem is not None,
        "open_deps": list(open_ids),
    }
    if problem:
        info["blocked_reason"] = problem
    if "milestone" in deps:
        info["milestone"] = deps["milestone"]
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

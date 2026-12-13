"""The one next action, the cards that may start in parallel and the operator batch.

The order is a data table: triage first, then a card that can advance or a due
wait, then a card ready to start. Within a level, creation order wins.
"""
from delegate_lib.ws_approval import covers, latest_approval, normalize_profiles
from delegate_lib.ws_limits import blocked_cards, delegate_path, free_slots
from delegate_lib.ws_state import (
    ACTIVE_RUN_STATES, CLOSED_STATES, creation_times, triaged_ids,
)

CARD_ACTION_TEXT = {
    "interrupted": "inspect the worktree and resume",
    "gate_failed": "the gate failed: fix it and run the pipeline again",
    "executor_failed": "the executor failed: inspect the run and run the pipeline again",
    "no_changes": "the executor changed nothing: inspect the card and run the pipeline again",
    "open_majors": "the review left major findings: fix them and run the pipeline again",
    "no_reviewer": "no reviewer was available: run the pipeline again when one is",
    "review_pending": "the review is pending: wait for it and record the verdict",
    "paused": "the run is paused: resume it with `delegate.py resume`",
}
ADVANCE_STATES = frozenset(CARD_ACTION_TEXT) | frozenset({"passed", "integrated"})
MERGE_ON_GREEN = "merge_on_green_ci"
REMOVE_INTEGRATED = "remove_integrated_worktree"
ALL_CLOSED = "all items closed: run workstream close"


def policy(definition):
    value = definition.get("policy")
    return value if isinstance(value, dict) else {}


def agent_does(definition):
    values = policy(definition).get("agent_does")
    return values if isinstance(values, list) else []


def push_always(definition):
    return policy(definition).get("push") == "always"


def _oldest_ids(events, items, inbox, states):
    """Untriaged message and inbox-item ids, oldest first.

    An inbox item closed by any event, such as `item_dropped`, is not untriaged.
    """
    triaged = triaged_ids(events)
    times = creation_times(events)
    entries = []
    for message in inbox:
        message_id = message.get("id")
        if message_id and str(message_id) not in triaged:
            entries.append((str(message.get("at") or ""), str(message_id)))
    for item in items:
        item_id = item.get("id")
        item_state = (states.get(item_id) or {}).get("state")
        if item.get("type") == "inbox" and item_state not in CLOSED_STATES:
            entries.append((str(times.get(item_id) or ""), str(item_id)))
    entries.sort(key=lambda pair: (pair[0], pair[1]))
    return [value for _, value in entries]


def _triage_action(ids):
    return {"item": ids[0], "actor": "agent", "kind": "triage",
            "text": "triage: " + ", ".join(ids), "command": None}


def _loose_action(loose):
    """One action for every open loose end, before the inbox level."""
    if not loose:
        return None
    listing = "; ".join("%s (%s)" % (entry["key"], entry["text"]) for entry in loose)
    return {"item": loose[0]["key"], "actor": "agent", "kind": "triage_loose",
            "text": "triage loose ends: " + listing, "command": None}


def _advance_command(delegate, ws_id, item_id):
    return "python3 %s workstream advance %s --workstream %s" % (
        delegate, item_id, ws_id)


def _integrated_action(item, definition, delegate, ws_id):
    item_id = item.get("id")
    text = "remove worktree %s and branch %s" % (
        item.get("worktree") or "", item.get("branch") or "")
    if REMOVE_INTEGRATED in agent_does(definition):
        return {"item": item_id, "actor": "agent", "kind": "integrated",
                "text": text, "command": _advance_command(delegate, ws_id, item_id)}
    return {"item": item_id, "actor": "operator", "kind": "integrated",
            "text": text, "command": None}


def _ci_action(item, info, definition, delegate, ws_id):
    """The action of one pull request fact, or None while the CI is running."""
    item_id = item.get("id")
    ci = info.get("ci")
    url = info.get("url") or ""
    advance = _advance_command(delegate, ws_id, item_id)
    if ci == "no_pr":
        if push_always(definition):
            return {"item": item_id, "actor": "agent", "kind": "ci_no_pr",
                    "text": "push branch %s and open the pull request" % (
                        item.get("branch") or ""),
                    "command": advance}
        return {"item": item_id, "actor": "operator", "kind": "ci_no_pr",
                "text": "push and open the pull request", "command": None}
    if ci == "ci_pending":
        return None
    if ci == "ci_failed":
        text = "fix the failing checks" + (": " + url if url else "")
        return {"item": item_id, "actor": "agent", "kind": "ci_failed",
                "text": text, "command": None}
    if ci == "ci_green":
        if MERGE_ON_GREEN in agent_does(definition):
            return {"item": item_id, "actor": "agent", "kind": "ci_green",
                    "text": "merge the pull request" + (" " + url if url else ""),
                    "command": advance}
        return {"item": item_id, "actor": "operator", "kind": "ci_green",
                "text": "merge", "command": None}
    if ci == "merged":
        return {"item": item_id, "actor": "operator", "kind": "ci_merged",
                "text": "the pull request is merged: fetch and clean up"
                        + (" " + url if url else ""),
                "command": None}
    if ci == "closed":
        return {"item": item_id, "actor": "operator", "kind": "ci_closed",
                "text": "the pull request is closed" + (" " + url if url else ""),
                "command": None}
    return {"item": item_id, "actor": "operator", "kind": "ci_unknown",
            "text": "the pull request state is unknown", "command": None}


def _advance_action(item, state, definition, delegate, ws_id):
    item_id = item.get("id")
    branch = item.get("branch") or ""
    if state == "passed":
        text = "integrate branch %s (pull request and merge)" % branch
        command = None
    elif state == "integrated":
        return _integrated_action(item, definition, delegate, ws_id)
    else:
        text = CARD_ACTION_TEXT[state]
        command = None
    return {"item": item_id, "actor": "agent", "kind": state, "text": text,
            "command": command}


def _wait_action(item, delegate):
    text = "the wait is over: %s; close it with `workstream done`" % item.get("title")
    command = "python3 %s workstream done %s --note \"the wait is over\"" % (
        delegate, item.get("id"))
    return {"item": item.get("id"), "actor": "agent", "kind": "wait_due",
            "text": text, "command": command}


def _first_advance(items, states, definition, delegate, ws_id):
    for item in items:
        info = states.get(item.get("id")) or {}
        state = info.get("state")
        if item.get("type") == "card":
            if state == "ci":
                action = _ci_action(item, info, definition, delegate, ws_id)
                if action is not None:
                    return action
                continue
            if state in ADVANCE_STATES:
                return _advance_action(item, state, definition, delegate, ws_id)
        if item.get("type") == "wait" and state == "due":
            return _wait_action(item, delegate)
    return None


def _pipeline_action(item, ws_id):
    item_id = item.get("id")
    command = "python3 %s pipeline --workstream %s --item %s" % (
        delegate_path(), ws_id, item_id)
    return {"item": item_id, "actor": "agent", "kind": "pipeline",
            "text": "start %s" % item_id, "command": command}


def _needed_profiles(ready):
    """The executor and reviewer profiles of every ready card, without repeats."""
    profiles = []
    for item in ready:
        for profile in (normalize_profiles(item.get("route"))
                        + normalize_profiles(item.get("review_route"), review=True)):
            if profile not in profiles:
                profiles.append(profile)
    return profiles


def _approve_action(item, profiles):
    return {"item": item.get("id"), "actor": "operator", "kind": "approve_route",
            "text": "approve the route: " + ", ".join(profiles), "command": None}


def _draft_action(item):
    item_id = item.get("id")
    return {"item": item_id, "actor": "agent", "kind": "write_card",
            "text": "write the card of %s and attach it with `workstream card %s "
                    "--card PATH [--review-card PATH]`" % (item_id, item_id),
            "command": "python3 %s workstream card %s --card PATH" % (delegate_path(), item_id)}


def _parallel_candidates(pool, states, definition, ws_id, approval):
    """The actions after the first one, and the approval the ready cards still need.

    `pool` is `(items, inside)`: the slots and the file collisions count every
    item, and only the `inside` ones become actions.
    """
    items, inside = pool
    slots = free_slots(definition, items, states)
    file_blocked = {entry["item"] for entry in blocked_cards(items, states)}
    ready = [item for item in inside
             if not (states.get(item.get("id")) or {}).get("blocked")
             and (states.get(item.get("id")) or {}).get("state") == "written"
             and item.get("id") not in file_blocked]
    uncovered = [item for item in ready if not covers(item, approval)]
    actions = []
    for item in inside:
        info = states.get(item.get("id")) or {}
        if info.get("blocked"):
            continue
        state = info.get("state")
        if state == "written" and not uncovered:
            if slots <= 0 or item.get("id") in file_blocked:
                continue
            slots -= 1
            actions.append(_pipeline_action(item, ws_id))
        elif state == "draft":
            actions.append(_draft_action(item))
    if uncovered:
        return actions, _approve_action(uncovered[0], _needed_profiles(ready))
    return actions, None


def _operator_entries(items, states):
    entries = []
    for item in items:
        state = (states.get(item.get("id")) or {}).get("state")
        if item.get("type") == "decision" and state == "open":
            entries.append({"item": item.get("id"), "kind": "decision",
                            "title": item.get("title"),
                            "options": list(item.get("options") or []),
                            "recommendation": item.get("recommendation")})
        elif item.get("type") == "operator_task" and state == "open":
            entries.append({"item": item.get("id"), "kind": "operator_task",
                            "title": item.get("title"), "options": [],
                            "recommendation": None})
    return entries


def _idle_reason(items, states, operator):
    if operator:
        return "waiting for the operator: " + ", ".join(entry["item"] for entry in operator)
    open_ids = [item.get("id") for item in items
                if (states.get(item.get("id")) or {}).get("state") not in CLOSED_STATES]
    if not open_ids:
        return ALL_CLOSED
    active = [value for value in open_ids
              if (states.get(value) or {}).get("state") in ACTIVE_RUN_STATES]
    if active:
        return "waiting for a running card: " + ", ".join(active)
    pending_ci = [value for value in open_ids
                  if (states.get(value) or {}).get("state") == "ci"
                  and (states.get(value) or {}).get("ci") == "ci_pending"]
    if pending_ci:
        return "CI is running: " + ", ".join(pending_ci)
    return "no action for the agent: " + ", ".join(open_ids)


def _first_action(definition, inside, states, ctx):
    """Loose ends, then triage, then a card to advance; only the first two when unscoped."""
    if ctx.get("scope") is None:
        action = _loose_action(ctx.get("loose_ends") or [])
        if action is not None:
            return action
        triage_ids = _oldest_ids(ctx["events"], inside, ctx["inbox"], states)
        if triage_ids:
            return _triage_action(triage_ids)
    return _first_advance(inside, states, definition, delegate_path(), ctx["ws_id"])


def _answer(definition, pool, states, ctx):
    items, inside = pool
    approval = latest_approval(ctx["events"])
    parallel, approve = _parallel_candidates(pool, states, definition, ctx["ws_id"], approval)
    action = _first_action(definition, inside, states, ctx)
    if action is None and approve:
        action = approve
    elif action is None and parallel:
        action = parallel.pop(0)
    operator = _operator_entries(items, states)
    idle = None if action is not None else _idle_reason(inside, states, operator)
    return {"action": action, "parallel": parallel,
            "blocked": blocked_cards(items, states),
            "operator": operator, "idle": idle}


def next_result(definition, items, states, ctx):
    """The fixed-order answer of `workstream next`.

    With `ctx["scope"]` (the item ids of the open batch) the action and the
    parallel cards come only from those items; what the whole workstream would
    recommend for an item outside it is listed under `outside`, as information.
    """
    full = _answer(definition, (items, items), states, ctx)
    scope = ctx.get("scope")
    if scope is None:
        return full
    inside = [item for item in items if item.get("id") in scope]
    result = _answer(definition, (items, inside), states, ctx)
    if result["idle"] == ALL_CLOSED:
        result["idle"] = "all items of the batch closed: run workstream batch close"
    result["outside"] = [entry for entry in [full["action"]] + full["parallel"]
                         if entry is not None and entry.get("item") not in scope]
    return result

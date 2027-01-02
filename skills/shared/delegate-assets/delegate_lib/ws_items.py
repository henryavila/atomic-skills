"""The workstream definition folded from its events, and the rules an item must pass.

The type table is the only place that knows which option belongs to which item
type, which of them are required and which of them are repeated. Validation and
item building both walk that table, so a new type is one entry, not a branch.
"""
import datetime as dt
import re
from pathlib import Path
from typing import Any, Dict, List

from delegate_lib.config import ORCHESTRATOR
from delegate_lib.review_routes import route_profiles

ITEM_ID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")
DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")

ITEM_TYPES: Dict[str, Dict[str, Any]] = {
    "card": {
        "required": ("role", "route", "review_route", "gate", "branch", "worktree"),
        "allowed": ("role", "route", "review_route", "gate", "card", "review_card",
                    "branch", "worktree", "files", "milestone_card"),
        "fields": (("role", "role"), ("route", "route"), ("review_route", "review_route"),
                   ("gate", "gate"), ("card", "card"), ("review_card", "review_card"),
                   ("branch", "branch"), ("worktree", "worktree"), ("files", "files"),
                   ("milestone_card", "milestone_card")),
        "choices": {"role": ("implement", "fix", "mechanical", "test")},
    },
    "decision": {
        "required": ("recommendation",),
        "allowed": ("option", "recommendation", "every_round"),
        "fields": (("option", "options"), ("recommendation", "recommendation"),
                   ("every_round", "every_round")),
        "at_least": {"option": 2},
    },
    "wait": {
        "required": (),
        "allowed": ("until_date", "until_item", "condition"),
        "fields": (("until_date", "until_date"), ("until_item", "until_item"),
                   ("condition", "condition")),
        "exactly_one": ("until_date", "until_item", "condition"),
        "dates": ("until_date",),
    },
    "operator_task": {
        "required": (),
        "allowed": (),
        "fields": (),
    },
    "inbox": {
        "required": ("text",),
        "allowed": ("text",),
        "fields": (("text", "text"),),
    },
}

# What `edit` may change in a decision; its id, type and history stay.
DECISION_FIELDS = ("title", "options", "recommendation")
# What `workstream card` may change in a card before it is delivered.
CARD_FIELDS = ("files", "deps", "gate")
# The steps the policy may let the agent do without asking.
AGENT_DOES = ("merge_on_green_ci", "remove_integrated_worktree")
DEFINITION_FIELDS = ("goal", "done_when", "integration_ref", "policy")
ALL_OPTION_DESTS = frozenset(
    dest for table in ITEM_TYPES.values()
    for dest in (table["allowed"] + table["required"] + tuple(table.get("at_least", {})))
)


def flag_name(dest):
    return "--" + dest.replace("_", "-")


def parse_deps(raw):
    if not raw:
        return []
    return [part.strip() for part in raw.split(",") if part.strip()]


def provided_fields(a):
    """Option names the caller actually typed, judged by the parser's sentinels."""
    provided = set()
    for dest in ALL_OPTION_DESTS:
        value = getattr(a, dest, None)
        if value is None or value is False:
            continue
        provided.add(dest)
    return provided


def _change_item(items, data):
    """Apply one `item_changed` to a copy, so the created event stays as it was."""
    changes = data.get("changes")
    if not isinstance(changes, dict):
        return
    for index, item in enumerate(items):
        if item.get("id") == data.get("item"):
            fields = CARD_FIELDS if item.get("type") == "card" else DECISION_FIELDS
            items[index] = {**item, **{key: changes[key] for key in fields if key in changes}}


def _change_policy(definition, data):
    if isinstance(data.get("policy"), dict):
        current = definition.get("policy")
        definition["policy"] = {**(current if isinstance(current, dict) else {}), **data["policy"]}


def fold_events(events):
    """The workstream definition and its items in creation order."""
    definition = {key: None for key in DEFINITION_FIELDS}
    items = []
    for event in events:
        kind = event.get("type")
        data = event.get("data") if isinstance(event.get("data"), dict) else {}
        if kind == "workstream_created":
            for key in DEFINITION_FIELDS:
                definition[key] = data.get(key)
        elif kind == "item_created":
            item = data.get("item")
            if isinstance(item, dict) and item.get("id"):
                items.append(item)
        elif kind == "item_changed":
            _change_item(items, data)
        elif kind == "policy_changed":
            _change_policy(definition, data)
    return definition, items


def _option_problems(item_type, table, a, provided):
    problems = []
    for dest in table["required"]:
        if dest not in provided:
            problems.append("missing required option %s" % flag_name(dest))
    allowed = set(table["allowed"])
    for dest in sorted(provided - allowed - {"deps"}):
        problems.append("option %s does not belong to type %s" % (flag_name(dest), item_type))
    chosen = [dest for dest in table.get("exactly_one", ()) if dest in provided]
    if table.get("exactly_one") and len(chosen) != 1:
        names = ", ".join(flag_name(dest) for dest in table["exactly_one"])
        problems.append("type %s needs exactly one of %s" % (item_type, names))
    for dest, minimum in table.get("at_least", {}).items():
        values = getattr(a, dest, None) or []
        if len(values) < minimum:
            problems.append("option %s needs at least %d values" % (flag_name(dest), minimum))
    for dest, choices in table.get("choices", {}).items():
        value = getattr(a, dest, None)
        if value is not None and value not in choices:
            problems.append("%s must be one of %s" % (flag_name(dest), ", ".join(choices)))
    for dest in table.get("dates", ()):
        value = getattr(a, dest, None)
        if value is not None and not _is_date(value):
            problems.append("%s must be a date as YYYY-MM-DD" % flag_name(dest))
    return problems


def _is_date(value):
    if not DATE_RE.fullmatch(value):
        return False
    try:
        dt.date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _common_problems(item_id, existing_ids):
    problems = []
    if not ITEM_ID_RE.fullmatch(item_id or ""):
        problems.append("invalid item id: use 1 to 64 letters, digits, dots, underscores or hyphens")
    if item_id in existing_ids:
        problems.append('item id "%s" is already used in this workstream' % item_id)
    return problems


def dependency_problems(item_id, deps, items):
    problems = []
    known = {item.get("id") for item in items if item.get("id")}
    for dep in deps:
        if dep not in known:
            problems.append('dependency "%s" names no item in this workstream' % dep)
    graph = {item["id"]: list(item.get("deps") or []) for item in items if item.get("id")}
    graph[item_id] = list(deps)
    cycle = _find_cycle(graph)
    if cycle:
        problems.append("dependency cycle: " + " -> ".join(cycle))
    return problems


def _find_cycle(graph):
    state: Dict[str, int] = {}
    stack: List[str] = []

    def visit(node):
        mark = state.get(node)
        if mark == 1:
            return stack[stack.index(node):] + [node]
        if mark == 2:
            return None
        state[node] = 1
        stack.append(node)
        for dep in graph.get(node, ()):
            found = visit(dep)
            if found:
                return found
        stack.pop()
        state[node] = 2
        return None

    for node in list(graph):
        found = visit(node)
        if found:
            return found
    return None


def _until_problems(a, items):
    raw = getattr(a, "until_item", None)
    if not raw:
        return []
    known = {item.get("id") for item in items if item.get("id")}
    if raw in known:
        return []
    return ['until item "%s" names no item in this workstream' % raw]


def _card_file_problems(a):
    problems = []
    for dest, label in (("card", "card"), ("review_card", "review card")):
        raw = getattr(a, dest, None)
        if raw and not Path(raw).is_file():
            problems.append("%s file not found: %s" % (label, raw))
    return problems


def _card_route_problems(a):
    route = set(route_profiles(getattr(a, "route", None)))
    if ORCHESTRATOR in route and len(route) > 1:
        return ["%s goes alone in a route: %s" % (ORCHESTRATOR, a.route)]
    return []


def item_problems(a, item_type, items):
    """Every reason the item cannot be added; empty when it can."""
    table = ITEM_TYPES.get(item_type)
    if table is None:
        return ["unknown item type: %s" % item_type]
    provided = provided_fields(a)
    existing_ids = {item.get("id") for item in items if item.get("id")}
    problems = _common_problems(a.id, existing_ids)
    problems.extend(_option_problems(item_type, table, a, provided))
    problems.extend(dependency_problems(a.id, parse_deps(a.deps), items))
    if item_type == "wait":
        problems.extend(_until_problems(a, items))
    if item_type == "card":
        problems.extend(_card_file_problems(a))
        problems.extend(_card_route_problems(a))
    return problems


def build_item(a, item_type):
    table = ITEM_TYPES[item_type]
    item = {
        "id": a.id,
        "type": item_type,
        "title": a.title,
        "origin": a.origin,
        "deps": parse_deps(a.deps),
    }
    for dest, key in table["fields"]:
        value = getattr(a, dest, None)
        if value is None or value is False:
            continue
        if isinstance(value, list) and not value:
            continue
        item[key] = value
    return item

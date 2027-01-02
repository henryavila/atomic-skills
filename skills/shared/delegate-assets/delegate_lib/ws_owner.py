"""Workstream commands that change what the owner already set: `policy set` and `edit`."""
from delegate_lib.core import usage_error
from delegate_lib.ws_approval import message_sha256, message_text
from delegate_lib.ws_cli import (
    consume_message, load_workstream, open_decision, writes_open_workstream,
)
from delegate_lib.ws_items import AGENT_DOES, DECISION_FIELDS
from delegate_lib.ws_next import policy as policy_of
from delegate_lib.ws_quality import detect, plan_route
from delegate_lib.ws_render import write_status_file
from delegate_lib.ws_store import write_event, write_events


def _named_policy(a):
    """The policy keys this command line names, with their new values."""
    if a.max_parallel is not None and a.max_parallel < 1:
        usage_error("--max-parallel must be an integer of at least 1")
    named = {}
    if a.max_parallel is not None:
        named["max_parallel"] = a.max_parallel
    if a.push is not None:
        named["push"] = a.push
    if a.store_messages is not None:
        named["store_messages"] = a.store_messages == "true"
    if a.no_agent_does:
        named["agent_does"] = []
    elif a.agent_does:
        named["agent_does"] = sorted(set(a.agent_does))
    if a.gate_setup is not None:
        named["gate_setup"] = a.gate_setup.strip() or None
    return named


def _named_checks(a, current, home):
    """The plan review and quality gate keys; a required plan review always has its route."""
    named = {}
    if a.plan_review is not None:
        named["plan_review"] = a.plan_review
    if a.plan_review_route or (a.plan_review == "required" and not current.get("plan_review_route")):
        named["plan_review_route"] = plan_route(a.plan_review_route, home)
    if a.quality_gate is not None:
        named["quality_gate"] = detect(home, a.quality_gate)
    return named


def _shown(value):
    if isinstance(value, dict):
        return value.get("command") or value.get("state")
    return ",".join(value) or "none" if isinstance(value, list) else value


@writes_open_workstream
def cmd_policy_set(a, slug, ws_id, home):
    """Change the named policy keys with the operator's captured yes.

    The policy says what the agent does alone (push, merge) and whether the
    operator's words are committed, so it takes a message as `approve` does.
    """
    events, _, definition, _, _ = load_workstream(slug, home, ws_id)
    current = policy_of(definition)
    named = {**_named_policy(a), **_named_checks(a, current, home)}
    changes = {key: value for key, value in named.items()
               if key not in current or current[key] != value}
    if not changes:
        usage_error("nothing to change: name a policy key with a value it does not have yet")
    message = consume_message(slug, ws_id, events, a.message)
    data = {"policy": changes, "message": {"id": a.message, "sha256": message_sha256(message)}}
    # The policy in force when the operator spoke decides whether the words are kept.
    if current.get("store_messages"):
        data["text"] = message_text(message)
    write_events(home, ws_id, [
        ("policy_changed", data),
        ("triaged", {"ids": [a.message], "to": {"policy": sorted(changes)}}),
    ], write_status_file)
    print("policy changed: " + ", ".join(
        "%s=%s" % (key, _shown(value)) for key, value in sorted(changes.items())))


def _named_fields(a):
    named = {"title": a.title, "options": a.option, "recommendation": a.recommendation}
    named = {key: value for key, value in named.items() if value is not None}
    for key, value in named.items():
        if any(not text.strip() for text in (value if isinstance(value, list) else [value])):
            usage_error("%s must not be empty" % key)
    if len(named.get("options", ("", ""))) < 2:
        usage_error("option --option needs at least 2 values")
    return named


@writes_open_workstream
def cmd_edit(a, slug, ws_id, home):
    """Change the question, options or recommendation of a decision nobody answered yet."""
    _, _, _, items, states = load_workstream(slug, home, ws_id)
    item = open_decision(items, states, a.decision)
    changes = {key: value for key, value in _named_fields(a).items() if item.get(key) != value}
    if not changes:
        usage_error("nothing to change: pass a new --title, --option (all of them) "
                    "or --recommendation")
    write_event(home, ws_id, "item_changed", {"item": a.decision, "changes": changes},
                write_status_file)
    print("decision %s changed: %s" % (
        a.decision, ", ".join(key for key in DECISION_FIELDS if key in changes)))


def add_owner_parsers(commands):
    policy = commands.add_parser("policy")
    verbs = policy.add_subparsers(dest="policy_cmd", required=True)
    change = verbs.add_parser("set")
    change.add_argument("--max-parallel", type=int)
    change.add_argument("--push", choices=("manual", "always"))
    change.add_argument("--store-messages", choices=("true", "false"))
    does = change.add_mutually_exclusive_group()
    does.add_argument("--agent-does", action="append", choices=AGENT_DOES,
                      help="repeatable; the names given replace the whole list")
    does.add_argument("--no-agent-does", action="store_true")
    change.add_argument("--plan-review", choices=("required", "off"))
    change.add_argument("--plan-review-route")
    change.add_argument("--quality-gate", metavar="COMMAND", help="the gate script; `none` records a refusal")
    change.add_argument("--gate-setup", metavar="COMMAND", help='"" removes it')
    change.add_argument("--message", required=True)
    change.add_argument("--workstream")
    change.set_defaults(f=cmd_policy_set)

    edit = commands.add_parser("edit")
    edit.add_argument("decision")
    edit.add_argument("--title")
    edit.add_argument("--option", action="append",
                      help="repeatable; the options given replace the whole list")
    edit.add_argument("--recommendation")
    edit.add_argument("--workstream")
    edit.set_defaults(f=cmd_edit)

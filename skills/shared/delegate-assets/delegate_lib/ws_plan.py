"""The reviewed plan of a workstream: which cards a review covers, and `plan.md`.

With `policy.plan_review: required` a card runs only when the hash of its card
files and of its rules is in a `plan_reviewed` event, or in an approval where
the operator waived the review. A card added or changed afterwards has another
hash, so it waits for a review of its own.
"""
import hashlib
import json
from pathlib import Path

from delegate_lib.ws_state import event_data

PLAN_FILE = "plan.md"
# review-plan-card.md has a section for a plan that carries this line.
PLAN_MARK = "<!-- workstream plan -->"
HASHED_FIELDS = ("title", "role", "gate", "files", "deps", "milestone_card")
# A card that runs or was delivered is past the plan.
PAST_PLAN = frozenset({"draft", "running", "running_elsewhere", "passed", "ci", "integrated",
                       "clean", "dropped"})


def required(definition):
    policy = definition.get("policy")
    return isinstance(policy, dict) and policy.get("plan_review") == "required"


def card_files(folder, item_id):
    cards = Path(folder) / "cards"
    return [path for path in (cards / ("%s.md" % item_id), cards / ("%s.review.md" % item_id))
            if path.is_file()]


def card_sha(item, folder):
    """The digest of what a reviewer judges in one card: its files and its rules."""
    digest = hashlib.sha256(json.dumps(
        {key: item.get(key) for key in HASHED_FIELDS}, sort_keys=True).encode("utf-8"))
    for path in card_files(folder, item["id"]):
        digest.update(b"\0" + path.name.encode("utf-8") + b"\0" + path.read_bytes())
    return digest.hexdigest()


def _last(events, kind):
    found = None
    for event in events:
        if event.get("type") == kind:
            found = event
    return found


def last_plan(events):
    """The data of the last `plan_written` event, or None."""
    event = _last(events, "plan_written")
    return event_data(event) if event else None


def accepted_hashes(events):
    """The hash each card may run with, by item id; the last record of a card wins."""
    found = {}
    for event in events:
        key = {"plan_reviewed": "cards", "approved": "plan_waived"}.get(event.get("type"))
        cards = event_data(event).get(key) if key else None
        if isinstance(cards, dict):
            found.update(cards)
    return found


def mark_waiting(loaded, states, folder):
    """Set `plan_review: waiting` on the state of every card that still needs a review.

    `loaded` is `(events, definition, items)`.
    """
    events, definition, items = loaded
    if not required(definition):
        return
    accepted = accepted_hashes(events)
    for item in items:
        info = states.get(item.get("id")) or {}
        if item.get("type") == "card" and info.get("state") not in PAST_PLAN \
                and accepted.get(item["id"]) != card_sha(item, folder):
            info["plan_review"] = "waiting"


def waiting(items, states):
    return [item["id"] for item in items
            if (states.get(item.get("id")) or {}).get("plan_review") == "waiting"]


def plan_summary(events, items, states):
    """The `plan_review` value of `status`: the last record and the cards still waiting."""
    event = _last(events, "plan_reviewed")
    value = dict(event_data(event), at=event.get("at")) if event else {}
    value["waiting"] = waiting(items, states)
    return value


def _listed(values):
    return ", ".join("`%s`" % value for value in values) if values else "none"


def _card_section(item, folder):
    files = card_files(folder, item["id"])
    return [
        "", "## Card %s: %s" % (item["id"], item.get("title")), "",
        "- role: %s" % item.get("role"),
        "- files it may change: %s" % (_listed(item.get("files")) if item.get("files") else "any (no --files)"),
        "- depends on: %s" % _listed(item.get("deps")),
        "- map card: %s" % item["milestone_card"] if item.get("milestone_card") else "- map card: none",
        "- gate: `%s`" % item.get("gate"),
        "- text: %s" % _listed("cards/%s" % path.name for path in files),
    ]


def plan_markdown(definition, items, states, chosen, folder):
    """The plan a reviewer reads: the goal, the cards under review and the others."""
    lines = [PLAN_MARK, "# Plan of the workstream", "",
             "Goal: %s" % definition.get("goal"), "",
             "Done when: %s" % definition.get("done_when")]
    for item in items:
        if item["id"] in chosen:
            lines += _card_section(item, folder)
    lines += ["", "## Other cards of the workstream, not under review", ""]
    others = [item for item in items if item.get("type") == "card" and item["id"] not in chosen]
    for item in others:
        lines.append("- %s (%s): %s; files: %s; depends on: %s" % (
            item["id"], (states.get(item["id"]) or {}).get("state"), item.get("title"),
            _listed(item.get("files")), _listed(item.get("deps"))))
    if not others:
        lines.append("None.")
    return "\n".join(lines) + "\n"

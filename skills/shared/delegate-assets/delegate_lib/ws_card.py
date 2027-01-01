"""`delegate.py workstream card`: attach the card files, or change the rules of a card."""
import shutil
import sys
from pathlib import Path

from delegate_lib.core import usage_error
from delegate_lib.scope import split_patterns
from delegate_lib.ws_cli import load_workstream, require_item, writes_open_workstream
from delegate_lib.ws_items import dependency_problems, parse_deps
from delegate_lib.ws_quality import card_warning
from delegate_lib.ws_render import write_status_file
from delegate_lib.ws_state import CLOSED_STATES
from delegate_lib.ws_store import workstream_folder, write_events

# A run in progress, or a delivery, was judged by the rules it started with.
FIXED_RULES = frozenset({"running", "running_elsewhere", "passed", "ci", "integrated"})


def _changes(a, item, state, items):
    """The rules this command line changes, checked; exit 2 when one cannot change."""
    named = {"files": a.files, "gate": a.gate,
             "deps": None if a.deps is None else parse_deps(a.deps)}
    changes = {key: value for key, value in named.items() if value is not None and value != item.get(key)}
    if not changes:
        return {}
    if state in FIXED_RULES:
        usage_error('card "%s" is %s: its rules no longer change' % (a.item, state))
    if "gate" in changes and not changes["gate"].strip():
        usage_error("--gate must not be empty")
    if "deps" in changes:
        if item.get("milestone_card"):
            usage_error("the map gives the dependencies of a card with --milestone-card")
        others = [other for other in items if other is not item]
        problems = dependency_problems(a.item, changes["deps"], others)
        if problems:
            usage_error("; ".join(problems))
    return changes


def _attach(a, cards):
    """Copy the files named and return the `card_attached` data, or None."""
    data = {"item": a.item}
    for key, suffix in (("card", ".md"), ("review_card", ".review.md")):
        source = getattr(a, key)
        if source:
            cards.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, cards / (a.item + suffix))
            data[key] = a.item + suffix
    return data if len(data) > 1 else None


@writes_open_workstream
def cmd_card(a, slug, ws_id, home):
    _, _, definition, items, states = load_workstream(slug, home, ws_id)
    item = require_item(items, a.item)
    if item.get("type") != "card":
        usage_error('item "%s" is a %s, not a card' % (a.item, item.get("type")))
    state = (states.get(a.item) or {}).get("state")
    if state in CLOSED_STATES:
        usage_error('item "%s" is already closed' % a.item)
    for flag, raw in (("--card", a.card), ("--review-card", a.review_card)):
        if raw and not Path(raw).is_file():
            usage_error("%s file not found: %s" % (flag, raw))
    changes = _changes(a, item, state, items)
    if not (a.card or a.review_card or changes):
        usage_error("nothing to change: pass --card, --review-card, or a new --files, --deps or --gate")
    writes = []
    attached = _attach(a, workstream_folder(home, ws_id) / "cards")
    if attached:
        writes.append(("card_attached", attached))
    if changes:
        writes.append(("item_changed", {"item": a.item, "changes": changes}))
    write_events(home, ws_id, writes, write_status_file)
    warning = card_warning(definition, a.item, changes.get("gate"))
    if warning:
        print("delegate: " + warning, file=sys.stderr)
    print("card %s %s" % (a.item, "attached" if attached else "changed: " + ", ".join(sorted(changes))))


def add_card_parser(commands):
    card = commands.add_parser("card")
    card.add_argument("item")
    card.add_argument("--card")
    card.add_argument("--review-card")
    card.add_argument("--files", action="extend", type=split_patterns,
                      help="the patterns given replace the whole list")
    card.add_argument("--deps", help='comma-separated ids that replace the whole list; "" empties it')
    card.add_argument("--gate")
    card.add_argument("--workstream")
    card.set_defaults(f=cmd_card)

"""`pipeline --workstream WS --item ID`: the item fills the pipeline.

Composing the command line was the last place the agent could pick the wrong
card, route or worktree. This module reads the item, refuses a card that must
not run, creates the missing worktree and leaves the pipeline with the same
arguments the explicit form takes.
"""
import sys
from pathlib import Path
from typing import NoReturn

from delegate_lib.core import usage_error
from delegate_lib.scope import split_patterns
from delegate_lib.ws_approval import covers, latest_approval
from delegate_lib.ws_cli import load_workstream, next_payload, next_view
from delegate_lib.ws_items import ITEM_ID_RE, flag_name
from delegate_lib.ws_limits import (
    card_blockers, max_parallel, refuse_outside_workstream, running_cards,
)
from delegate_lib.ws_next import policy
from delegate_lib.ws_render import render_next_text
from delegate_lib.ws_resolve import open_candidates, require_slug, resolve_workstream
from delegate_lib.ws_state import (
    CLOSED_CARD_STATES, branch_exists, open_deps, worktree_path,
)
from delegate_lib.ws_store import (
    git_run, last_line, read_registry, workstream_folder,
)

FILL_OPTIONS = ("id", "task", "role", "cwd", "card", "gate", "review_card")
# The route flags are not required in the explicit form: pipeline fills a
# missing one from the layered route config. A workstream item still fills
# both, so giving one with --workstream would be silently lost and is refused.
ROUTE_OPTIONS = ("route", "review_route")
# The item fills these on the command line too, so giving one explicitly would
# be silently lost. `--forbidden-path` stays out: a workstream item has no
# forbidden list, so an explicit one is kept.
ITEM_OPTIONS = (*FILL_OPTIONS, *ROUTE_OPTIONS, "files")


def _given_fill_options(a):
    return [flag_name(dest) for dest in ITEM_OPTIONS
            if getattr(a, dest, None) not in (None, [])]


def _refuse(message, next_text) -> NoReturn:
    print("delegate: " + message, file=sys.stderr)
    print(next_text, file=sys.stderr)
    sys.exit(2)


def _state_refusal(a, item, state, states, by_id):
    """Why this card must not run now, or None when it may."""
    item_id = item["id"]
    if state == "draft":
        return 'card "%s" is a draft: write and attach its card file first' % item_id
    deps = open_deps(item, states, by_id)
    if deps:
        return 'card "%s" is blocked by open deps: %s' % (item_id, ", ".join(deps))
    if state == "running":
        return 'card "%s" is running' % item_id
    if state == "running_elsewhere":
        return 'card "%s" is running on another machine' % item_id
    if state == "interrupted" and not getattr(a, "resume_interrupted", False):
        return ('card "%s" is interrupted: inspect the worktree and pass '
                "--resume-interrupted to continue" % item_id)
    if state == "fix_needed":
        return 'card "%s" waits for its fix: commit it and run `pipeline --fix-done --id %s`' % (
            item_id, item_id)
    if state in CLOSED_CARD_STATES:
        return 'card "%s" is %s' % (item_id, state)
    return None


def _collision_refusal(item, items, states):
    """Why a card whose files collide with unintegrated work must not run, or None."""
    blockers = card_blockers(item, items, states)
    if not blockers:
        return None
    quoted = ", ".join('"%s"' % value for value in blockers)
    return 'card "%s" collides with %s on files' % (item["id"], quoted)


def _parallel_refusal(item, definition, items, states):
    """Why the workstream has no free slot for this card, or None."""
    running = running_cards(items, states)
    maximum = max_parallel(definition)
    if running < maximum:
        return None
    return 'card "%s" is blocked: %d running card(s), max_parallel is %d' % (
        item["id"], running, maximum)


def _plan_refusal(item, state):
    """Why the card waits for a review of the plan, or None."""
    if state.get("plan_review") != "waiting":
        return None
    return ('card "%s" has no reviewed plan, or changed after its review: run `workstream plan`, '
            "its review and `workstream plan --reviewed <id>` first" % item["id"])


def _open_next_text(slug):
    """The next of the repository's only open workstream, for an unknown one."""
    candidates = open_candidates(slug)
    if len(candidates) != 1:
        return "action: none"
    ws_id = candidates[0]
    home = Path((read_registry(slug, ws_id) or {}).get("home") or "")
    return render_next_text(next_view(slug, ws_id, home))


def _expect_card(card, review_card):
    for label, path in (("card", card), ("review card", review_card)):
        if not Path(path).is_file():
            usage_error("%s file not found: %s" % (label, path))


def _ensure_worktree(home, item, integration_ref):
    """Create the item's worktree when it is missing; git's last line on failure."""
    path = worktree_path(home, item.get("worktree"))
    if path.exists():
        return
    branch, base = item.get("branch"), integration_ref or "HEAD"
    if branch and not branch_exists(home, branch):
        args = ["worktree", "add", "-b", branch, str(path), base]
    elif branch:
        args = ["worktree", "add", str(path), branch]
    else:
        args = ["worktree", "add", str(path), base]
    result = git_run(home, args)
    if result.returncode != 0:
        usage_error(last_line(result))


def _fill_from_item(a, item, home, ws_id, milestone=None):
    cards = workstream_folder(home, ws_id) / "cards"
    item_id = item["id"]
    a.id = item_id
    a.task = item.get("title") or item_id
    a.role = item.get("role")
    a.route = item.get("route")
    a.gate = item.get("gate")
    a.review_route = item.get("review_route")
    a.files = split_patterns(item.get("files"))
    if milestone is not None:
        a.milestone = milestone
    a.cwd = str(worktree_path(home, item.get("worktree")))
    a.card = str(cards / ("%s.md" % item_id))
    a.review_card = str(cards / ("%s.review.md" % item_id))
    if not a.project:
        a.project = ws_id


def prepare_workstream_pipeline(a):
    """Refuse a card that must not run, then fill the pipeline arguments from it."""
    if not a.workstream:
        usage_error("--item needs --workstream")
    if not a.item:
        usage_error("--workstream needs --item")
    given = _given_fill_options(a)
    if given:
        usage_error("%s cannot be given with --workstream; the item fills it"
                    % ", ".join(given))
    slug = require_slug()
    if ITEM_ID_RE.fullmatch(a.workstream) and not (
            read_registry(slug, a.workstream) or {}).get("home"):
        _refuse('workstream "%s" is not registered for this repository' % a.workstream,
                _open_next_text(slug))
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    events, skipped, definition, items, states = load_workstream(slug, home, ws_id)
    info = states.get(a.item) or {}
    state_of = {item_id: value.get("state") for item_id, value in states.items()}
    by_id = {found["id"]: found for found in items if found.get("id")}
    item = by_id.get(a.item)
    next_text = render_next_text(
        next_payload((slug, ws_id, home), (events, skipped, definition, items), states))
    if item is None:
        _refuse('item "%s" names no item in this workstream' % a.item, next_text)
    if item.get("type") != "card":
        _refuse('item "%s" is a %s, not a card' % (a.item, item.get("type")), next_text)
    if item.get("milestone_card") and a.milestone is not None:
        usage_error("%s cannot be given with --workstream; the item fills it"
                    % flag_name("milestone"))
    reason = _state_refusal(a, item, state_of.get(a.item), states, by_id)
    if reason is None:
        reason = _collision_refusal(item, items, states)
    if reason is None:
        reason = _parallel_refusal(item, definition, items, states)
    if reason is None:
        reason = _plan_refusal(item, info)
    if reason:
        _refuse(reason, next_text)
    approval = latest_approval(events)
    if not covers(item, approval):
        _refuse('card "%s" is not covered by the approved route: run `workstream approve '
                '--message <id> --route <profiles> --review-route <profiles>` first' % a.item,
                next_text)
    a.confirmed = True
    a.allow_claude_review = bool(approval.get("allow_claude_review"))
    a.allow_muse = bool(approval.get("allow_muse"))
    _fill_from_item(a, item, home, ws_id, info.get("milestone"))
    _expect_card(a.card, a.review_card)
    _ensure_worktree(home, item, definition.get("integration_ref"))
    a.integration_ref = definition.get("integration_ref")
    a.gate_setup = policy(definition).get("gate_setup")
    a.ws_context = {"slug": slug, "ws_id": ws_id, "home": str(home), "item": item["id"]}


def require_pipeline_options(a):
    """The options the explicit form needs; argparse no longer marks them required."""
    missing = [flag_name(dest) for dest in FILL_OPTIONS if getattr(a, dest, None) is None]
    if missing:
        usage_error("the following arguments are required: " + ", ".join(missing))
    if not a.confirmed:
        usage_error("the following arguments are required: --confirmed")


def prepare_pipeline(a):
    if a.workstream or a.item:
        prepare_workstream_pipeline(a)
    else:
        require_pipeline_options(a)
        refuse_outside_workstream(a.role, a.cwd)

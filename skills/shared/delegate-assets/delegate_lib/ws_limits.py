"""The limits a workstream card must respect before the pipeline launches it.

Two are pure reads of the workstream: the paths a card declares and the cards
already running. The third reads the binding the hook wrote for this session
and the open workstreams of the repository of `--cwd`.
"""
import fnmatch
import os
import sys
from pathlib import Path

from delegate_lib.ws_state import CLOSED_CARD_STATES
from delegate_lib.ws_store import repo_slug

DEFAULT_MAX_PARALLEL = 2
# A card in one of these states has no work that could still touch a declared
# path: its card file is not written, it never ran, or its work is on the
# integration ref. Every other state carries an unintegrated branch, a live
# run or a run whose outcome left work behind.
SETTLED_STATES = frozenset({"draft", "written", "clean", "integrated", "dropped"})


def _pattern(value):
    return str(value).strip()


def _directory_prefix(outer, inner):
    """Whether `outer` names a directory that holds `inner`.

    The slash is optional (`src/a` names the same directory as `src/a/`) and a
    wildcard may name the directory itself (`src/*/` holds `src/a/b.py`).
    """
    base = outer.rstrip("/")
    if not base:
        return False
    if inner.startswith(base + "/"):
        return True
    if not any(char in base for char in "*?["):
        return False
    parts = inner.split("/")
    return any(fnmatch.fnmatchcase("/".join(parts[:index]), base)
               for index in range(1, len(parts)))


def patterns_collide(left, right):
    """Whether two `files` patterns may match the same path."""
    left, right = _pattern(left), _pattern(right)
    if not left or not right:
        return False
    if left == right:
        return True
    if fnmatch.fnmatchcase(left, right) or fnmatch.fnmatchcase(right, left):
        return True
    return _directory_prefix(left, right) or _directory_prefix(right, left)


def _blocks_collision(state, earlier):
    # A delivered card is not integrated; a written card only keeps out the
    # cards after it, so the first one stays runnable.
    return state not in SETTLED_STATES or (state == "written" and earlier)


def card_blockers(item, items, states):
    """The ids of unintegrated cards whose `files` may overlap this card's."""
    patterns = item.get("files") or []
    if not patterns:
        return []
    found = []
    earlier = True
    for other in items:
        other_id = other.get("id")
        if other_id == item.get("id"):
            earlier = False
            continue
        if other.get("type") != "card":
            continue
        other_patterns = other.get("files") or []
        state = (states.get(other_id) or {}).get("state")
        if not other_patterns or not _blocks_collision(state, earlier):
            continue
        if any(patterns_collide(left, right)
               for left in patterns for right in other_patterns):
            found.append(other_id)
    return found


def blocked_cards(items, states):
    """The written cards a colliding card keeps out, and the ids that block them."""
    entries = []
    for item in items:
        info = states.get(item.get("id")) or {}
        if item.get("type") != "card":
            continue
        if info.get("state") in CLOSED_CARD_STATES:
            continue
        if info.get("blocked_reason"):
            entries.append({"item": item.get("id"), "kind": "milestone",
                            "blocked_by": [],
                            "reason": info["blocked_reason"]})
            continue
        if info.get("state") != "written" or info.get("blocked"):
            continue
        blockers = card_blockers(item, items, states)
        if blockers:
            entries.append({"item": item.get("id"), "kind": "files",
                            "blocked_by": blockers,
                            "reason": "files collide with " + ", ".join(blockers)})
    return entries


def max_parallel(definition):
    policy = definition.get("policy") if isinstance(definition.get("policy"), dict) else {}
    try:
        return int(policy.get("max_parallel", DEFAULT_MAX_PARALLEL))
    except (TypeError, ValueError):
        return DEFAULT_MAX_PARALLEL


def running_cards(items, states):
    return sum(1 for item in items
               if (states.get(item.get("id")) or {}).get("state") == "running")


def free_slots(definition, items, states):
    return max(0, max_parallel(definition) - running_cards(items, states))


def delegate_path():
    return str(Path(__file__).resolve().parent.parent / "delegate.py")


def session_workstream(slug, session):
    """The open workstream the hook bound this session to, or None."""
    if not slug or not session:
        return None
    # Imported here: the hook module reads this package's command surface.
    from delegate_lib.ws_session import read_binding
    from delegate_lib.ws_cli import open_candidates
    binding = read_binding(session) or {}
    ws_id = binding.get("id")
    if binding.get("slug") != slug or ws_id not in open_candidates(slug):
        return None
    return ws_id


def bound_refusal(session, ws_id):
    """The three lines that send a bound session back to its workstream."""
    command = "python3 %s" % delegate_path()
    return "\n".join([
        "delegate: session %s is bound to workstream %s: run the card inside it"
        % (session, ws_id),
        "  %s workstream add card --id <item> --title <title> --workstream %s"
        % (command, ws_id),
        "  %s pipeline --workstream %s --item <item>" % (command, ws_id),
    ])


def refuse_outside_workstream(role, cwd):
    """Exit 2 in a bound session; warn an unbound one; stay silent without one."""
    if role == "review":
        return
    slug = repo_slug(cwd)
    if not slug:
        return
    session = os.environ.get("ATOMIC_SKILLS_SESSION")
    bound = session_workstream(slug, session)
    if bound:
        print(bound_refusal(session, bound), file=sys.stderr)
        sys.exit(2)
    # Imported here: the command surface imports `next`, which imports this module.
    from delegate_lib.ws_cli import open_candidates
    candidates = open_candidates(slug)
    if candidates:
        print("delegate: warning: this repository has open workstream %s; "
              "the run is not tracked by it" % ", ".join(candidates), file=sys.stderr)

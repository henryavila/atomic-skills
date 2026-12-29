"""Which workstream a command or a hook works on.

The folder is the fact the operator sees, so an open workstream whose `home` or
`branch` matches it wins over what a session remembers: the binding (hooks) or
`ATOMIC_SKILLS_WORKSTREAM` (commands), which `SessionStart` wrote from that same
binding. A closed match only lets a finished workstream be read.
"""
import os
from typing import Any, Dict, List, Tuple

from delegate_lib.core import usage_error
from delegate_lib.ws_items import ITEM_ID_RE
from delegate_lib.ws_store import (
    current_git_context, read_events, read_registries, read_registry, repo_slug, resolved_path,
)

INVALID_ID = "invalid workstream id: use 1 to 64 letters, digits, dots, underscores or hyphens"


def valid_id(value):
    return bool(value) and ITEM_ID_RE.fullmatch(value) is not None


def require_slug():
    slug = repo_slug(os.getcwd())
    if not slug:
        usage_error("not inside a git repository")
    return slug


def has_close(events):
    return any(event.get("type") == "workstream_closed" for event in events)


def split_registries(slug):
    """The registered workstreams as `(open, closed)` lists of `(id, registry)`."""
    opened: List[Tuple[str, Dict[str, Any]]] = []
    closed: List[Tuple[str, Dict[str, Any]]] = []
    for ws_id, registry in read_registries(slug):
        events, _ = read_events(registry["home"], ws_id)
        (closed if has_close(events) else opened).append((ws_id, registry))
    return opened, closed


def open_candidates(slug):
    return [ws_id for ws_id, _ in split_registries(slug)[0]]


def folder_match(registries, context):
    """`(id, home)` of the entry whose home is the worktree, else whose branch is checked out."""
    top_resolved, branch = context
    if top_resolved:
        for ws_id, registry in registries:
            if resolved_path(registry.get("home")) == top_resolved:
                return ws_id, registry["home"]
    if branch:
        for ws_id, registry in registries:
            if registry.get("branch") == branch:
                return ws_id, registry["home"]
    return None


def _named(slug, ws_id):
    if not valid_id(ws_id):
        usage_error(INVALID_ID)
    registry = read_registry(slug, ws_id)
    home = registry.get("home") if registry else None
    if not home:
        usage_error('workstream "%s" is not registered for this repository' % ws_id)
    return ws_id, home


def resolve_workstream(slug, explicit):
    """The workstream of one command, read-only and in a fixed order.

    `--workstream`; the open one of this folder; `ATOMIC_SKILLS_WORKSTREAM`; the
    closed one of this folder; the single open one.
    """
    if explicit:
        return _named(slug, explicit)
    opened, closed = split_registries(slug)
    context = current_git_context()
    matched = folder_match(opened, context)
    if matched:
        return matched
    remembered = os.environ.get("ATOMIC_SKILLS_WORKSTREAM")
    if remembered:
        return _named(slug, remembered)
    matched = folder_match(closed, context)
    if matched:
        return matched
    if len(opened) == 1:
        return opened[0][0], opened[0][1]["home"]
    if not opened:
        usage_error("no open workstream for this repository; run workstream init")
    usage_error("several workstreams are open: %s; pass --workstream"
                % ", ".join(ws_id for ws_id, _ in opened))

"""`delegate.py workstream` — the command surface of the versioned workstream store."""
import json
import os
import shutil
import sys
from pathlib import Path

from delegate_lib.core import common_dir_path, git, usage_error
from delegate_lib.ws_items import ITEM_ID_RE, build_item, fold_events, item_problems
from delegate_lib.ws_store import (
    read_events, read_registry, registry_dir, registry_root, repo_slug,
    unpushed_count, workstream_folder, write_event, write_registry,
)

def require_slug():
    slug = repo_slug(os.getcwd())
    if not slug:
        usage_error("not inside a git repository")
    return slug


def _is_closed(home, ws_id):
    events, _ = read_events(home, ws_id)
    return any(event.get("type") == "workstream_closed" for event in events)


def open_candidates(slug):
    base = registry_root(slug)
    if not base.is_dir():
        return []
    found = []
    for entry in sorted(base.iterdir()):
        if not entry.is_dir():
            continue
        registry = read_registry(slug, entry.name)
        home = registry.get("home") if registry else None
        if home and not _is_closed(home, entry.name):
            found.append(entry.name)
    return found


def resolve_workstream(slug, explicit):
    ws_id = explicit or os.environ.get("ATOMIC_SKILLS_WORKSTREAM")
    if ws_id:
        if not _valid_id(ws_id):
            usage_error("invalid workstream id: use 1 to 64 letters, digits, dots, underscores or hyphens")
        registry = read_registry(slug, ws_id)
        home = registry.get("home") if registry else None
        if not home:
            usage_error('workstream "%s" is not registered for this repository' % ws_id)
        return ws_id, home
    candidates = open_candidates(slug)
    if len(candidates) == 1:
        return candidates[0], read_registry(slug, candidates[0])["home"]
    if not candidates:
        usage_error("no open workstream for this repository; run workstream init")
    usage_error("several workstreams are open: %s; pass --workstream" % ", ".join(candidates))


def _resolve_home(a):
    cwd = Path.cwd()
    if a.home:
        home = Path(a.home).expanduser()
        if not home.is_absolute():
            home = cwd / home
    else:
        top = git(str(cwd), "rev-parse", "--show-toplevel")
        if not top:
            usage_error("not inside a git repository")
        home = Path(top)
    home = home.resolve()
    if not home.is_dir():
        usage_error("--home %s is not a directory" % home)
    if common_dir_path(str(home)) != common_dir_path(str(cwd)):
        usage_error("--home %s is not in the same repository" % home)
    return home


def cmd_init(a):
    slug = require_slug()
    if not _valid_id(a.id):
        usage_error("invalid workstream id: use 1 to 64 letters, digits, dots, underscores or hyphens")
    if a.max_parallel is not None and a.max_parallel < 1:
        usage_error("--max-parallel must be an integer of at least 1")
    home = _resolve_home(a)
    if registry_dir(slug, a.id).exists() or workstream_folder(home, a.id).exists():
        usage_error('workstream "%s" already exists' % a.id)
    write_registry(slug, a.id, home)
    data = {
        "goal": a.goal,
        "done_when": a.done_when,
        "integration_ref": a.integration_ref,
        "policy": {"max_parallel": a.max_parallel, "push": "manual", "store_messages": False},
    }
    write_event(home, a.id, "workstream_created", data)
    print("workstream %s created in %s" % (a.id, home))


def _valid_id(value):
    return bool(value) and ITEM_ID_RE.fullmatch(value) is not None


def _copy_cards(home, ws_id, a):
    cards = workstream_folder(home, ws_id) / "cards"
    for dest, suffix in (("card", ".md"), ("review_card", ".review.md")):
        raw = getattr(a, dest, None)
        if not raw:
            continue
        cards.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(raw, cards / ("%s%s" % (a.id, suffix)))


def cmd_add(a):
    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    events, _ = read_events(home, ws_id)
    _, items = fold_events(events)
    problems = item_problems(a, a.item_type, items)
    if problems:
        for problem in problems:
            print("delegate: %s" % problem, file=sys.stderr)
        sys.exit(2)
    _copy_cards(home, ws_id, a)
    item = build_item(a, a.item_type)
    write_event(home, ws_id, "item_created", {"item": item})
    print("item %s added to %s" % (item["id"], ws_id))


def cmd_status(a):
    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    events, skipped = read_events(home, ws_id)
    definition, items = fold_events(events)
    value = {"id": ws_id}
    value.update(definition)
    value.update({
        "home": str(home),
        "items": items,
        "skipped_events": skipped,
        "unpushed": unpushed_count(home, ws_id),
    })
    if a.json:
        print(json.dumps(value, ensure_ascii=False))
        return
    for item in items:
        print("%s\t%s\t%s" % (item.get("id"), item.get("type"), item.get("title")))


def add_workstream_parser(sub):
    workstream = sub.add_parser("workstream")
    commands = workstream.add_subparsers(dest="workstream_cmd", required=True)

    init = commands.add_parser("init")
    init.add_argument("id")
    init.add_argument("--goal", required=True)
    init.add_argument("--done-when", required=True)
    init.add_argument("--home")
    init.add_argument("--integration-ref", default="origin/main")
    init.add_argument("--max-parallel", type=int, default=2)
    init.set_defaults(f=cmd_init)

    add = commands.add_parser("add")
    add.add_argument("item_type", metavar="type")
    add.add_argument("--id", required=True)
    add.add_argument("--title", required=True)
    add.add_argument("--workstream")
    add.add_argument("--origin")
    add.add_argument("--deps")
    add.add_argument("--role")
    add.add_argument("--route")
    add.add_argument("--review-route")
    add.add_argument("--gate")
    add.add_argument("--card")
    add.add_argument("--review-card")
    add.add_argument("--branch")
    add.add_argument("--worktree")
    add.add_argument("--files", action="append")
    add.add_argument("--milestone-card")
    add.add_argument("--option", action="append")
    add.add_argument("--recommendation")
    add.add_argument("--every-round", action="store_true")
    add.add_argument("--until-date")
    add.add_argument("--until-item")
    add.add_argument("--condition")
    add.add_argument("--text")
    add.set_defaults(f=cmd_add)

    status = commands.add_parser("status")
    status.add_argument("--workstream")
    status.add_argument("--json", action="store_true")
    status.set_defaults(f=cmd_status)

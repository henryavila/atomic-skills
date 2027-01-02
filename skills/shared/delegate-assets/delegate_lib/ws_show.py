"""`workstream show <item>`: one item with its state, its files and how its last run ended."""
import json
from pathlib import Path

from delegate_lib.ws_cli import cmd_status, load_workstream, require_item
from delegate_lib.ws_resolve import require_slug, resolve_workstream
from delegate_lib.ws_store import workstream_folder


def _shown(item, info, events, folder):
    value = {**item, **{key: found for key, found in info.items() if found is not None}}
    for key, name in (("card_file", "%s.md"), ("review_card_file", "%s.review.md")):
        path = folder / "cards" / (name % item["id"])
        if path.is_file():
            value[key] = str(path)
    runs = [event for event in events
            if event.get("type") == "run_outcome" and event.get("item") == item["id"]]
    if runs:
        value["last_run"] = {key: runs[-1].get(key) for key in ("outcome", "head", "findings", "at")
                             if runs[-1].get(key) is not None}
    return value


def cmd_show(a):
    """One item; with no item, or with the workstream's own id, the whole status."""
    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    if a.item in (None, ws_id):
        cmd_status(a)
        return
    events, _, _, items, states = load_workstream(slug, Path(home), ws_id, with_pr=True)
    item = require_item(items, a.item)
    value = _shown(item, states.get(a.item) or {}, events, workstream_folder(home, ws_id))
    if a.json:
        print(json.dumps(value, ensure_ascii=False))
        return
    for key, found in value.items():
        text = found if isinstance(found, str) else json.dumps(found, ensure_ascii=False)
        print("%s: %s" % (key, " ".join(text.splitlines())))


def add_show_parser(commands):
    show = commands.add_parser("show")
    show.add_argument("item", nargs="?")
    show.add_argument("--workstream")
    show.add_argument("--json", action="store_true")
    show.set_defaults(f=cmd_show)

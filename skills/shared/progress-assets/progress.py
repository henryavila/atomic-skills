#!/usr/bin/env python3
"""Project progress collector for the aiDeck panel.

Reads each registered project's milestone map from git (never the working
tree), derives the state of every card from merge commits and the delegate
runner, and writes deterministic JSON arrays for the panel.

Python 3.9+, standard library only.
"""

import argparse
import json
import signal
import sys
import threading
import time
from pathlib import Path

# The card match lives beside the workstream so both read the same rule. In the
# repository `delegate_lib` is in the sibling `delegate-assets`; an installed
# tree flattens the groups, so it is beside this script. The error names both.
_HERE = Path(__file__).resolve().parent
for _candidate in (_HERE, _HERE.parent / "delegate-assets"):
    if (_candidate / "delegate_lib" / "card_match.py").is_file():
        sys.path.insert(0, str(_candidate))
        break
else:
    raise SystemExit(
        "progress.py: delegate_lib/card_match.py not found in %s or %s"
        % (_HERE, _HERE.parent / "delegate-assets"))

_ASSETS_DIR = str(Path(__file__).resolve().parent)
if _ASSETS_DIR not in sys.path:
    sys.path.insert(0, _ASSETS_DIR)
from progress_panel import PANEL_WATCH_COLLECT, write_collected

from progress_lib.registry import (
    atomic_home, default_out_dir, load_registry, registry_path, resolve_project, save_registry,
    telemetry_log, valid_ref,
)
from progress_lib.repo import read_map, resolve_ref
from progress_lib.map_schema import validate_map
from progress_lib.model import load_project
from progress_lib.collect import CollectorStopped, build_panel, write_panel
from progress_lib.panel_files import DEFAULT_PANEL_PORT, refresh_manifest
from progress_lib.panel_service import cmd_panel_install, cmd_panel_status, cmd_panel_uninstall


def _load_valid_map(args):
    """Resolve the repository and return its validated map or one error text."""
    repo = resolve_project(args.repo)
    if not valid_ref(args.ref):
        return repo, None, "$: invalid ref %r" % args.ref
    raw, error = read_map(repo, args.ref)
    if error:
        return repo, None, "$: %s" % error
    try:
        data = json.loads(raw)
    except ValueError as exc:
        return repo, None, "$: invalid JSON in .atomic-skills/marcos.json: %s" % exc
    issues = validate_map(data)
    return repo, data, "\n".join(issues) if issues else None


def cmd_validate(args):
    repo, _, error = _load_valid_map(args)
    if error:
        print(error, file=sys.stderr)
        return 1
    print("ok: %s (%s)" % (repo, args.ref))
    return 0


def cmd_add(args):
    repo, data, error = _load_valid_map(args)
    if error:
        print(error, file=sys.stderr)
        return 1
    try:
        registry = load_registry()
    except (OSError, ValueError) as exc:
        print("progress: cannot read the registry: %s" % exc, file=sys.stderr)
        return 1
    projects = registry["projects"]
    invalid = registry.get("invalid", [])
    new_id = data["id"]
    match_index = next(
        (index for index, project in enumerate(projects)
         if resolve_project(project["path"]) == repo),
        None,
    )
    for index, project in enumerate(projects):
        if index == match_index:
            continue
        if project.get("id") == new_id:
            print(
                "progress: the map id %r already belongs to %s" % (new_id, project["path"]),
                file=sys.stderr,
            )
            return 1
        if not project.get("id"):
            live = load_project(project["path"], project["ref"])
            if live.map_id == new_id:
                print(
                    "progress: the map id %r already belongs to %s" % (new_id, project["path"]),
                    file=sys.stderr,
                )
                return 1
    if match_index is not None:
        project = projects[match_index]
        project["path"] = repo
        project["ref"] = args.ref
        project["id"] = new_id
        save_registry(projects, invalid)
        refresh_manifest()
        print("added: %s (%s)" % (repo, args.ref))
        return 0
    projects.append({"path": repo, "ref": args.ref, "id": new_id})
    save_registry(projects, invalid)
    refresh_manifest()
    print("added: %s (%s)" % (repo, args.ref))
    return 0


def cmd_remove(args):
    repo = resolve_project(args.repo)
    try:
        registry = load_registry()
    except (OSError, ValueError) as exc:
        print("progress: cannot read the registry: %s" % exc, file=sys.stderr)
        return 1
    remaining = [
        project for project in registry["projects"]
        if resolve_project(project["path"]) != repo
    ]
    if len(remaining) == len(registry["projects"]):
        print("not registered: %s" % repo, file=sys.stderr)
        return 1
    save_registry(remaining, registry.get("invalid", []))
    refresh_manifest()
    print("removed: %s" % repo)
    return 0


def cmd_list(args):
    try:
        projects = load_registry()["projects"]
    except (OSError, ValueError) as exc:
        print("progress: cannot read the registry: %s" % exc, file=sys.stderr)
        return 1
    if not projects:
        print("nenhum projeto registrado")
        return 0
    for project in projects:
        print("%s\t%s" % (project["path"], project["ref"]))
    return 0


def cmd_collect(args):
    write_panel(args.out, fetch=args.fetch, delegate_path=args.delegate)
    return 0


def cmd_status(args):
    projetos, marcos, _, alertas, _ = build_panel(False, args.delegate)
    rows = []
    for project in projetos:
        project_alerts = [a for a in alertas if a.get("projeto") == project["id"]]
        rows.append({
            **project,
            "milestones": [m for m in marcos if m["projeto"] == project["id"]],
            "alertas": project_alerts,
        })
    if args.json:
        print(json.dumps({"projects": rows}, ensure_ascii=False, indent=2))
        return 0
    if not rows:
        print("nenhum projeto registrado")
    for project in rows:
        print("%s — %s: %d%% (%s; validado %d%%)" % (
            project["id"], project["nome"], project["pct"], project["resumo"],
            project["validadoPct"],
        ))
        for milestone in project["milestones"]:
            print("  %s: %d%% (%s) · %d prontos, %d bloqueados, %d rodando" % (
                milestone["marco"], milestone["pct"], milestone["resumo"],
                milestone["prontos"], milestone["bloqueados"], milestone["rodando"],
            ))
        for alert in project["alertas"]:
            print("  alerta [%s]: %s" % (alert["tipo"], alert["detalhe"]))
    for alert in alertas:
        if not any(alert is row_alert for row in rows for row_alert in row["alertas"]):
            print("alerta [%s]: %s" % (alert["tipo"], alert["detalhe"]))
    return 0


def watch_signature():
    signature: list[object] = []
    log = telemetry_log()
    try:
        stat = log.stat()
        signature.append(("log", stat.st_size, stat.st_mtime_ns))
    except OSError:
        signature.append(("log", None, None))
    try:
        stat = registry_path().stat()
        signature.append(("registry", stat.st_size, stat.st_mtime_ns))
    except OSError:
        signature.append(("registry", None, None))
    for directory in ("running", "running-remote"):
        base = atomic_home() / "delegate" / directory
        try:
            names = sorted(path.name for path in base.iterdir())
        except OSError:
            names = []
        signature.append((directory, tuple(names)))
    try:
        projects = load_registry()["projects"]
    except (OSError, ValueError):
        projects = []
    refs = []
    for project in projects:
        sha, _ = resolve_ref(project["path"], project["ref"])
        refs.append((project["path"], project["ref"], sha or ""))
    signature.append(("refs", tuple(refs)))
    return tuple(signature)


def cmd_watch(args):
    stop = threading.Event()

    def handle(signum, _frame):
        stop.set()

    previous = {}
    try:
        for signum in (signal.SIGTERM, signal.SIGINT):
            previous[signum] = signal.signal(signum, handle)
    except (ValueError, OSError):
        previous = {}

    interval = args.interval if args.interval and args.interval > 0 else 2.0
    fetch_every = args.fetch_every if args.fetch_every is not None else 120.0
    now = time.monotonic()
    last_collect = 0.0
    last_fetch = now  # the first fetch happens after one period
    last_signature = None
    carried: dict[str, str] = {}
    try:
        while not stop.is_set():
            now = time.monotonic()
            fetch_due = fetch_every > 0 and (now - last_fetch) >= fetch_every
            try:
                signature = watch_signature()
            except Exception as exc:  # a bad cycle never ends the loop
                print("progress: watch signature failed: %s" % exc, file=sys.stderr)
                signature = None
            due = (
                last_signature is None
                or signature != last_signature
                or (now - last_collect) >= PANEL_WATCH_COLLECT
                or fetch_due
            )
            if due:
                try:
                    _, _, _, _, carried = write_collected(
                        write_panel, args.out,
                        fetch=fetch_due,
                        delegate_path=args.delegate,
                        carried_failures=carried,
                        stop_event=stop,
                    )
                    last_collect = now
                    if fetch_due:
                        last_fetch = now
                    if signature is not None:
                        last_signature = signature
                except CollectorStopped:
                    break
                except Exception as exc:
                    print("progress: collect failed: %s" % exc, file=sys.stderr)
            stop.wait(interval)
    finally:
        for signum, handler in previous.items():
            try:
                signal.signal(signum, handler)
            except (ValueError, OSError):
                pass
    return 0


def build_parser():
    parser = argparse.ArgumentParser(prog="progress.py", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    validate = sub.add_parser("validate", help="validate a project's milestone map")
    validate.add_argument("repo")
    validate.add_argument("--ref", required=True)
    validate.set_defaults(func=cmd_validate)

    add = sub.add_parser("add", help="register a project")
    add.add_argument("repo")
    add.add_argument("--ref", required=True)
    add.set_defaults(func=cmd_add)

    remove = sub.add_parser("remove", help="remove a registered project")
    remove.add_argument("repo")
    remove.set_defaults(func=cmd_remove)

    listing = sub.add_parser("list", help="list registered projects")
    listing.set_defaults(func=cmd_list)

    collect = sub.add_parser("collect", help="write panel data")
    collect.add_argument("--out")
    collect.add_argument("--fetch", action="store_true")
    collect.add_argument("--delegate")
    collect.set_defaults(func=cmd_collect)

    watch = sub.add_parser("watch", help="collect when something changed")
    watch.add_argument("--out")
    watch.add_argument("--interval", type=float, default=2.0)
    watch.add_argument("--fetch-every", type=float, default=120.0, dest="fetch_every")
    watch.add_argument("--delegate")
    watch.set_defaults(func=cmd_watch)

    panel = sub.add_parser("panel", help="install or inspect the macOS panel service")
    panel_sub = panel.add_subparsers(dest="panel_command", required=True)
    panel_install = panel_sub.add_parser("install", help="install and load the service")
    panel_install.add_argument("--aideck", required=True)
    panel_install.add_argument("--port", default=str(DEFAULT_PANEL_PORT))
    panel_install.set_defaults(func=cmd_panel_install)
    panel_uninstall = panel_sub.add_parser("uninstall", help="unload and remove the service")
    panel_uninstall.set_defaults(func=cmd_panel_uninstall)
    panel_status = panel_sub.add_parser("status", help="print the panel service state")
    panel_status.add_argument("--json", action="store_true")
    panel_status.set_defaults(func=cmd_panel_status)

    status = sub.add_parser("status", help="print each project's progress")
    status.add_argument("--json", action="store_true")
    status.add_argument("--delegate")
    status.set_defaults(func=cmd_status)
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if hasattr(args, "out") and not args.out:
        args.out = str(default_out_dir())
    try:
        return args.func(args)
    except BrokenPipeError:
        return 0


if __name__ == "__main__":
    sys.exit(main())

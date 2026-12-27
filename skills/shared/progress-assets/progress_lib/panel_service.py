"""Install, uninstall and status of the macOS panel service."""

import json
import os
import shutil
import sys
import time
from pathlib import Path

from progress_panel import (
    PANEL_WATCH_COLLECT, PanelError, http_answers, install_interpreter, job_failed, job_running,
    job_summary, panel_bootout, panel_bootstrap, panel_label_info, panel_label_loaded,
    panel_platform_error, start_limit, wait_until_running,
)

from progress_lib.registry import write_atomic
from progress_lib.panel_files import (
    PANEL_OUTPUT_NAMES, PANEL_SCHEMA_VERSION, PANEL_SERVICE_LABEL, PANEL_WATCH_LABEL,
    ensure_panel_dir, load_panel_state, panel_bootstrap_command, panel_client_dir,
    panel_data_dir, panel_desired_files, panel_home, panel_launch_agents_dir, panel_logs_dir,
    panel_plist_path, panel_progress_dir, panel_refusal, panel_state_path,
    panel_symlink_refusal, remove_panel_dirs, report_left_dirs, save_panel_state, sha256_bytes,
    sha256_file, validate_panel_state,
)


def load_valid_panel_state():
    state = load_panel_state()
    if state is not None:
        validate_panel_state(state)
    return state


def panel_install_target(args):
    try:
        port = int(args.port)
    except (TypeError, ValueError):
        port = None
    if port is None or isinstance(port, bool) or not 1024 <= port <= 65535:
        print("progress panel: invalid port %r (use 1024-65535)" % args.port,
              file=sys.stderr)
        return None
    aideck = Path(args.aideck).expanduser()
    try:
        aideck = aideck.resolve()
    except OSError:
        pass
    if not aideck.is_file():
        print("progress panel: --aideck is not a file: %s" % aideck, file=sys.stderr)
        return None
    client_index = panel_client_dir(aideck) / "index.html"
    if not client_index.is_file():
        print("progress panel: %s is not a file; build the aiDeck with npm run build"
              % client_index, file=sys.stderr)
        return None
    if shutil.which("node") is None:
        print("progress panel: node was not found on PATH", file=sys.stderr)
        return None
    return port, aideck


def panel_install_plan(aideck, port, state, python):
    desired, plists = panel_desired_files(aideck, port, python)
    refusal = panel_symlink_refusal() or panel_refusal(desired, state)
    plan = {"port": port, "aideck": aideck, "state": state, "desired": desired,
            "hashes": {path: sha256_bytes(data) for path, data in desired.items()},
            "watch_plist": plists[0], "service_plist": plists[1]}
    return plan, refusal


def panel_data_refusal(plan):
    if plan["state"] is not None:
        return None
    for name in PANEL_OUTPUT_NAMES:
        item = panel_data_dir() / ("%s.json" % name)
        if os.path.lexists(item):
            return ("%s already exists and was not created by panel install; "
                    "move it away and run install again "
                    "(the watch service recreates it)" % item)
    return None


def panel_same_install(plan):
    state = plan["state"]
    if state is None or state.get("files") != plan["hashes"]:
        return False
    for path, digest in plan["hashes"].items():
        if not Path(path).is_file() or sha256_file(path) != digest:
            return False
    return (state.get("port") == plan["port"]
            and state.get("aideck") == str(plan["aideck"]))


def panel_require_running(labels):
    seen = wait_until_running(labels, panel_label_info, start_limit())
    down = [label for label in labels if not job_running(seen.get(label))]
    if down:
        raise PanelError(
            "launchd job did not start: "
            + "; ".join("%s: %s" % (label, job_summary(seen.get(label)))
                        for label in down)
        )


def panel_load_missing(plan):
    for label, plist in ((PANEL_WATCH_LABEL, plan["watch_plist"]),
                         (PANEL_SERVICE_LABEL, plan["service_plist"])):
        if not panel_label_loaded(label):
            panel_bootstrap(plist)
    panel_require_running([PANEL_WATCH_LABEL, PANEL_SERVICE_LABEL])


def panel_loaded_before(plan):
    if plan["state"] is not None:
        return [label for label in (PANEL_WATCH_LABEL, PANEL_SERVICE_LABEL)
                if panel_label_loaded(label)], None
    for label in (PANEL_WATCH_LABEL, PANEL_SERVICE_LABEL):
        if panel_label_loaded(label):
            return [], ("progress panel: %s is already loaded; refusing to install"
                        % label)
    return [], None


def panel_read_prior(plan):
    prior_files = {}
    for path in plan["desired"]:
        if Path(path).is_file():
            prior_files[path] = Path(path).read_bytes()
    prior_state = None
    if panel_state_path().is_file():
        prior_state = panel_state_path().read_bytes()
    plan["prior_files"] = prior_files
    plan["prior_state"] = prior_state


def panel_stop_old(plan):
    down_old: list[str] = []
    if plan["state"] is None:
        return down_old, None
    try:
        for label in (PANEL_WATCH_LABEL, PANEL_SERVICE_LABEL):
            if panel_bootout(label):
                down_old.append(label)
    except PanelError as exc:
        return down_old, str(exc)
    return down_old, None


def panel_write_install(plan):
    created_dirs = plan["created_dirs"]
    for directory in (panel_progress_dir(), panel_logs_dir(), panel_home(),
                      panel_data_dir(), panel_launch_agents_dir()):
        ensure_panel_dir(directory, created_dirs)
    for path, data in plan["desired"].items():
        write_atomic(path, data)
    previous_dirs = []
    state = plan["state"]
    if state is not None and isinstance(state.get("createdDirs"), list):
        previous_dirs = [str(item) for item in state["createdDirs"]]
    save_panel_state({"schemaVersion": PANEL_SCHEMA_VERSION, "port": plan["port"],
                      "aideck": str(plan["aideck"]), "files": plan["hashes"],
                      "createdDirs": sorted(set(previous_dirs + created_dirs))})
    for label, plist in ((PANEL_WATCH_LABEL, plan["watch_plist"]),
                         (PANEL_SERVICE_LABEL, plan["service_plist"])):
        panel_bootstrap(plist)
        plan["bootstrapped"].append(label)
    panel_require_running([PANEL_WATCH_LABEL, PANEL_SERVICE_LABEL])


def panel_reverse_bootstrapped(bootstrapped):
    rolled_back = set()
    rollback_error = None
    for label in reversed(bootstrapped):
        try:
            panel_bootout(label)
        except PanelError as exc:
            rollback_error = exc
            break
        rolled_back.add(label)
    return rolled_back, rollback_error


def panel_keep_failed_state(plan):
    previous_dirs = []
    state = plan["state"]
    if state is not None and isinstance(state.get("createdDirs"), list):
        previous_dirs = [str(item) for item in state["createdDirs"]]
    try:
        files_now = {}
        for path in plan["desired"]:
            item = Path(path)
            if item.is_file() and not item.is_symlink():
                files_now[path] = sha256_file(item)
        save_panel_state({"schemaVersion": PANEL_SCHEMA_VERSION, "port": plan["port"],
                          "aideck": str(plan["aideck"]), "files": files_now,
                          "createdDirs": sorted(set(previous_dirs + plan["created_dirs"]))})
    except (OSError, PanelError, ValueError) as state_exc:
        print("progress panel: cannot write the panel state: %s" % state_exc,
              file=sys.stderr)


def panel_report_failed_rollback(exc, rollback_error, bootstrapped,
                                 rolled_back, loaded_before):
    print("progress panel: install failed: %s; then bootout failed: %s"
          % (exc, rollback_error), file=sys.stderr)
    for label in bootstrapped:
        if label in rolled_back:
            continue
        print("progress panel: %s is still loaded; run launchctl bootout gui/%d/%s"
              % (label, os.getuid(), label), file=sys.stderr)
    for label in loaded_before:
        try:
            if panel_label_loaded(label):
                continue
        except PanelError:
            continue
        print("progress panel: %s is down; run %s"
              % (label, panel_bootstrap_command(label)), file=sys.stderr)
    print("progress panel: the panel files were kept; run `panel uninstall` afterwards",
          file=sys.stderr)


def panel_restore_install(plan, loaded_before):
    for path, data in plan["prior_files"].items():
        try:
            write_atomic(path, data)
        except OSError:
            pass
    for path in plan["desired"]:
        if path not in plan["prior_files"]:
            try:
                Path(path).unlink()
            except OSError:
                pass
    try:
        if plan["prior_state"] is None:
            panel_state_path().unlink()
        else:
            write_atomic(panel_state_path(), plan["prior_state"])
    except OSError:
        pass
    left = remove_panel_dirs(plan["created_dirs"])
    down = []
    for label in loaded_before:
        try:
            panel_bootstrap(panel_plist_path(label))
        except PanelError:
            down.append(label)
    return down, left


def panel_install_failed(plan, exc, loaded_before):
    bootstrapped = plan["bootstrapped"]
    rolled_back, rollback_error = panel_reverse_bootstrapped(bootstrapped)
    if rollback_error is not None:
        panel_keep_failed_state(plan)
        panel_report_failed_rollback(
            exc, rollback_error, bootstrapped, rolled_back, loaded_before)
        return 1
    down, left = panel_restore_install(plan, loaded_before)
    print("progress panel: install failed: %s" % exc, file=sys.stderr)
    if down:
        print("progress panel: %s down; run %s"
              % (", ".join(down),
                 " and ".join(panel_bootstrap_command(label) for label in down)),
              file=sys.stderr)
    report_left_dirs(left)
    return 1


def cmd_panel_install(args):
    problem = panel_platform_error()
    if problem:
        print(problem, file=sys.stderr)
        return 2
    target = panel_install_target(args)
    if target is None:
        return 1
    port, aideck = target
    python = install_interpreter()
    try:
        state = load_valid_panel_state()
    except PanelError as exc:
        print("progress panel: %s" % exc, file=sys.stderr)
        return 1
    plan, refusal = panel_install_plan(aideck, port, state, python)
    refusal = refusal or panel_data_refusal(plan)
    if refusal:
        print("progress panel: %s" % refusal, file=sys.stderr)
        return 1
    if panel_same_install(plan):
        try:
            panel_load_missing(plan)
        except PanelError as exc:
            print("progress panel: %s" % exc, file=sys.stderr)
            return 1
        print("panel already installed on port %d" % port)
        return 0
    try:
        loaded_before, load_error = panel_loaded_before(plan)
    except PanelError as exc:
        print("progress panel: %s" % exc, file=sys.stderr)
        return 1
    if load_error:
        print(load_error, file=sys.stderr)
        return 1
    try:
        panel_read_prior(plan)
    except OSError as exc:
        print("progress panel: cannot read the previous panel files; "
              "nothing was stopped: %s" % exc, file=sys.stderr)
        return 1
    down_old, stop_error = panel_stop_old(plan)
    if stop_error:
        print("progress panel: %s" % stop_error, file=sys.stderr)
        if down_old:
            print("progress panel: %s is down; run %s"
                  % (", ".join(down_old),
                     " and ".join(panel_bootstrap_command(label)
                                  for label in down_old)),
                  file=sys.stderr)
        return 1
    plan["created_dirs"] = []
    plan["bootstrapped"] = []
    try:
        panel_write_install(plan)
    except Exception as exc:
        return panel_install_failed(plan, exc, loaded_before)
    print("panel installed on http://127.0.0.1:%d" % port)
    return 0


def panel_bootout_installed():
    down = []
    try:
        for label in (PANEL_WATCH_LABEL, PANEL_SERVICE_LABEL):
            if panel_bootout(label):
                down.append(label)
    except PanelError as exc:
        return down, str(exc)
    return down, None


def panel_remove_logs():
    failed = False
    for label in (PANEL_WATCH_LABEL, PANEL_SERVICE_LABEL):
        item = panel_logs_dir() / ("%s.log" % label)
        try:
            item.unlink()
        except FileNotFoundError:
            pass
        except OSError as exc:
            print("progress panel: cannot remove %s: %s" % (item, exc),
                  file=sys.stderr)
            failed = True
    return failed


def panel_remove_state_files(files):
    failed = False
    for path, digest in files.items():
        item = Path(path)
        if not os.path.lexists(item):
            continue
        try:
            current = sha256_file(item)
        except OSError as exc:
            print("progress panel: kept %s: %s" % (item, exc), file=sys.stderr)
            failed = True
            continue
        if current != digest:
            print("progress panel: kept %s (its content changed)" % item,
                  file=sys.stderr)
            continue
        try:
            item.unlink()
        except OSError as exc:
            print("progress panel: cannot remove %s: %s" % (item, exc),
                  file=sys.stderr)
            failed = True
    return failed


def panel_remove_data_files():
    failed = False
    for name in PANEL_OUTPUT_NAMES:
        try:
            (panel_data_dir() / ("%s.json" % name)).unlink()
        except FileNotFoundError:
            pass
        except OSError as exc:
            print("progress panel: cannot remove %s: %s" % (name, exc),
                  file=sys.stderr)
            failed = True
    return failed


def panel_remove_state():
    try:
        panel_state_path().unlink()
    except FileNotFoundError:
        return None
    except OSError as exc:
        return "cannot remove %s: %s" % (panel_state_path(), exc)
    return None


def panel_state_created_dirs(state):
    return [str(item) for item in (state.get("createdDirs") or [])]


def cmd_panel_uninstall(args):
    problem = panel_platform_error()
    if problem:
        print(problem, file=sys.stderr)
        return 2
    try:
        state = load_valid_panel_state()
    except PanelError as exc:
        print("progress panel: %s" % exc, file=sys.stderr)
        return 1
    if state is None:
        print("panel: nothing is installed")
        return 0
    refusal = panel_symlink_refusal()
    if refusal:
        print("progress panel: %s" % refusal, file=sys.stderr)
        return 1
    down, stop_error = panel_bootout_installed()
    if stop_error:
        print("progress panel: %s" % stop_error, file=sys.stderr)
        if down:
            print("progress panel: %s is down; the state was kept" % ", ".join(down),
                  file=sys.stderr)
        return 1
    failed = panel_remove_logs()
    files = state.get("files") if isinstance(state.get("files"), dict) else {}
    if panel_remove_state_files(files):
        failed = True
    created_dirs = panel_state_created_dirs(state)
    if str(panel_data_dir()) in created_dirs:
        if panel_remove_data_files():
            failed = True
    if failed:
        print("progress panel: uninstall incomplete; the state was kept",
              file=sys.stderr)
        return 1
    error = panel_remove_state()
    if error:
        print("progress panel: %s" % error, file=sys.stderr)
        return 1
    left = remove_panel_dirs(created_dirs)
    print("panel uninstalled")
    report_left_dirs(left)
    return 0


def panel_status_labels():
    labels = {}
    for label in (PANEL_WATCH_LABEL, PANEL_SERVICE_LABEL):
        info = panel_label_info(label)
        value = {"loaded": info is not None, "state": None, "job_state": None,
                 "last_exit_code": None, "penalty_box": False}
        if info:
            value.update(info)
        labels[label] = value
    return labels


def panel_status_problems(state, labels, age):
    problems = []
    for label, value in labels.items():
        if value["loaded"] and job_failed(value):
            problems.append("%s: %s" % (label, job_summary(value)))
    if state and job_running(labels[PANEL_WATCH_LABEL]):
        if age is None or age > 3 * PANEL_WATCH_COLLECT:
            when = "missing" if age is None else "%ds old" % int(age)
            problems.append(
                "projetos.json is %s; the watch job has not collected in "
                "three %ss intervals" % (when, PANEL_WATCH_COLLECT)
            )
    port = state.get("port") if state else None
    if port:
        url = "http://127.0.0.1:%s/" % port
        if not http_answers(url):
            problems.append("panel HTTP did not answer at %s within 3s" % url)
    return problems


def cmd_panel_status(args):
    problem = panel_platform_error()
    if problem:
        print(problem, file=sys.stderr)
        return 2
    try:
        state = load_panel_state()
    except PanelError as exc:
        print("progress panel: %s" % exc, file=sys.stderr)
        return 1
    port = state.get("port") if isinstance(state, dict) else None
    url = "http://127.0.0.1:%s" % port if port else None
    try:
        labels = panel_status_labels()
    except PanelError as exc:
        print("progress panel: %s" % exc, file=sys.stderr)
        return 1
    projetos = panel_data_dir() / "projetos.json"
    age = None
    try:
        mtime = time.strftime(
            "%Y-%m-%dT%H:%M:%S", time.localtime(projetos.stat().st_mtime)
        )
        age = time.time() - projetos.stat().st_mtime
    except OSError:
        mtime = None
    problems = panel_status_problems(state, labels, age)
    result = {
        "installed": bool(state),
        "port": port,
        "url": url,
        "labels": labels,
        "projetos": {"path": str(projetos), "mtime": mtime},
        "problems": problems,
    }
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print("panel: %s" % ("installed" if state else "not installed"))
        if port:
            print("port: %s" % port)
            print("url: %s" % url)
        for label, value in labels.items():
            print("%s: %s" % (
                label, job_summary(value) if value["loaded"] else "not loaded"
            ))
        print("projetos.json: %s" % (mtime or "missing"))
    for line in problems:
        print("progress panel: %s" % line, file=sys.stderr)
    return 1 if problems else 0

#!/usr/bin/env python3
"""launchd and interpreter helpers for the progress panel.

The collector stays one flat script; this module holds the parts that can be
tested without touching launchd: the interpreter choice, the launchctl print
parser and the bounded start wait.
"""

import http.client
import os
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any

PANEL_WATCH_INTERVAL = 2
PANEL_WATCH_COLLECT = 60
PANEL_START_LIMIT = 10.0
PANEL_POLL = 0.2
PANEL_HTTP_TIMEOUT = 3.0
VOLUME_ROOT = "/Volumes"


class PanelError(Exception):
    """A panel install/uninstall step failed."""


def panel_launchctl():
    return os.environ.get("PROGRESS_LAUNCHCTL") or "launchctl"


def panel_platform_error():
    if sys.platform == "darwin" or os.environ.get("PROGRESS_LAUNCHCTL"):
        return None
    return (
        "progress panel: launchd is only available on macOS; "
        "set PROGRESS_LAUNCHCTL to a launchctl path when testing"
    )


def run_launchctl(args, timeout=15):
    command = [panel_launchctl(), *args]
    try:
        return subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise PanelError("cannot run %s: %s" % (command[0], exc))


def penalty_box_property(value):
    """True when a `properties =` value carries the running penalty box flag.

    Newer launchd prints the job flags flat (`properties = keepalive |
    runatload | penalty box`); older versions print a dictionary
    (`properties = { penalty box = 1 }`), whose inner line the loop reads on
    its own.
    """
    text = value.strip().strip("{}").strip()
    for item in text.split("|"):
        name, sep, setting = item.partition("=")
        if name.strip() != "penalty box":
            continue
        if not sep:
            return True
        setting = setting.strip().strip("{}").strip().lower()
        return setting in ("true", "yes", "1")
    return False


def parse_launchctl_print(text):
    """Read one job's `launchctl print` output.

    The domain listing writes `(pe)` next to many healthy services, so it is
    not the penalty box; a job's own print carries the flag in its
    `properties` line or in the older `penalty box = 1` dictionary.
    """
    info: dict[str, Any] = {"state": None, "job_state": None,
                            "last_exit_code": None, "penalty_box": False}
    depth = 0
    own_depth = 0
    for raw in (text or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        if line == "}":
            depth = max(0, depth - 1)
            continue
        key, sep, value = line.partition("=")
        if not sep:
            if line == "penalty box":
                info["penalty_box"] = True
            continue
        key = key.strip()
        value = value.strip()
        opens = value.endswith("{")
        at_own_level = depth == own_depth
        if at_own_level:
            if key == "state":
                info["state"] = value
            elif key == "job state":
                info["job_state"] = value
            elif key == "last exit code":
                info["last_exit_code"] = value
        if key == "penalty box":
            info["penalty_box"] = value.lower() in ("true", "yes", "1")
        elif key == "properties" and penalty_box_property(value):
            info["penalty_box"] = True
        if opens:
            if depth == 0:
                own_depth = 1
            depth += 1
    return info


def panel_label_info(label, run=None):
    run = run or run_launchctl
    result = run(["print", "gui/%d/%s" % (os.getuid(), label)])
    output = "%s\n%s" % (result.stdout or "", result.stderr or "")
    if result.returncode == 0:
        return parse_launchctl_print(result.stdout or "")
    if result.returncode == 113 or "Could not find service" in output:
        return None
    detail = (result.stderr or result.stdout or "").strip()
    raise PanelError(
        "launchctl print failed for %s%s"
        % (label, ": " + detail if detail else "")
    )


def panel_label_loaded(label):
    return panel_label_info(label) is not None


def panel_bootstrap(plist, run=None, sleep=None):
    run = run or run_launchctl
    sleep = sleep or time.sleep
    attempts = 3
    for attempt in range(attempts):
        result = run(["bootstrap", "gui/%d" % os.getuid(), str(plist)])
        if result.returncode == 0:
            return
        if result.returncode != 5 or attempt == attempts - 1:
            detail = (result.stderr or result.stdout or "").strip()
            raise PanelError(
                "launchctl bootstrap failed for %s%s"
                % (plist, ": " + detail if detail else "")
            )
        sleep(1)


def panel_bootout(label, run=None, info=None, clock=None, sleep=None):
    run = run or run_launchctl
    info = info or (lambda name: panel_label_info(name, run=run))
    clock = clock or time.monotonic
    sleep = sleep or time.sleep
    if info(label) is None:
        return False
    result = run(["bootout", "gui/%d/%s" % (os.getuid(), label)])
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()
        raise PanelError(
            "launchctl bootout failed for %s%s"
            % (label, ": " + detail if detail else "")
        )
    limit = start_limit()
    deadline = clock() + limit
    while info(label) is not None:
        now = clock()
        if now >= deadline:
            raise PanelError(
                "launchctl bootout of %s did not finish within %ss"
                % (label, limit)
            )
        sleep(min(PANEL_POLL, max(0.0, deadline - now)))
    return True


def job_failed(info):
    if not info:
        return False
    return (
        info.get("job_state") == "spawn failed"
        or info.get("state") == "spawn failed"
        or bool(info.get("penalty_box"))
    )


def job_running(info):
    if not info or job_failed(info):
        return False
    return info.get("state") == "running" or info.get("job_state") == "running"


def job_summary(info):
    if not info:
        return "not loaded"
    parts = [
        "state=%s" % (info.get("state") or "unknown"),
        "job state=%s" % (info.get("job_state") or "unknown"),
        "last exit code=%s" % (info.get("last_exit_code") or "unknown"),
    ]
    if info.get("penalty_box"):
        parts.append("penalty box")
    return ", ".join(parts)


def start_limit(environ=None):
    environ = os.environ if environ is None else environ
    raw = environ.get("PROGRESS_PANEL_START_TIMEOUT")
    if raw is None:
        return PANEL_START_LIMIT
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return PANEL_START_LIMIT
    return value if value >= 0 else PANEL_START_LIMIT


def wait_until_running(labels, info, limit=None, clock=None, sleep=None):
    clock = clock or time.monotonic
    sleep = sleep or time.sleep
    deadline = clock() + (start_limit() if limit is None else limit)
    pending = list(labels)
    seen = {}
    while True:
        for label in list(pending):
            seen[label] = info(label)
            if job_running(seen[label]):
                pending.remove(label)
        now = clock()
        if not pending or now >= deadline:
            return seen
        sleep(min(PANEL_POLL, max(0.0, deadline - now)))


def path_in_volumes(path):
    if not path:
        return False
    text = os.path.normpath(str(path))
    return text == VOLUME_ROOT or text.startswith(VOLUME_ROOT + os.sep)


def interpreter_can_run(python, script=None):
    script = str(script or Path(__file__).resolve().with_name("progress.py"))
    try:
        result = subprocess.run(
            [python, script, "--help"],
            capture_output=True,
            timeout=10,
            stdin=subprocess.DEVNULL,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0


def choose_interpreter(environ=None, executable=None, fallback="/usr/bin/python3",
                       can_run=None):
    environ = os.environ if environ is None else environ
    executable = sys.executable if executable is None else executable
    explicit = environ.get("PROGRESS_PYTHON")
    if explicit:
        return explicit
    if executable and not path_in_volumes(executable):
        return executable
    can_run = can_run or interpreter_can_run
    if fallback and Path(fallback).is_file() and can_run(fallback):
        return fallback
    return executable or "python3"


def install_interpreter(environ=None, executable=None):
    """Choose the watch interpreter once per install and warn if it is ad-hoc."""
    python = choose_interpreter(environ=environ, executable=executable)
    if path_in_volumes(python):
        print(
            "progress panel: watch interpreter %s is under /Volumes/; "
            "set PROGRESS_PYTHON to an interpreter outside it" % python,
            file=sys.stderr,
        )
    return python


def http_answers(url, timeout=PANEL_HTTP_TIMEOUT):
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "http" or not parsed.hostname:
        return False
    connection = http.client.HTTPConnection(
        parsed.hostname, parsed.port, timeout=timeout
    )
    try:
        connection.request("GET", parsed.path or "/")
        connection.getresponse()
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()
    return True


def write_collected(write, out_dir, **kwargs):
    """Write a collection and refresh its mtime even when bytes are equal."""
    result = write(out_dir, **kwargs)
    Path(out_dir, "projetos.json").touch()
    return result

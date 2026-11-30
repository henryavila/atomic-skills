"""`workstream wait-ci`: wait for the pull requests of the workstream to settle.

The command is for the last step of a card: the checks are the only thing left,
so a hook can wait in the background and wake the session when they finish.
It reads the state and never writes an event or a file.
"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

from delegate_lib.core import usage_error
from delegate_lib.ws_state import is_integrated, last_run
from delegate_lib.ws_store import read_runs

PENDING = "pending"
UNKNOWN = "unknown"
GH_FIELDS = "number,state,url,statusCheckRollup"
GH_TIMEOUT = 15
FAILED = frozenset({"FAILURE", "ERROR", "CANCELLED", "TIMED_OUT",
                    "ACTION_REQUIRED", "STALE"})
GREEN = frozenset({"SUCCESS", "NEUTRAL", "SKIPPED"})


def _upper(value):
    return str(value or "").upper()


def _check_state(check):
    """`failed`, `pending`, `green` or `unknown` for one `statusCheckRollup` entry."""
    if not isinstance(check, dict):
        return UNKNOWN
    conclusion = _upper(check.get("conclusion"))
    state = _upper(check.get("state"))
    status = _upper(check.get("status"))
    if conclusion in FAILED or state in FAILED:
        return "failed"
    if status and status != "COMPLETED":
        return PENDING
    if state in ("PENDING", "EXPECTED"):
        return PENDING
    if conclusion in GREEN or state == "SUCCESS":
        return "green"
    return UNKNOWN


def _reduce_rows(rows):
    """`(value, url)` from `gh pr list --json ...` rows."""
    if not isinstance(rows, list) or not rows:
        return "no_pr", ""
    row = rows[0]
    if not isinstance(row, dict):
        return UNKNOWN, ""
    url = str(row.get("url") or "")
    state = _upper(row.get("state"))
    if state == "MERGED":
        return "merged", url
    if state == "CLOSED":
        return "closed", url
    if state != "OPEN":
        return UNKNOWN, url
    checks = row.get("statusCheckRollup")
    if not isinstance(checks, list) or not checks:
        return PENDING, url
    values = [_check_state(check) for check in checks]
    if "failed" in values:
        return "failed", url
    if PENDING in values:
        return PENDING, url
    if all(value == "green" for value in values):
        return "green", url
    return UNKNOWN, url


def pull_request_state(cwd, branch):
    """`(value, url)` of the pull request whose head is `branch`.

    The one reader of a pull request: it depends on the branch and on the
    executable (`DELEGATE_GH`, else `gh`), never on the workstream. A missing
    executable, a failed call or unreadable JSON is `unknown`.
    """
    command = [os.environ.get("DELEGATE_GH") or "gh", "pr", "list",
               "--head", str(branch), "--state", "all", "--json", GH_FIELDS,
               "--limit", "1"]
    try:
        result = subprocess.run(command, cwd=str(cwd), capture_output=True,
                                text=True, timeout=GH_TIMEOUT)
    except (OSError, subprocess.TimeoutExpired):
        return UNKNOWN, ""
    if result.returncode != 0:
        return UNKNOWN, ""
    try:
        rows = json.loads(result.stdout or "[]")
    except ValueError:
        return UNKNOWN, ""
    return _reduce_rows(rows)


def delivered_cards(definition, items, facts):
    """Cards with a branch, a delivered pipeline outcome and no integration yet."""
    home = Path(facts["home"])
    runs = facts.get("runs") or []
    found = []
    for item in items:
        if item.get("type") != "card" or not item.get("branch"):
            continue
        run = last_run(runs, item.get("id"))
        if not run or run.get("event") != "run_ended" or not run.get("outcome"):
            continue
        if is_integrated(home, item, definition.get("integration_ref")):
            continue
        found.append(item)
    return found


def _poll(cards, home):
    return {item["id"]: pull_request_state(home, item["branch"]) for item in cards}


def _settled(results):
    return all(value != PENDING for value, _ in results.values())


def _failed_everywhere(results):
    return all(value == UNKNOWN for value, _ in results.values())


def _report_changes(cards, first, current):
    for item in cards:
        value, url = current[item["id"]]
        if first[item["id"]][0] == PENDING and value != PENDING:
            print("%s %s %s" % (item["id"], value, url), file=sys.stderr)


def _wait(cards, home, timeout, interval):
    """Exit code of the wait: 2 when a pending pull request changed, else 0."""
    first = _poll(cards, home)
    if _failed_everywhere(first) or _settled(first):
        return 0
    deadline = time.monotonic() + timeout
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return 0
        try:
            time.sleep(min(interval, remaining))
        except KeyboardInterrupt:
            return 0
        if time.monotonic() >= deadline:
            return 0
        current = _poll(cards, home)
        if _failed_everywhere(current):
            return 0
        if not _settled(current):
            continue
        _report_changes(cards, first, current)
        return 2


def _interval(a):
    raw = os.environ.get("DELEGATE_WS_WAIT_INTERVAL")
    if raw:
        try:
            value = float(raw)
        except ValueError:
            value = 0
        if value > 0:
            return value
    return float(a.interval)


def cmd_wait_ci(a):
    if a.timeout <= 0:
        usage_error("--timeout must be a positive integer")
    if a.interval <= 0:
        usage_error("--interval must be a positive integer")
    # Imported here: the parser module imports this one to register the command.
    from delegate_lib.ws_cli import load_workstream, require_slug, resolve_workstream

    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    _, _, definition, items, _ = load_workstream(slug, home, ws_id)
    cards = delivered_cards(definition, items,
                            {"home": home, "runs": read_runs(slug, ws_id)})
    if not cards:
        return
    sys.exit(_wait(cards, home, a.timeout, _interval(a)))

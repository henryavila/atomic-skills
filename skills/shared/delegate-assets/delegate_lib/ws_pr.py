"""Pull request facts of a delivered card, read with one `gh` call.

The runner treats the answer as a fact, never as an error: a missing `gh`, a
failed command, a timeout or bad JSON becomes `unknown`, so a status or a next
never breaks because GitHub could not be reached.
"""
import json
import os
import subprocess
from typing import Any, Dict

UNKNOWN = {"ci": "unknown", "url": None, "number": None}
FAILED_CONCLUSIONS = frozenset({"FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"})
GREEN_CONCLUSIONS = frozenset({"SUCCESS", "NEUTRAL", "SKIPPED"})
FAILED_STATES = frozenset({"FAILURE", "ERROR"})
GREEN_STATES = frozenset({"SUCCESS"})
GH_TIMEOUT_SECONDS = 15
PR_FIELDS = "number,state,url,mergeable,headRefOid,statusCheckRollup"


def gh_executable():
    """The `gh` command to run: `DELEGATE_GH` when set, else `gh`."""
    return os.environ.get("DELEGATE_GH") or "gh"


def _check_fact(check):
    if not isinstance(check, dict):
        return "pending"
    status = check.get("status")
    if status is not None:
        if status != "COMPLETED":
            return "pending"
        conclusion = str(check.get("conclusion") or "").upper()
        if conclusion in FAILED_CONCLUSIONS:
            return "failed"
        return "green" if conclusion in GREEN_CONCLUSIONS else "pending"
    state = str(check.get("state") or "").upper()
    if state in FAILED_STATES:
        return "failed"
    return "green" if state in GREEN_STATES else "pending"


def _checks_fact(checks):
    facts = [_check_fact(check) for check in checks] if isinstance(checks, list) else []
    if "failed" in facts:
        return "ci_failed"
    if "pending" in facts:
        return "ci_pending"
    return "ci_green"


def _head_checks(checks):
    """The checks of the pull request's head; `none` when nothing really passed."""
    fact = _checks_fact(checks)
    passed = any(isinstance(check, dict) and "SUCCESS" in (check.get("conclusion"), check.get("state"))
                 for check in checks or [])
    return "none" if fact == "ci_green" and not passed else fact


def reduce_pull_requests(rows: Any) -> Dict[str, Any]:
    """One reduced fact from the `gh pr list` answer."""
    if not isinstance(rows, list):
        return dict(UNKNOWN)
    if not rows:
        return {"ci": "no_pr", "url": None, "number": None}
    pull = rows[0] if isinstance(rows[0], dict) else {}
    fact = {"url": pull.get("url"), "number": pull.get("number")}
    if pull.get("headRefOid"):
        fact.update(head=pull["headRefOid"], checks=_head_checks(pull.get("statusCheckRollup")))
    state = str(pull.get("state") or "").upper()
    if state == "MERGED":
        fact["ci"] = "merged"
    elif state == "CLOSED":
        fact["ci"] = "closed"
    elif state == "OPEN":
        fact["ci"] = _checks_fact(pull.get("statusCheckRollup"))
    else:
        fact["ci"] = "unknown"
    return fact


def _gh_list(home, branch):
    try:
        result = subprocess.run(
            [gh_executable(), "pr", "list", "--head", str(branch), "--state", "all",
             "--json", PR_FIELDS, "--limit", "1"],
            cwd=str(home), capture_output=True, text=True, timeout=GH_TIMEOUT_SECONDS)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if result.returncode != 0:
        return None
    try:
        return json.loads(result.stdout)
    except ValueError:
        return None


def pull_request_fact(home, branch) -> Dict[str, Any]:
    """The reduced fact of one branch; every failure is `unknown`."""
    rows = _gh_list(home, branch)
    return dict(UNKNOWN) if rows is None else reduce_pull_requests(rows)


def read_pr_facts(home, items, states) -> Dict[str, Dict[str, Any]]:
    """The fact of every delivered card with a branch, keyed by item id.

    `states` is the answer without pull request facts: a card is delivered when
    its pipeline outcome is `passed`, and an integrated card is never asked.
    """
    facts: Dict[str, Dict[str, Any]] = {}
    for item in items:
        if item.get("type") != "card" or not item.get("branch"):
            continue
        if (states.get(item.get("id")) or {}).get("state") != "passed":
            continue
        facts[item["id"]] = pull_request_fact(home, item["branch"])
    return facts

"""Was the gate red before this work? A failed gate runs once more on the base.

The base is the merge base with the integration branch, in a checkout of its
own that has no installed dependencies. So there are three answers: `green` (the
failure is the work's), `same_failures` (the base fails the same tests) and
`inconclusive`, which changes nothing. The base is called broken only when every
test that failed here is named as failed there too.
"""
import os
import re
from pathlib import Path

from delegate_lib.core import git
from delegate_lib.gate_host import GateSpec, gate_failed, run_gate
from delegate_lib.review_checkout import checkout_at

ANSI = re.compile(r"\x1b\[[0-9;]*m")
DURATION = re.compile(r"\s+\(?[\d.]+ ?m?s\)?$")
# One line per failed test, as the common runners print it.
FAILED_TEST = (
    re.compile(r"^\s*not ok \d+ - (?!.*# (?:TODO|SKIP))(.+?)(?:\s+#.*)?$"),          # TAP
    re.compile(r"^\s*[✖✕×✗]\s+(?!failing tests:)(.+)$"),                       # node, jest, vitest
    re.compile(r"^\s*--- FAIL: (\S+)"),                                         # go
    re.compile(r"^test (\S+) \.\.\. FAILED$"),                                  # cargo
    re.compile(r"^\d+\) (\S+::\S.*)$"),                                         # phpunit
    re.compile(r"^(?:FAIL|ERROR): (.+)$"),                                      # unittest
    re.compile(r"^\s*(?:FAIL|FAILED)\s+(?!\()(.+?)(?: - .*)?$"),                # pytest, pest, vitest
)
# What a checkout without dependencies says; such a run proves nothing.
NO_ENVIRONMENT = re.compile(
    r"ERR_MODULE_NOT_FOUND|cannot find (?:module|package)|ModuleNotFoundError|no module named"
    r"|command not found|tool not installed|environment is not ready|vendor/autoload\.php"
    r"|no such file or directory.*(?:node_modules|vendor|\.venv)", re.IGNORECASE)
MIN_TIMEOUT_S = 300


def failing_tests(text, folder=""):
    """The names of the failed tests in a gate log, paths under `folder` made relative."""
    names = set()
    for line in ANSI.sub("", text).splitlines():
        if folder:
            line = line.replace(folder + "/", "")
        for pattern in FAILED_TEST:
            found = pattern.match(line)
            if found:
                names.add(DURATION.sub("", found[1]).strip())
                break
    return names


def _base_commit(cwd, integration_ref):
    """Where the work left the integration branch. HEAD before the run is no
    answer: a second run of the same card starts on its own failed work."""
    for ref in [integration_ref] if integration_ref else ["origin/HEAD", "origin/main"]:
        if git(cwd, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"):
            return git(cwd, "merge-base", ref, "HEAD")
    return ""


def _names_worktree(command, cwd):
    top = git(cwd, "rev-parse", "--show-toplevel")
    return any(path and path in command for path in {cwd, top, os.path.realpath(cwd)})


def _inconclusive(reason, commit=None):
    return {"result": "inconclusive", "commit": commit, "reason": reason}


def _run_there(st, tree, setup):
    """Run the setup and the gate in the checkout: (the gate's result, why it proves nothing)."""
    log = Path(st.gate_log).with_name(Path(st.gate_log).stem + ".base.log")
    timeout = min(st.a.gate_timeout, max(MIN_TIMEOUT_S, 2 * st.gate_duration_s))
    marker = (st.project, st.task_id)
    if setup:
        prepared: dict = {}
        run_gate(GateSpec(setup, tree, timeout, log.with_suffix(".setup.log"), marker), prepared)
        if gate_failed(prepared):
            return prepared, "the setup command failed in the base checkout"
    result: dict = {}
    run_gate(GateSpec(st.a.gate, tree, timeout, log, marker), result)
    return result, "the gate timed out on the base" if result["timed_out"] else ""


def _compare(here, result, tree, commit):
    log = result["log"]
    if not gate_failed(result):
        return {"result": "green", "commit": commit, "log": log, "reason": "the gate passes on the base"}
    text = Path(log).read_text(errors="replace")
    there = failing_tests(text, tree)
    if NO_ENVIRONMENT.search(text):
        reason = "the base checkout lacks its environment"
    elif not here:
        reason = "no failed test could be read in the gate log"
    elif not here <= there:
        reason = "the base fails for another reason"
    else:
        return {"result": "same_failures", "commit": commit, "log": log, "tests": sorted(here)[:20],
                "reason": "the base fails the same tests"}
    return {**_inconclusive(reason, commit), "log": log}


def judge_on_base(st):
    """What the base says about the gate that failed in `st`; never raises for a failed check."""
    commit = _base_commit(st.cwd, getattr(st.a, "integration_ref", None))
    if not commit or commit == st.gated_head:
        return _inconclusive("no integration branch to compare with")
    if _names_worktree(st.a.gate, st.cwd):
        return _inconclusive("the gate command names the worktree, so it would not test the base", commit)
    here = failing_tests(Path(st.gate_log).read_text(errors="replace"), st.cwd)
    try:
        with checkout_at(st.cwd, commit, always=True) as checkout:
            result, problem = _run_there(st, checkout.cwd, getattr(st.a, "gate_setup", None))
            return _inconclusive(problem, commit) if problem else _compare(here, result, checkout.cwd, commit)
    except (OSError, SystemExit) as exc:
        return _inconclusive("the base could not be checked out: %s" % exc, commit)


def base_line(answer):
    """The summary line of the answer."""
    if answer["result"] == "same_failures":
        return "- gate on the base: the base %s fails the same tests: %s; log: %s" % (
            answer["commit"][:10], ", ".join(answer["tests"]), answer["log"])
    return "- gate on the base: %s (%s)" % (answer["result"], answer["reason"])

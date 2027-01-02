"""`delegate.py workstream batch gate`: the project's `full` gate on the package's final commit."""
import sys
from pathlib import Path

from delegate_lib.config import DEFAULT_GATE_TIMEOUT_S, HOME
from delegate_lib.core import git, usage_error
from delegate_lib.gate_host import GateSpec, gate_failed, gate_note_lines, run_host_gate
from delegate_lib.ws_batch import open_batch
from delegate_lib.ws_cli import load_workstream, open_events
from delegate_lib.ws_quality import gate_command
from delegate_lib.ws_render import write_status_file
from delegate_lib.ws_resolve import require_slug, resolve_workstream
from delegate_lib.ws_store import write_event


def _branch_worktree(home, branch):
    """The worktree that has the package branch checked out; exit 2 without one."""
    path = None
    for line in git(str(home), "worktree", "list", "--porcelain").splitlines():
        if line.startswith("worktree "):
            path = line[len("worktree "):]
        elif line == "branch refs/heads/" + branch:
            return path
    usage_error("no worktree has %s checked out: add one, install its dependencies and run this again" % branch)


def _package(slug, ws_id, home):
    """`(batch id, gate command, worktree)` of the open leva's package."""
    events, _, definition, _, _ = load_workstream(slug, home, ws_id)
    batch = open_batch(events) or {}
    if not batch:
        usage_error("no open batch in this workstream")
    if not batch["package_branch"]:
        usage_error("batch %s was opened without --package-branch" % batch["id"])
    # The close judges the leva by the gate in force at its open.
    command = (batch["quality"] or {}).get("command") or gate_command(definition)
    if not command:
        usage_error("the policy names no quality gate: `workstream policy set --quality-gate <command>`")
    where = _branch_worktree(home, batch["package_branch"])
    if git(where, "status", "--porcelain"):
        usage_error("%s has uncommitted changes: the gate judges a commit" % where)
    return batch["id"], command + " full", where


def cmd_batch_gate(a):
    slug = require_slug()
    ws_id, home = resolve_workstream(slug, a.workstream)
    home = Path(home)
    open_events(home, ws_id)
    batch_id, command, where = _package(slug, ws_id, home)
    head = git(where, "rev-parse", "HEAD")
    log = HOME / "delegate" / "out" / ws_id / ("batch-%s.gate.log" % batch_id)
    log.parent.mkdir(parents=True, exist_ok=True)
    result: dict = {}
    # Outside the lock: a full gate takes as long as the suites do.
    run_host_gate(GateSpec(command, where, a.gate_timeout, log, marker=(ws_id, "batch-" + batch_id)), result)
    if git(where, "rev-parse", "HEAD") != head:
        usage_error("HEAD of %s moved while the gate ran: run it again" % where)
    failed = gate_failed(result)
    write_event(home, ws_id, "batch_gate", {
        "batch": batch_id, "head": head, "command": command,
        "exit": 1 if failed and not result["exit"] else result["exit"],
        "timed_out": result["timed_out"], "duration_s": result["duration_s"]}, write_status_file)
    for line in gate_note_lines(result):
        print(line)
    print("gate of batch %s on %s: %s; log: %s" % (batch_id, head[:10], "failed" if failed else "passed", log))
    sys.exit(1 if failed else 0)


def add_batch_gate_parser(actions):
    gate = actions.add_parser("gate", help="run the project's `full` gate on the package branch and record it")
    gate.add_argument("--gate-timeout", type=int, default=DEFAULT_GATE_TIMEOUT_S, metavar="SECONDS")
    gate.add_argument("--workstream")
    gate.set_defaults(f=cmd_batch_gate)

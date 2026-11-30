"""The one mechanical step `workstream advance` performs for a card.

The state comes from `ws_state`; this module only decides which step that state
calls for and runs it. It never forces: a dirty worktree or an unmerged branch
is a refusal from git, not a flag to add here.
"""
import subprocess
import sys

from delegate_lib.ws_next import (
    MERGE_ON_GREEN, REMOVE_INTEGRATED, agent_does, push_always,
)
from delegate_lib.ws_pr import gh_executable
from delegate_lib.ws_render import write_status_file
from delegate_lib.ws_state import branch_exists, worktree_path
from delegate_lib.ws_store import git_run, last_line, write_event


def advance_step(info, definition):
    """`opened_pr`, `merged`, `cleaned`, or None when the state calls for no step."""
    state = info.get("state")
    if state == "ci":
        ci = info.get("ci")
        if ci == "no_pr" and push_always(definition):
            return "opened_pr"
        if ci == "ci_green" and MERGE_ON_GREEN in agent_does(definition):
            return "merged"
        return None
    if state == "integrated" and REMOVE_INTEGRATED in agent_does(definition):
        return "cleaned"
    return None


def base_branch(integration_ref):
    """The branch part of an integration ref such as `origin/main`."""
    return str(integration_ref or "main").rsplit("/", 1)[-1]


def _failed(result):
    print(last_line(result), file=sys.stderr)
    sys.exit(1)


def _run(args, cwd):
    try:
        return subprocess.run(args, cwd=str(cwd), capture_output=True, text=True)
    except OSError as exc:  # gh missing: report it like a command failure
        return subprocess.CompletedProcess(args, 127, "", str(exc))


def _gh(args, cwd):
    result = _run([gh_executable(), *args], cwd)
    if result.returncode != 0:
        _failed(result)
    lines = result.stdout.strip().splitlines()
    return lines[-1] if lines else ""


def _open_pr(item, home, ws_id, definition):
    branch = str(item.get("branch"))
    worktree = worktree_path(home, item.get("worktree"))
    pushed = git_run(worktree, ["push", "-u", "origin", branch])
    if pushed.returncode != 0:
        _failed(pushed)
    return _gh(["pr", "create", "--head", branch,
                "--base", base_branch(definition.get("integration_ref")),
                "--title", str(item.get("title")),
                "--body", "Workstream %s, item %s." % (ws_id, item.get("id"))], worktree)


def _merge(info, home):
    number = info.get("number")
    if number is None:
        print("delegate: the pull request has no number", file=sys.stderr)
        sys.exit(1)
    result = _gh(["pr", "merge", str(number), "--merge"], home)
    return info.get("url") or result


def _on_integration_ref(home, branch, integration_ref):
    """Whether the branch tip is already on the integration ref."""
    result = git_run(home, ["merge-base", "--is-ancestor", branch,
                            str(integration_ref)])
    return result.returncode == 0


def _clean(item, home, integration_ref):
    """Remove the worktree and the branch, once the branch is on the integration ref.

    `git branch -d` compares against the home HEAD; a card merged into another
    integration ref is refused there, so the ancestor check above is the proof
    and `-D` deletes the branch without asking the home branch. Checked before
    removing anything: a retry with the worktree already gone still deletes the
    branch and records the event.
    """
    worktree = worktree_path(home, item.get("worktree"))
    branch = str(item.get("branch") or "")
    present = branch_exists(home, branch)
    if present and not _on_integration_ref(home, branch, integration_ref):
        print("delegate: branch %s is not on %s" % (branch, integration_ref),
              file=sys.stderr)
        sys.exit(1)
    if item.get("worktree") and worktree.exists():
        removed = git_run(home, ["worktree", "remove", str(worktree)])
        if removed.returncode != 0:
            _failed(removed)
    if present:
        deleted = git_run(home, ["branch", "-D", branch])
        if deleted.returncode != 0:
            _failed(deleted)
    return "removed %s and %s" % (worktree, branch)


def _perform(step, ctx):
    if step == "opened_pr":
        return _open_pr(ctx["item"], ctx["home"], ctx["ws_id"], ctx["definition"])
    if step == "merged":
        return _merge(ctx["info"], ctx["home"])
    return _clean(ctx["item"], ctx["home"], ctx["definition"].get("integration_ref"))


def advance_card(step, ctx):
    """Run one step, commit one `advanced` event and return its result."""
    result = _perform(step, ctx)
    write_event(ctx["home"], ctx["ws_id"], "advanced",
                {"item": ctx["item"].get("id"), "step": step, "result": result},
                write_status_file)
    return result

"""The one mechanical step `workstream advance` performs for a card.

The state comes from `ws_state`; this module only decides which step that state
calls for and runs it. The policy says what the agent does alone; the
operator's captured yes (`--message`) allows that one step once, whatever the
policy says. It never forces: a dirty worktree or an unmerged branch is a
refusal from git, not a flag to add here.
"""
import subprocess
import sys

from delegate_lib.core import usage_error
from delegate_lib.ws_approval import message_sha256, message_text
from delegate_lib.ws_cli import (
    consume_message, load_workstream, next_payload, require_item, writes_open_workstream,
)
from delegate_lib.ws_next import (
    MERGE_ON_GREEN, REMOVE_INTEGRATED, agent_does, policy, push_always,
)
from delegate_lib.ws_pr import gh_executable
from delegate_lib.ws_render import render_next_text, write_status_file
from delegate_lib.ws_state import branch_exists, worktree_path
from delegate_lib.ws_store import git_run, last_line, write_events


def state_step(info):
    """`opened_pr`, `merged`, `cleaned`, or None when the state calls for no step."""
    state = info.get("state")
    if state == "ci":
        return {"no_pr": "opened_pr", "ci_green": "merged"}.get(str(info.get("ci")))
    return "cleaned" if state == "integrated" else None


def policy_allows(step, definition):
    """Whether the policy lets the agent take this step alone."""
    if step == "opened_pr":
        return push_always(definition)
    needed = {"merged": MERGE_ON_GREEN, "cleaned": REMOVE_INTEGRATED}.get(step)
    return needed in agent_does(definition)


def base_branch(integration_ref, remotes=("origin",)):
    """The branch an integration ref names: `release/x` for `origin/release/x`.

    Only the name of a remote is taken off, so a branch keeps its own slashes.
    """
    ref = str(integration_ref or "main")
    for prefix in ("refs/heads/", "refs/remotes/"):
        ref = ref.removeprefix(prefix)
    for remote in sorted(remotes, key=len, reverse=True):
        if ref.startswith(remote + "/"):
            return ref[len(remote) + 1:]
    return ref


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
    remotes = git_run(worktree, ["remote"]).stdout.split()
    return _gh(["pr", "create", "--head", branch,
                "--base", base_branch(definition.get("integration_ref"), remotes),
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


def _refuse(message, next_text):
    print("delegate: " + message, file=sys.stderr)
    print(next_text, file=sys.stderr)
    sys.exit(2)


def _consent(message, definition):
    """The fields that bind the step to the operator's captured words."""
    fields = {"message": {"id": str(message["id"]), "sha256": message_sha256(message)}}
    if policy(definition).get("store_messages"):
        fields["text"] = message_text(message)
    return fields


@writes_open_workstream
def cmd_advance(a, slug, ws_id, home):
    """Run one step under the event lock and commit its `advanced` event.

    The pull request is read here, so the merge acts on checks that were green
    in this same command. A failed step exits before the event: the message
    stays usable.
    """
    events, skipped, definition, items, states = load_workstream(
        slug, home, ws_id, with_pr=True)
    item = require_item(items, a.item)
    if item.get("type") != "card":
        usage_error('item "%s" is a %s, not a card' % (a.item, item.get("type")))
    message = None
    if a.message is not None:
        message = consume_message(slug, ws_id, events, a.message)
    info = states.get(a.item) or {}
    step = state_step(info)
    if step is None or not (message or policy_allows(step, definition)):
        next_text = render_next_text(
            next_payload((slug, ws_id, home), (events, skipped, definition, items), states))
        _refuse('item "%s" in state %s calls for no step' % (a.item, info.get("state")), next_text)
    if a.step and a.step != step:
        usage_error("the yes was for %s, but the state now calls for %s; ask again"
                    % (a.step, step))
    result = _perform(step, {"item": item, "info": info, "home": home,
                             "ws_id": ws_id, "definition": definition})
    data = {"item": a.item, "step": step, "result": result}
    writes = [("advanced", data)]
    if message:
        data.update(_consent(message, definition))
        writes.append(("triaged", {"ids": [a.message], "to": {"advanced": a.item}}))
    write_events(home, ws_id, writes, write_status_file)
    print("advanced %s: %s %s" % (a.item, step, result))


def add_advance_parser(commands):
    advance = commands.add_parser("advance")
    advance.add_argument("item")
    advance.add_argument("--message", help="the operator's captured yes to this one step")
    advance.add_argument("--step", choices=("opened_pr", "merged", "cleaned"),
                         help="refuse when the state calls for another step than this one")
    advance.add_argument("--workstream")
    advance.set_defaults(f=cmd_advance)

"""The home worktree `workstream init --create-home` cuts for a new workstream."""
import subprocess
from pathlib import Path

from delegate_lib.core import common_dir_path, git, usage_error
from delegate_lib.ws_state import branch_exists
from delegate_lib.ws_store import workstream_rel


def _primary_tree(cwd):
    """The primary checkout of this repository, also from a linked worktree."""
    common = Path(common_dir_path(cwd) or "/")
    if common.name != ".git":
        usage_error("--create-home needs a repository with a primary checkout; "
                    "create the worktree yourself and pass --home")
    return common.parent


def _check_branch(tree, branch):
    valid = subprocess.run(["git", "check-ref-format", "--branch", branch], capture_output=True)
    if valid.returncode:
        usage_error('invalid branch name for --home-branch: "%s"' % branch)
    if branch_exists(tree, branch):
        usage_error('branch "%s" already exists; pass another --home-branch, '
                    "or --home with its worktree" % branch)


def create_home(cwd, ws_id, branch, integration_ref, check_free):
    """Create `<repo>-delegate/<id>` on a new branch cut from the integration ref.

    Everything is checked before git runs, so a refusal leaves nothing behind;
    `check_free(home, branch)` refuses a pair another workstream registered.
    """
    tree = _primary_tree(cwd)
    home = tree.parent / (tree.name + "-delegate") / ws_id
    if home.exists() or home.is_symlink():
        usage_error("%s already exists; pass --home to use a worktree of your own" % home)
    branch = branch or "workstream/" + ws_id
    _check_branch(tree, branch)
    if not git(str(tree), "rev-parse", "--verify", "--quiet", integration_ref + "^{commit}"):
        usage_error('the integration ref "%s" names no commit here; fetch it or pass '
                    "--integration-ref" % integration_ref)
    if git(str(tree), "ls-tree", integration_ref, "--", str(workstream_rel(ws_id))):
        usage_error('workstream "%s" already exists in %s' % (ws_id, integration_ref))
    check_free(home.resolve(), branch)
    made = subprocess.run(["git", "-C", str(tree), "worktree", "add", "--no-track", "-b", branch,
                           str(home), integration_ref], capture_output=True, text=True)
    if made.returncode:
        usage_error("git worktree add failed: " + (made.stderr or made.stdout).strip())
    return home.resolve()

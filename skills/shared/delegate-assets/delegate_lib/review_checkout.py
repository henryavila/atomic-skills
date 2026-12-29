"""Where a reviewer of a `--diff-range` reads: the tip of the range.

A reviewer opens whole files, not only the diff. When the caller has another
branch checked out, or edits on top of the tip, those files are not the ones
under review, so the review runs in a detached temporary worktree at the tip.
The caller's branch, index, stash and files are never touched.
"""
from pathlib import Path
import contextlib
import dataclasses
import re
import shutil
import subprocess
import tempfile

from delegate_lib.core import git, git_bytes, usage_error

RANGE = re.compile(r"^(?P<base>.*?)(?P<dots>\.\.\.?)(?P<tip>.*)$")
ISOLATED_NOTE = """

This directory is a temporary checkout of the commit under review: only committed files are here, without installed dependencies or build output. When a test cannot run for that reason, say so in the `RAN` line instead of reporting it as a finding.
"""


@dataclasses.dataclass
class ReviewCheckout:
    """The folder a reviewer reads. `commit` is None for uncommitted work."""
    cwd: str
    commit: object = None
    isolated: bool = False


def _commit(cwd, name):
    found = git(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", f"{name or 'HEAD'}^{{commit}}")
    if not found:
        usage_error(f"cannot read --diff-range: {name or 'HEAD'} names no commit")
    return found


def resolve_range(cwd, diff_range):
    """(range written with commit ids, its tip). `HEAD` and a branch name would
    mean something else inside another worktree; an id does not.

    A single revision has no tip: git compares it with the working tree."""
    parts = RANGE.match(diff_range)
    if not parts:
        return diff_range, None
    tip = _commit(cwd, parts["tip"])
    return _commit(cwd, parts["base"]) + parts["dots"] + tip, tip


def _git_error(result):
    lines = result.stderr.strip().splitlines()
    return lines[-1] if lines else f"git exited {result.returncode}"


def _worktree(cwd, *args):
    # The repository's own hooks (post-checkout) are not part of a review.
    return subprocess.run(["git", "-C", cwd, "-c", "core.hooksPath=/dev/null", "worktree", *args],
                          capture_output=True, text=True)


def _remove(cwd, folder, tree):
    # `--force` twice: a copy whose creation was interrupted is still locked.
    _worktree(cwd, "remove", "--force", "--force", str(tree))
    shutil.rmtree(folder, ignore_errors=True)
    if str(tree) in git(cwd, "worktree", "list", "--porcelain"):
        _worktree(cwd, "remove", "--force", "--force", str(tree))


@contextlib.contextmanager
def checkout_at(cwd, tip, always=False):
    """The folder a reviewer of `tip` reads, removed again on every way out.

    `always` copies even a clean tree that already has the tip: the caller goes
    on working there, and a commit made meanwhile would read as a write of the
    reviewer."""
    if tip is None:
        yield ReviewCheckout(cwd)
        return
    if not always and git(cwd, "rev-parse", "HEAD") == tip and not git_bytes(cwd, "status", "--porcelain"):
        yield ReviewCheckout(cwd, tip)
        return
    folder = Path(tempfile.mkdtemp(prefix="delegate-review-")).resolve()
    tree = folder / "tree"
    try:
        added = _worktree(cwd, "add", "--quiet", "--detach", str(tree), tip)
        if added.returncode:
            usage_error(f"cannot check out {tip} for the review: {_git_error(added)}")
        inside = tree / git(cwd, "rev-parse", "--show-prefix")
        inside.mkdir(parents=True, exist_ok=True)
        yield ReviewCheckout(str(inside), tip, True)
    finally:
        _remove(cwd, folder, tree)

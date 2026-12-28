"""Git commands and repository identity (mirrors the delegate runner)."""

import re
import subprocess
from pathlib import Path


REPO_PART_RE = re.compile(r"[A-Za-z0-9._-]+\Z")


def run_cmd(args, timeout=30, env=None):
    return subprocess.run(
        args,
        capture_output=True,
        text=True,
        timeout=timeout,
        encoding="utf-8",
        errors="replace",
        stdin=subprocess.DEVNULL,
        env=env,
    )


def git(cwd, *args, timeout=30):
    try:
        result = run_cmd(["git", "-C", str(cwd), *args], timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    return result.stdout.strip()


def repo_from_url(url):
    """`owner/name` of a remote URL, or None (same rules as delegate.py).

    A local path or a `file:` URL in any form (`file:/path`, `file:path`,
    `file://host/path`, any case) names no owner and gives None.
    """
    url = (url or "").strip()
    if url[:5].lower() == "file:":
        return None
    with_scheme = re.fullmatch(r"([A-Za-z][A-Za-z0-9+.-]*)://([^/?#]*)([^?#]*).*", url, re.S)
    if with_scheme:
        if not with_scheme.group(2):
            return None
        path = with_scheme.group(3)
    else:
        scp = re.fullmatch(r"(?:[^@/:]+@)?([^@/:]+):(.+)", url, re.S)
        if not scp or len(scp.group(1)) < 2:
            return None
        path = scp.group(2)
    parts = [part for part in path.split("/") if part]
    if len(parts) < 2:
        return None
    owner = parts[-2]
    name = parts[-1][:-4] if parts[-1].endswith(".git") else parts[-1]
    if not all(REPO_PART_RE.fullmatch(part) and part not in (".", "..")
               for part in (owner, name)):
        return None
    return "%s/%s" % (owner, name)


def common_dir_path(cwd):
    """Absolute path of the common git directory of `cwd`; "" outside git.

    Asks for the plain `--git-common-dir`, which git prints relative to `cwd`
    or absolute, and resolves it here. It never asks git for an absolute path:
    a git older than 2.31 does not know that option and, as with any option it
    does not know, prints it back and exits 0, so its answer would be read as
    part of the path.
    """
    common = git(cwd, "rev-parse", "--git-common-dir")
    if not common or "\n" in common:
        return ""
    return str((Path(cwd) / common).resolve())


def repo_identity(cwd):
    """Stable name of the repository `cwd` belongs to; None outside git."""
    try:
        cwd = str(cwd)
        common = common_dir_path(cwd)
        if not common:
            return None
        named = repo_from_url(git(cwd, "remote", "get-url", "origin"))
        if named:
            return named
        common_path = Path(common).resolve()
        if common_path.name == ".git":
            name = common_path.parent.name
        else:
            name = common_path.name[:-4] if common_path.name.endswith(".git") else common_path.name
        return name or None
    except (OSError, RuntimeError, UnicodeError, ValueError):
        return None


def resolve_ref(repo, ref):
    """Resolve `ref` to a commit SHA once; return (sha, error)."""
    try:
        result = run_cmd([
            "git", "-C", str(repo), "rev-parse", "--verify", "--quiet",
            "--end-of-options", "%s^{commit}" % ref,
        ])
    except (OSError, subprocess.SubprocessError) as exc:
        return None, "cannot resolve %s: %s" % (ref, exc)
    sha = (result.stdout or "").strip()
    if result.returncode != 0 or not sha:
        detail = (result.stderr or "").strip().splitlines()
        return None, "cannot resolve %s%s" % (
            ref,
            ": " + detail[-1] if detail else "",
        )
    return sha, None


def merge_subjects(repo, sha):
    """Return (subjects, error); the caller keeps previous rows on error."""
    try:
        result = run_cmd(["git", "-C", str(repo), "log", "--merges", "--format=%s", sha])
    except (OSError, subprocess.SubprocessError) as exc:
        return None, "git log failed: %s" % exc
    if result.returncode != 0:
        detail = (result.stderr or "").strip().splitlines()
        return None, "git log failed%s" % (": " + detail[-1] if detail else "")
    return [line for line in result.stdout.splitlines() if line.strip()], None


def read_map(repo, ref, display=None):
    """Return (raw_text, error). Always reads through `git show`, never disk."""
    try:
        result = run_cmd(
            ["git", "-C", str(repo), "show", "%s:.atomic-skills/marcos.json" % ref]
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return None, "cannot run git show: %s" % exc
    if result.returncode != 0:
        detail = (result.stderr or "").strip().splitlines()
        return None, "cannot read .atomic-skills/marcos.json at %s%s" % (
            display or ref,
            ": " + detail[-1] if detail else "",
        )
    return result.stdout, None

"""Which runner code wrote a record, and whether it is a published release (A3.4).

Every record carries `runner`: the hash of the runner's code (delegate.py and
delegate_lib) and, when it can be known, the commit it came from. Two days of
runs on 11 and 12/12/2026 came from a draft worktree and nothing said so: a run
from code that is not a published release now prints a warning, and a project
that must run it records an exception (`delegate.py exception`).
"""
from pathlib import Path
import hashlib
import json
import os

from delegate_lib.config import HOME
from delegate_lib.core import git

ASSETS = Path(__file__).resolve().parent.parent
# Where the runner lives in a checkout of the package, in parts: the installer
# rewrites the joined path wherever it appears in a file it installs.
SOURCE_PARTS = ("skills", "shared", "delegate-assets")
_INFO = None


def _code_lines(data):
    """The lines that are code: the installer drops blank lines and rewrites
    paths in comments, so neither may change the hash of the same code."""
    return b"\n".join(line.rstrip() for line in data.splitlines()
                       if line.strip() and not line.lstrip().startswith(b"#"))


def code_hash(assets=ASSETS):
    """The hash of the runner's code: delegate.py and every delegate_lib/*.py."""
    assets = Path(assets)
    digest = hashlib.sha256()
    files = [assets / "delegate.py", *sorted((assets / "delegate_lib").glob("*.py"))]
    for path in files:
        try:
            data = path.read_bytes()
        except OSError:
            continue
        digest.update(path.relative_to(assets).as_posix().encode() + b"\0" + _code_lines(data) + b"\0")
    return digest.hexdigest()[:16]


def _release_tag(cwd):
    """The `v*` tag that names HEAD exactly, or None."""
    tags = git(str(cwd), "tag", "--points-at", "HEAD", "--list", "v*").split()
    return sorted(tags)[-1] if tags else None


def _package_version(root):
    try:
        return json.loads((Path(root) / "package.json").read_text())["version"]
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _from_checkout(info):
    """The runner runs straight from a git checkout of the skill."""
    cwd = str(ASSETS)
    dirty = bool(git(cwd, "status", "--porcelain", "--", "."))
    tag = None if dirty else _release_tag(cwd)
    info.update(source="checkout", commit=git(cwd, "rev-parse", "HEAD") or None,
                branch=git(cwd, "rev-parse", "--abbrev-ref", "HEAD") or None, release=tag)
    if dirty:
        info["dirty"] = True


def _from_install(info):
    """The runner is an installed copy: the package root the installer recorded says where from."""
    info["source"] = "installed"
    try:
        root = (HOME / "package-root").read_text().strip()
    except OSError:
        root = ""
    if not root:
        info["release"] = None
        return
    info["installed_from"] = root
    version = _package_version(root)
    info["version"] = version
    if not git(root, "rev-parse", "--show-toplevel"):
        # A package directory without git is what npm installs: a published version.
        info["release"] = f"v{version}" if version else None
        return
    source = Path(root).joinpath(*SOURCE_PARTS)
    if code_hash(source) != info["code"]:
        # The checkout moved on since the install: its commit is not this code.
        info.update(commit=None, stale=True, release=None)
        return
    dirty = bool(git(root, "status", "--porcelain", "--", "/".join(SOURCE_PARTS)))
    info.update(commit=git(root, "rev-parse", "HEAD") or None,
                branch=git(root, "rev-parse", "--abbrev-ref", "HEAD") or None,
                release=None if dirty else _release_tag(root))
    if dirty:
        info["dirty"] = True


def is_package_checkout():
    """True when the runner runs from a git checkout of the package itself: the
    repository's top level holds the runner at its source path. A copy the
    installer wrote into an application's repository is inside git too, but
    that commit is the application's, not the runner's (L4-REV F01)."""
    top = git(str(ASSETS), "rev-parse", "--show-toplevel")
    if not top:
        return False
    try:
        return Path(top).joinpath(*SOURCE_PARTS).resolve() == ASSETS
    except OSError:
        return False


def runner_info():
    """What the records say about the runner that wrote them; computed once per process."""
    global _INFO
    if _INFO is None:
        info = {"code": code_hash(), "path": str(ASSETS)}
        if is_package_checkout():
            _from_checkout(info)
        else:
            _from_install(info)
        _INFO = info
    return dict(_INFO)


def describe(info):
    """One line naming the runner's code: release, or branch and commit."""
    if info.get("release"):
        return f"release {info['release']} ({info['code']})"
    where = info.get("branch") or info.get("source")
    commit = (info.get("commit") or "")[:8] or "unknown commit"
    extra = ", uncommitted changes" if info.get("dirty") else ""
    extra += ", installed from a checkout that moved on" if info.get("stale") else ""
    return f"{where} at {commit}{extra} ({info['code']}, {info['path']})"


def unreleased_warning():
    """The warning a run from code that is not a published release prints, or
    None. `DELEGATE_QUIET_UNRELEASED=1` silences it for the runner's own test
    suite, which runs from its checkout; the record still says it."""
    if os.environ.get("DELEGATE_QUIET_UNRELEASED") == "1":
        return None
    info = runner_info()
    if info.get("release"):
        return None
    return ("delegate: warning: this runner is not a published release: " + describe(info) +
            ". Every record says so in `runner`; a project that must run it records an exception "
            "(`delegate.py exception --id <ID> --reason <why>`).")

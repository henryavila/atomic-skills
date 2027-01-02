import argparse, datetime as dt, hashlib, json, os, re, shutil, socket, subprocess, sys
from pathlib import Path

from delegate_lib.config import (
    ATTRIBUTION, DEFAULT_PEAK_WINDOWS, LOG, MILESTONE_RE, REPO_PART_RE,
)
from delegate_lib.telemetry import link_fields


def now():
    raw = os.environ.get("DELEGATE_NOW")
    if raw:
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        parsed = dt.datetime.fromisoformat(raw)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.astimezone(dt.timezone.utc)
    return dt.datetime.now(dt.timezone.utc)


def parse_peak_windows(raw):
    windows = []
    for part in raw.split(","):
        part = part.strip()
        if not part:
            continue
        start, end = part.split("-", 1)
        windows.append((start.strip(), end.strip()))
    return windows


def in_peak(t=None):
    raw = os.environ.get("DELEGATE_PEAK_WINDOWS", DEFAULT_PEAK_WINDOWS)
    windows = parse_peak_windows(raw)
    if not windows:
        return False
    utc_t = (t or now()).astimezone(dt.timezone.utc)
    if utc_t.weekday() >= 5:
        return False
    hhmm = utc_t.strftime("%H:%M")
    for start, end in windows:
        if start <= end:
            if start <= hhmm < end:
                return True
        elif hhmm >= start or hhmm < end:
            return True
    return False


def local_machine():
    """Short name of the machine this runner is on."""
    return socket.gethostname().split(".")[0]


def milestone_arg(text):
    if not MILESTONE_RE.fullmatch(text):
        raise argparse.ArgumentTypeError(
            "invalid milestone id: use 1 to 64 letters, digits, dots, underscores or hyphens")
    return text


def repo_from_url(url):
    """`owner/name` of a remote URL, or None when it has no such shape.

    Reads `scheme://[user[:password]@]host[:port]/owner/name[.git]` and the
    scp-like `[user@]host:owner/name[.git]`. Only the last two path segments
    are returned, so the host and any credentials in the URL are never part of
    the answer. A local path or a `file:` URL in any form (`file:/path`,
    `file:path`, `file://host/path`, any case) names no owner and gives None.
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
        # scp-like: a host before the first colon, and no slash before it.
        scp = re.fullmatch(r"(?:[^@/:]+@)?([^@/:]+):(.+)", url, re.S)
        if not scp or len(scp.group(1)) < 2:  # one letter is a Windows drive
            return None
        path = scp.group(2)
    parts = [part for part in path.split("/") if part]
    if len(parts) < 2:
        return None
    owner, name = parts[-2], parts[-1]
    if name.endswith(".git"):
        name = name[:-4]
    for part in (owner, name):
        if not REPO_PART_RE.fullmatch(part) or part in (".", ".."):
            return None
    return f"{owner}/{name}"


def common_dir_path(cwd):
    """Absolute path of the common git directory of `cwd`; "" outside git.

    Asks for the plain `--git-common-dir`, which git prints relative to `cwd`
    or absolute, and resolves it here. `rev-parse --path-format=absolute` is
    not used: a git older than 2.31 does not know that option and, as with any
    option it does not know, prints it back and exits 0, so its answer would
    be read as part of the path.
    """
    common = git(cwd, "rev-parse", "--git-common-dir")
    if not common or "\n" in common:
        return ""
    return str((Path(cwd) / common).resolve())


def repo_identity(cwd):
    """Stable name of the repository `cwd` belongs to; None outside git.

    The same from the main checkout and from every linked worktree: `owner/name`
    of the origin remote, else the name of the directory that holds the main
    repository (found through the git common directory, never the worktree's
    own folder). It never raises: a run must not fail because of it.
    """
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
        else:  # a bare repository, or the git directory of a submodule
            name = common_path.name[:-4] if common_path.name.endswith(".git") else common_path.name
        return name or None
    except (OSError, RuntimeError, UnicodeError, ValueError):
        return None


def set_attribution(cwd, milestone):
    ATTRIBUTION.update(repo=repo_identity(cwd), milestone=milestone)


RUNNER_KINDS = ("run", "pipeline", "verdict", "exception")
LINKED_KINDS = (*RUNNER_KINDS, "review", "usage", "pending_dropped")


def append(rec):
    if rec.get("kind") in ("run", "pipeline"):
        # Every run says where its executor ran: the --host name, or this machine.
        if not rec.get("machine"):
            rec["machine"] = rec.get("host") or local_machine()
        # And what it worked for; a record that names its own keeps them.
        for key, value in ATTRIBUTION.items():
            rec.setdefault(key, value)
    if rec.get("kind") in LINKED_KINDS:
        rec.update(link_fields(rec))
    if rec.get("kind") in RUNNER_KINDS and "runner" not in rec:
        # Which runner code wrote it, and whether it is a published release (A3.4).
        from delegate_lib.runner_version import runner_info
        rec["runner"] = runner_info()
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with open(LOG, "a") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def git(cwd, *a):
    try:
        r = subprocess.run(["git", "-C", cwd, *a], capture_output=True, text=True)
    except OSError:
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


def git_bytes(cwd, *a):
    try:
        r = subprocess.run(["git", "-C", cwd, *a], capture_output=True)
    except OSError:
        return b""
    return r.stdout if r.returncode == 0 else b""


def tree_snapshot(cwd):
    head = git(cwd, "rev-parse", "HEAD")
    status = git_bytes(cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all").decode(
        "utf-8", errors="surrogateescape"
    )
    diff_hash = hashlib.sha256(git_bytes(cwd, "diff", "HEAD")).hexdigest()
    return (head, status, diff_hash)


def find_optional(binary):
    p = shutil.which(binary)
    if p or os.environ.get("DELEGATE_NO_FALLBACK_PATHS") == "1":
        return p
    for d in ("~/.npm-global/bin", "~/.local/bin", "~/.opencode/bin", "/opt/homebrew/bin"):
        c = Path(d).expanduser() / binary
        if c.exists():
            return str(c)
    if binary == "opencode":
        # The desktop app ships the CLI inside the bundle and does not add it to PATH.
        apps = [Path("/Applications"), Path("~/Applications").expanduser(),
                *Path("/Volumes").glob("*/Applications")]
        for app in apps:
            c = app / "OpenCode.app/Contents/Resources/opencode-cli"
            if c.exists():
                return str(c)
    return None


def find(binary):
    p = find_optional(binary)
    if p:
        return p
    sys.exit(f"delegate: `{binary}` not found on PATH, in the usual bin folders, or (opencode) inside "
             "OpenCode.app; install it or add it to PATH")


def is_within(path, parent):
    try:
        Path(path).resolve().relative_to(Path(parent).resolve())
        return True
    except ValueError:
        return False


def unique_paths(paths):
    seen, result = set(), []
    for raw in paths:
        if not raw:
            continue
        path = str(Path(raw).resolve())
        if path not in seen:
            seen.add(path)
            result.append(path)
    return result


def git_common_dir(cwd):
    """Absolute common git directory, also for a linked worktree.

    `git rev-parse --git-common-dir` resolves to the main checkout's `.git`
    directory (`<repo>/.git`) for both a plain checkout and a linked worktree;
    a linked worktree's own metadata lives under `.git/worktrees/<name>`, which
    is not this directory. The resolved path is validated before it is trusted
    or made writable.
    """
    common = common_dir_path(cwd)
    if not common:
        return ""
    resolved = Path(common)
    if not (resolved / "HEAD").is_file() or not (resolved / "objects").is_dir():
        usage_error(f"git common directory {str(resolved)!r} has no HEAD file and objects directory; "
                    "refusing to run against it")
    return str(resolved)


def usage_error(message):
    print(f"delegate: {message}", file=sys.stderr)
    sys.exit(2)

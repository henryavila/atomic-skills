"""The OpenCode CLI version, and whether this runner can use it.

The runner drives the V2 CLI, npm package `@opencode/cli`: it passes
`--standalone`/`--archived` and writes the V2 permission rules. The V1 CLI
(npm package `opencode-ai`, `opencode --version` prints a bare `1.19.6`)
rejects both flags, prints its help and exits 1, and would not read the rules.
"""
import re
import subprocess

OPENCODE_MIN_MAJOR = 2
OPENCODE_VERSION_TIMEOUT_S = 10
VERSION_RE = re.compile(r"(\d+)\.(\d+)\.(\d+)")

# The one fix message every surface prints, worded the same everywhere.
INCOMPATIBLE_MESSAGE = (
    "opencode {version} is not supported: the runner needs the V2 CLI "
    "(npm package @opencode/cli, opencode 2.x); install it with "
    '"npm install -g @opencode/cli" (the opencode-ai package is the V1 CLI)'
)


def incompatible_message(version):
    return INCOMPATIBLE_MESSAGE.format(version=version)


_cache: dict = {}


def opencode_version(path):
    """(version, compatible) of the OpenCode binary at `path`, memoized.

    `opencode v2.3.2` and a bare `1.19.6` both name a version. A non-zero
    exit, a timeout or a line without a version is ("unknown", False).
    """
    if path not in _cache:
        _cache[path] = _probe(path)
    return _cache[path]


def _probe(path):
    try:
        done = subprocess.run([path, "--version"], stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, errors="replace",
                              timeout=OPENCODE_VERSION_TIMEOUT_S)
        if done.returncode == 0:
            found = VERSION_RE.search(done.stdout or "")
            if found:
                return found.group(0), int(found.group(1)) >= OPENCODE_MIN_MAJOR
    except (OSError, subprocess.SubprocessError):
        pass
    return "unknown", False

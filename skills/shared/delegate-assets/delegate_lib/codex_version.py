"""The Codex CLI version, and whether its reviewer can get a writable scratch.

`codex --version` prints `codex-cli 0.170.0`. From that version on the runner
gives a reviewer a named permission profile (`default_permissions` plus a
`[permissions.<name>]` table passed with `-c`) instead of `--sandbox
read-only`: the read-only sandbox refuses every write, so a reviewer cannot
create the temporary directory a test suite needs. Measured on 0.170.0 (macOS):
a profile with `":root" = "read"` and the scratch as `"write"` lets a command
write the scratch only (the worktree, the git directory and /tmp are refused,
and no network host resolves), and `--sandbox read-only` given together with
the profile wins over it, so the profile replaces the flag.

An older or unknown version keeps `--sandbox read-only`, as before.
"""
import os
import re
import subprocess

CODEX_PROFILE_MIN = (0, 170, 0)
CODEX_VERSION_TIMEOUT_S = 10
VERSION_RE = re.compile(r"\bcodex-cli\s+v?(\d+)\.(\d+)\.(\d+)")

_cache: dict = {}


def codex_version(path):
    """(version text, supports a permission profile) of the binary at `path`, memoized.

    A non-zero exit, a timeout or a line that is not `codex-cli X.Y.Z` is
    ("unknown", False).
    """
    if path not in _cache:
        _cache[path] = _probe(path)
    return _cache[path]


def _probe(path):
    try:
        # The probe is a child too: only a policy hands it DELEGATE_SCRATCH.
        env = {k: v for k, v in os.environ.items() if k != "DELEGATE_SCRATCH"}
        done = subprocess.run([path, "--version"], stdin=subprocess.DEVNULL, env=env,
                              capture_output=True, text=True, errors="replace",
                              timeout=CODEX_VERSION_TIMEOUT_S)
        if done.returncode == 0:
            found = VERSION_RE.search(done.stdout or "")
            if found:
                parts = tuple(int(found.group(i)) for i in (1, 2, 3))
                return ".".join(map(str, parts)), parts >= CODEX_PROFILE_MIN
    except (OSError, subprocess.SubprocessError):
        pass
    return "unknown", False

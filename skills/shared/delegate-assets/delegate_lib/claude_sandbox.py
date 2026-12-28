"""Whether Claude Code's Bash sandbox can start on this machine.

The Claude reviewers run with `sandbox.failIfUnavailable` (access.py), so a
machine without the sandbox's programs makes Claude Code refuse to start:

    Error: sandbox required but unavailable: sandbox is enabled but
    dependencies are missing: socat not installed · install missing tools
    (e.g. apt install bubblewrap socat) ...

What the sandbox needs, from code.claude.com/docs/en/sandbox-setup:
- macOS: nothing to install (it uses the system's sandbox-exec).
- Linux and WSL2: bubblewrap (`bwrap`) and socat on PATH.
Any other platform is not checked here: the run itself reports it, and the
runner classifies that answer as `sandbox_unavailable`.

The runner checks this before it launches a Claude reviewer, so a missing
program costs no implementer, gate or review attempt.
"""
import os
import re
import shutil
import sys

# (program Claude Code looks for, the package that installs it)
LINUX_TOOLS = (("bwrap", "bubblewrap"), ("socat", "socat"))

# The package managers the install command is written for, in the order they
# are looked for, with the arguments that install without a question.
PACKAGE_MANAGERS = (
    ("apt-get", ["install", "-y"]),
    ("dnf", ["install", "-y"]),
    ("pacman", ["-S", "--needed", "--noconfirm"]),
    ("zypper", ["install", "-y"]),
    ("apk", ["add"]),
)

# Claude Code's own message when the sandbox cannot start (stderr, exit 1).
SANDBOX_UNAVAILABLE_RE = re.compile(
    r"sandbox\s+required\s+but\s+unavailable|refusing\s+to\s+start\s+without\s+a\s+working\s+sandbox",
    re.IGNORECASE)


def install_command(packages):
    """The exact command that installs `packages`, or None with no known package manager."""
    for manager, args in PACKAGE_MANAGERS:
        if shutil.which(manager):
            prefix = [] if hasattr(os, "geteuid") and os.geteuid() == 0 else ["sudo"]
            return " ".join([*prefix, manager, *args, *packages])
    return None


def claude_sandbox(platform=None):
    """The state of Claude Code's sandbox here.

    {"ok": bool, "state": "ok" | "missing <programs>" | "unchecked",
     "missing": [programs], "packages": [packages], "fix": command or None}
    """
    platform = platform or sys.platform
    if platform == "darwin":
        return {"ok": True, "state": "ok", "missing": [], "packages": [], "fix": None}
    if not platform.startswith("linux"):
        return {"ok": True, "state": "unchecked", "missing": [], "packages": [], "fix": None}
    missing = [(tool, package) for tool, package in LINUX_TOOLS if not shutil.which(tool)]
    if not missing:
        return {"ok": True, "state": "ok", "missing": [], "packages": [], "fix": None}
    tools = [tool for tool, _ in missing]
    packages = [package for _, package in missing]
    return {"ok": False, "state": "missing " + " ".join(tools), "missing": tools,
            "packages": packages, "fix": install_command(packages)}


def sandbox_help(profile, sandbox):
    """One line that says why the Claude reviewer cannot run and how to fix it."""
    names = ", ".join(sandbox["missing"])
    fix = (f"install: {sandbox['fix']}" if sandbox.get("fix")
           else f"install {' and '.join(sandbox['packages'])} with the system package manager")
    return (f"{profile} cannot run: Claude Code's sandbox needs {names}, not installed on this "
            f"machine; {fix}; then run the same delegate command again")


def sandbox_unavailable(*paths):
    """Whether Claude Code refused to start because its sandbox is unavailable."""
    for path in paths:
        if path is None:
            continue
        try:
            text = open(path, encoding="utf-8", errors="replace").read()[-8000:]
        except OSError:
            continue
        if SANDBOX_UNAVAILABLE_RE.search(text):
            return True
    return False

#!/usr/bin/env python3
"""Is this machine ready for the quality gate?

usage: qa/environment.py changed|full

Runs before the measurers and the tests, so that a missing tool is reported as
such and not as broken code. Prints one line per problem, each with the command
that fixes it. Exit 0 ready, 2 not ready. It changes nothing.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOOLS = ("git", "node", "npm", "python3")
MIN_PYTHON = (3, 9)
MIN_FREE_GB = 1
TIMEOUT_S = 20


def run(argv, **options):
    """(exit code, output) of a short command; a command that cannot run is a failure.

    A tool that works may still print a notice on stderr: only a failure reads it."""
    try:
        done = subprocess.run(argv, capture_output=True, text=True, timeout=TIMEOUT_S, **options)
    except (OSError, subprocess.TimeoutExpired) as error:
        return 1, str(error)
    output = done.stdout + done.stderr if done.returncode else done.stdout
    return done.returncode, output.strip()


def last_line(text):
    return text.splitlines()[-1] if text else "no output"


def tool_problems():
    problems = []
    for tool in TOOLS:
        if not shutil.which(tool):
            problems.append(f"{tool} is not on PATH — install it")
            continue
        code, output = run([tool, "--version"])
        if code:
            problems.append(f"{tool} does not start ({last_line(output)}) — reinstall it")
    return problems


def home_problems():
    """The tests replace HOME. The Node that runs them must start without the user's own."""
    code, real = run(["node", "-p", "process.execPath"])
    if code:
        return []  # tool_problems already says so
    with tempfile.TemporaryDirectory(prefix="qa-home-") as home:
        code, output = run([real, "--version"], env={**os.environ, "HOME": home})
    if code:
        return [f"{real} does not start with a temporary HOME ({last_line(output)}) — "
                "put the folder of a real Node binary first on PATH"]
    return []


def numbers(version):
    return tuple(int(part) for part in re.findall(r"\d+", version)[:3])


def satisfies(version, wanted):
    """`wanted` as package.json writes it here: `^a.b.c` and `>=a.b.c`, joined by `||`."""
    found = numbers(version)
    for part in wanted.split("||"):
        least = numbers(part)
        if found >= least and (not part.strip().startswith("^") or found[0] == least[0]):
            return True
    return False


def version_problems():
    problems = []
    if sys.version_info[:2] < MIN_PYTHON:
        problems.append("python3 is %d.%d — install Python %d.%d or later"
                        % (*sys.version_info[:2], *MIN_PYTHON))
    package = ROOT / "package.json"
    wanted = json.loads(package.read_text()).get("engines", {}).get("node") if package.exists() else None
    code, version = run(["node", "--version"])
    if wanted and not code and not satisfies(version, wanted):
        problems.append(f"node is {version}, package.json asks for {wanted} — switch the Node version")
    return problems


def packages(path):
    """{folder: version} of a lockfile, without optional packages (other systems' binaries)."""
    return {name: entry.get("version") for name, entry in json.loads(path.read_text())["packages"].items()
            if name and not entry.get("optional") and not entry.get("link")}


def node_module_problems():
    lock = ROOT / "package-lock.json"
    installed = ROOT / "node_modules/.package-lock.json"
    if not lock.exists():
        return []
    if not installed.exists():
        return ["node_modules is missing — run npm ci"]
    have = packages(installed)
    wrong = sorted(name for name, version in packages(lock).items() if have.get(name) != version)
    if wrong:
        return [f"node_modules differs from package-lock.json ({len(wrong)} packages, first {wrong[0]}) — run npm ci"]
    return []


def distribution(name):
    """One spelling for a package: pip reads `a_b`, `a.b` and `A-B` as the same name."""
    return re.sub(r"[-_.]+", "-", name).lower()


def venv_problems():
    requirements = ROOT / "qa/requirements.txt"
    if not requirements.exists():
        return []
    other = os.environ.get("QA_VENV")
    python = Path(other or ROOT / "qa/.venv") / "bin/python"
    wanted = dict(line.strip().split("==") for line in requirements.read_text().splitlines() if "==" in line)
    code, output = run([str(python), "-I", "-c",
                        "import importlib.metadata as m, json; "
                        "print(json.dumps({d.metadata['Name']: d.version for d in m.distributions()}))"])
    if code:
        return [f"{python} does not start — run scripts/qa.sh setup"]
    have = {distribution(name): version for name, version in json.loads(output).items()}
    wrong = sorted(name for name, version in wanted.items() if have.get(distribution(name)) != version)
    if wrong:
        # setup writes qa/.venv and no other folder.
        fix = f"{python} -m pip install -r qa/requirements.txt" if other else "scripts/qa.sh setup"
        return [f"{other or 'qa/.venv'} lacks the pinned {', '.join(wrong)} — run {fix}"]
    return []


def disk_problems():
    problems = []
    for folder in dict.fromkeys((str(ROOT), tempfile.gettempdir())):
        free = shutil.disk_usage(folder).free / 1e9
        if free < MIN_FREE_GB:
            problems.append(f"{folder} has {free:.1f} GB free, below {MIN_FREE_GB} GB — free some space")
    return problems


def main():
    if sys.argv[1:] not in (["changed"], ["full"]):
        print("usage: qa/environment.py changed|full", file=sys.stderr)
        return 2
    problems = (tool_problems() + home_problems() + version_problems()
                + node_module_problems() + disk_problems())
    if sys.argv[1] == "full":
        problems += venv_problems()
    for problem in problems:
        print(f"environment: {problem}", file=sys.stderr)
    return 2 if problems else 0


if __name__ == "__main__":
    sys.exit(main())

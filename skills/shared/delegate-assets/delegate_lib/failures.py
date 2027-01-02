from pathlib import Path
import dataclasses
import getpass
import json
import os
import signal
import socket
import subprocess

from delegate_lib.config import (
    AGY_DENIED_RE, CLAUDE_LIMIT_RE, CLAUDE_LOGIN_RE, CLAUDE_REVIEW, LIMIT_RE, MODEL_UNAVAILABLE_RE,
)
from delegate_lib.core import (
    find_optional, usage_error,
)
from delegate_lib.findings import (
    parse_review,
)
from delegate_lib.claude_sandbox import claude_sandbox, sandbox_help, sandbox_unavailable


def has_provider_limit(stdout, stderr):
    for path in (stderr, stdout):
        try:
            tail = path.read_text(errors="replace")[-4000:]
        except OSError:
            continue
        if LIMIT_RE.search(tail) or MODEL_UNAVAILABLE_RE.search(tail):
            return True
    return False


def claude_login_help(reason):
    """Everything the operator needs to fix the login, with nothing to look up:
    the machine, the user, the exact command, what it does and how to check."""
    cli = find_optional("claude") or "claude"
    machine = socket.gethostname().split(".")[0]
    try:
        user = getpass.getuser()
    except (OSError, KeyError):
        user = "the user who runs the runner"
    return "\n".join([
        f"{CLAUDE_REVIEW} cannot run: {reason}.",
        f"  {CLAUDE_REVIEW} uses the Claude Code login of the machine where the runner runs, "
        "never an API key, a token or another endpoint.",
        f"  Where: a terminal on this machine ({machine}), as user {user}; not on a remote host, "
        "not in WSL, and not inside an agent session.",
        f"  Command: {cli} auth login --claudeai",
        "  How: it opens the browser; sign in with the claude.ai account that has the subscription "
        "and authorize. With no browser (over SSH) it prints a URL: open it on any device and "
        "paste the code it shows back into the terminal.",
        f'  Check: {cli} --setting-sources "" auth status   '
        '(expect "loggedIn": true and "authMethod": "claude.ai")',
        "  ~/.claude/settings.json is not used by this review and needs no change; then run the "
        "same delegate command again.",
    ])


def claude_login():
    """State of the local Claude Code login: (state, detail).

    ok: a claude.ai subscription login; missing: no login; api: a login that
    bills an API; unknown: the CLI is absent or its answer cannot be read.
    """
    cli = find_optional("claude")
    if not cli:
        return "unknown", "the claude CLI was not found"
    try:
        res = subprocess.run([cli, "--setting-sources", "", "auth", "status"], capture_output=True,
                             text=True, timeout=30, stdin=subprocess.DEVNULL,
                             env=child_environment("claude", os.environ, {}, os.getcwd()))
        data = json.loads(res.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return "unknown", "the login state could not be read"
    if not isinstance(data, dict) or "loggedIn" not in data:
        return "unknown", "the login state could not be read"
    if not data["loggedIn"]:
        return "missing", ""
    method = str(data.get("authMethod") or "unknown")
    if method != "claude.ai":
        return "api", method
    kind = data.get("subscriptionType")
    return "ok", f"claude.ai ({kind})" if kind else "claude.ai"


def claude_login_problem(state, detail):
    if state == "missing":
        return "this machine has no Claude Code login, or it expired"
    if state == "api":
        return f'the local login is "{detail}", not a claude.ai subscription'
    return None


def child_environment(executor, environ, policy_env, cwd):
    """The environment of the executor process, whose working directory is `cwd`.

    The Claude reviewer runs on the CLI's own login and never through an API.
    Every variable that could carry a key, a token, another endpoint or the
    state of the Claude Code session the runner was started from is removed.
    PWD names the directory the child starts in, never the one the runner was
    launched from: a CLI that opens its session in $PWD would otherwise work in
    the launcher's folder. OLDPWD would name that folder too.
    """
    env = dict(environ)
    if executor == "claude":
        env = {k: v for k, v in env.items()
               if k == "CLAUDE_CONFIG_DIR" or not k.startswith(("CLAUDE", "ANTHROPIC_"))}
    env["PWD"] = cwd
    env.pop("OLDPWD", None)
    # Only a policy that made a scratch names one; an inherited value would
    # send the reviewer to a directory its sandbox cannot write.
    env.pop("DELEGATE_SCRATCH", None)
    env.update(policy_env)
    return env


def claude_login_missing(stdout):
    try:
        return bool(CLAUDE_LOGIN_RE.search(stdout.read_text(errors="replace")[:2048]))
    except OSError:
        return False


def agy_denied_permission(stderr):
    """The permission an Antigravity print-mode run had auto-denied, read from
    its stderr line ("a tool required the "command" permission that headless
    mode cannot prompt for, so it was auto-denied"); None when there is none."""
    try:
        text = Path(stderr).read_text(errors="replace")
    except OSError:
        return None
    match = AGY_DENIED_RE.search(text)
    return match.group(1) if match else None


@dataclasses.dataclass
class FailureInput:
    """What a finished run left behind, enough to name its failure."""

    timed_out: bool
    code: int
    stdout: object
    stderr: object
    review_wrote: bool
    review_output: object = None
    executor: object = None


def check_claude_login():
    """Refuse before launching when the review could only fail or bill an API."""
    reason = claude_login_problem(*claude_login())
    if reason:
        usage_error(claude_login_help(reason))


def check_claude_sandbox(profile):
    """Refuse a Claude review before anything runs when Claude Code's sandbox cannot start."""
    if not find_optional("claude"):
        return
    sandbox = claude_sandbox()
    if not sandbox["ok"]:
        usage_error(sandbox_help(profile, sandbox))


def claude_limit(stdout):
    """Claude Code reports a session limit on stdout with exit code 0, and an
    exhausted balance on stdout with exit code 1."""
    try:
        text = stdout.read_text(errors="replace")
    except OSError:
        return False
    # A finished review that quotes the banner is a review, not a limit.
    return bool(CLAUDE_LIMIT_RE.search(text[:2048])) and not review_complete(text)


def review_complete(text):
    """A review answer is complete when it has its closing line (see parse_review)."""
    return parse_review(text)["complete"]


def review_severity_fields(review_output):
    """What a finished review run records: who chose the severities, the counts
    the runner computed, each finding with its answers, whether the reviewer's
    own closing number agreed with its lines, and the commands it says it ran
    (`review_ran`, null when it reported none; `review_ran_none` with the why
    of a `RAN none` line). None of these is a failure."""
    review = parse_review(Path(review_output).read_text(errors="replace"))
    fields = {"severity_source": review["severity_source"], "severity_counts": review["counts"],
              "findings": review["findings"], "findings_mismatch": review["findings_mismatch"],
              "review_ran": review["ran"]}
    if review["ran_none"]:
        fields["review_ran_none"] = review["ran_none"]
    if review["statuses"]:
        fields["finding_statuses"] = review["statuses"]
    if review["findings_mismatch"]:
        fields["findings_claimed"] = review["findings_claimed"]
    return fields


def exit_signal(code):
    """The signal number that ended a process, or None for an ordinary exit.

    Python reports a child killed by a signal as a negative return code; a shell
    wrapper reports 128+N instead. Codes 1..128 are ordinary exits, and 129..192
    are the signals a wrapper can name.
    """
    if not isinstance(code, int):
        return None
    if code < 0:
        return -code
    if 129 <= code <= 128 + 64:
        return code - 128
    return None


def signal_name(number):
    """The name of a signal number: SIGURG, or `signal N` when it has none."""
    try:
        return signal.Signals(number).name
    except ValueError:
        return f"signal {number}"


def error_exit_fields(code, stdout, stderr):
    """The fields an `error` run records to say how the executor ended: its
    signal and a hint, or that it printed nothing at all."""
    number = exit_signal(code)
    if number is not None:
        name = signal_name(number)
        return {"signal": name, "exit_hint": f"killed by {name} ({number})"}
    if not output_size(stdout) and not output_size(stderr):
        return {"exit_hint": "no output from the executor"}
    return {}


def output_size(path):
    try:
        return Path(path).stat().st_size
    except (OSError, TypeError, ValueError):
        return 0


def attempt_failure(rec):
    """The failure of an attempt as a summary names it, with its CLI version and
    the exit hint that explains how it ended."""
    failure = rec["failure"]
    if rec.get("cli_version"):
        failure = f"{failure} (opencode {rec['cli_version']})"
    if rec.get("exit_hint"):
        failure = f"{failure} ({rec['exit_hint']})"
    return failure


def classify_failure(input):
    if input.timed_out:
        return "timeout"
    # Claude Code refuses to start without its sandbox (sandbox.failIfUnavailable):
    # the reviewer never read the work, and the next reviewer of the route takes it.
    if (input.executor == "claude" and input.code != 0
            and sandbox_unavailable(input.stderr, input.stdout)):
        return "sandbox_unavailable"
    if input.code != 0 and has_provider_limit(input.stdout, input.stderr):
        return "provider_limit"
    if input.executor == "claude" and claude_limit(input.stdout):
        return "provider_limit"
    if input.review_wrote:
        return "review_wrote"
    if input.code != 0:
        return "error"
    if input.review_output is not None:
        try:
            review_text = input.review_output.read_text(errors="replace")
        except FileNotFoundError:
            review_text = ""
        if not review_text.strip():
            # Antigravity in print mode denies a tool it cannot ask about and
            # loses the whole answer: that is the cause, not an empty review.
            if input.executor == "agy" and agy_denied_permission(input.stderr):
                return "permission_denied"
            return "empty_output"
        if not review_complete(review_text):
            return "incomplete_review"
    return "none"

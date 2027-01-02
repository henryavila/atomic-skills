"""Why a gate failed, in a form the log can be asked about."""
from pathlib import Path

from delegate_lib.gate_base import ANSI, failing_tests
from delegate_lib.gate_host import gate_failed
from delegate_lib.failures import exit_signal, signal_name

MAX_TESTS = 20
MAX_LINE = 300


def _last_line(text):
    lines = [line.strip() for line in ANSI.sub("", text).splitlines() if line.strip()]
    return lines[-1][:MAX_LINE] if lines else None


def gate_failure(result, folder=""):
    """{"cause", "tests", "last_line"} of a gate that failed, or None.

    The cause is `timeout`, `environment` (the command never ran), `signal`,
    `tests` (the log names them) or `exit`.
    """
    if not gate_failed(result):
        return None
    try:
        text = Path(result["log"]).read_text(errors="replace")
    except (KeyError, TypeError, OSError):
        text = ""
    tests = sorted(failing_tests(text, folder))
    number = exit_signal(result.get("exit"))
    if result.get("timed_out"):
        cause = "timeout"
    elif result.get("environment"):
        cause = "environment"
    elif number is not None:
        cause = "signal"
    else:
        cause = "tests" if tests else "exit"
    found = {"cause": cause, "tests": tests[:MAX_TESTS], "last_line": _last_line(text),
             "signal": signal_name(number) if cause == "signal" else None}
    return {key: value for key, value in found.items() if value}

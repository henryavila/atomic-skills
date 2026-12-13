"""The Claude reviewer's answer and what it spent (A1.2).

The runner launches Claude Code with `--output-format json`: stdout is one JSON
object whose `result` is the answer and whose `usage` is what the run spent.
The answer goes to the run's last-message file, which every later step reads;
the spend goes to the run record as `usage`. Output that is not that object (an
older CLI, a crash, a test double) is copied to the last-message file as is.
"""
from pathlib import Path
import json

USAGE_TOKENS = ("input_tokens", "output_tokens", "cache_read_input_tokens",
                "cache_creation_input_tokens")
RUN_NUMBERS = ("total_cost_usd", "num_turns", "duration_api_ms")


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def usage_fields(data):
    """The `usage` a run record keeps from Claude Code's JSON result."""
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    fields = {key: usage[key] for key in USAGE_TOKENS if _number(usage.get(key))}
    fields.update({key: data[key] for key in RUN_NUMBERS if _number(data.get(key))})
    if isinstance(data.get("permission_denials"), list):
        fields["permission_denials"] = len(data["permission_denials"])
    if data.get("is_error") is True:
        fields["is_error"] = True
    return fields


def split_claude_output(stdout_path, last_msg_path):
    """Write the answer to `last_msg_path` and return the usage fields, or None
    when stdout is not Claude Code's JSON result."""
    try:
        raw = Path(stdout_path).read_text(errors="replace")
    except OSError:
        raw = ""
    try:
        data = json.loads(raw)
    except ValueError:
        data = None
    if not isinstance(data, dict) or data.get("type") != "result":
        Path(last_msg_path).write_text(raw)
        return None
    Path(last_msg_path).write_text(answer_text(data))
    return usage_fields(data)


def answer_text(data):
    """The answer of a JSON result: `result`, or the `errors` of an error result
    (a limit message can come there, and the runner must still read it: L4-REV F07)."""
    result = data.get("result")
    if isinstance(result, str) and result:
        return result
    errors = data.get("errors")
    if isinstance(errors, list):
        return "\n".join(str(e.get("message", e) if isinstance(e, dict) else e) for e in errors)
    return result if isinstance(result, str) else ""

"""Shared local inbox capture and untriaged-id formatting."""
import fcntl
import json
import os
import re

from delegate_lib.core import now
from delegate_lib.ws_state import untriaged_messages
from delegate_lib.ws_store import local_folder, read_events, read_inbox

UNTRIAGED_SHOWN = 10
# The blocks the host writes into a prompt: notices of tasks, agents, other
# sessions and CI, and the context it puts before the operator's words. A
# `<pasted_content>` is not one: the operator pasted it.
MACHINE_TAGS = ("task-notification", "agent-message", "cross-session-message", "ci-monitor-event",
                "side-sessions-event", "system-reminder", "artifact-view-context")
MACHINE_BLOCK_RE = re.compile(r"\s*<(%s)(?:\s[^>]*)?>.*?</\1>\s*" % "|".join(MACHINE_TAGS), re.DOTALL)


def human_text(prompt):
    """The operator's words in a prompt, without the machine blocks before them.

    "" when the prompt is only machine blocks. In doubt the whole prompt comes
    back: a block that never closes, or one whose text quotes its own closing
    tag, so what follows the first one may still be the machine's.
    """
    rest, tags = prompt, set()
    while True:
        block = MACHINE_BLOCK_RE.match(rest)
        if not block:
            break
        tags.add(block[1])
        rest = rest[block.end():]
    if any("</%s>" % tag in rest for tag in tags):
        return prompt
    return rest


def capture_message(slug, ws_id, session, text, source):
    """Append one message to the local inbox under a lock and return it."""
    folder = local_folder(slug, ws_id)
    folder.mkdir(parents=True, exist_ok=True)
    message = {
        "id": "m-" + os.urandom(4).hex(),
        "at": now().isoformat(),
        "session": session,
        "source": source,
        "text": text,
    }
    line = json.dumps(message, ensure_ascii=False) + "\n"
    with open(str(folder / "inbox.jsonl"), "a", encoding="utf-8") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            handle.write(line)
            handle.flush()
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    return message


def untriaged_line(messages):
    """The oldest untriaged ids, at most ten, then `+N` for the rest."""
    ordered = sorted(messages, key=lambda message: (
        str(message.get("at") or ""), str(message.get("id") or "")))
    ids = [str(message.get("id")) for message in ordered if message.get("id")]
    shown = ids[:UNTRIAGED_SHOWN]
    if len(ids) > UNTRIAGED_SHOWN:
        shown.append("+%d" % (len(ids) - UNTRIAGED_SHOWN))
    return ", ".join(shown) if shown else "-"


def capture_line(slug, ws_id, home, message_id):
    """Format the shared capture stdout line with pending untriaged ids."""
    events, _ = read_events(home, ws_id)
    pending = untriaged_messages(read_inbox(slug, ws_id), events)
    return "workstream %s: captured as %s; untriaged: %s" % (
        ws_id, message_id, untriaged_line(pending))

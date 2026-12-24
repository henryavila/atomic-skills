"""Shared local inbox capture and untriaged-id formatting."""
import fcntl
import json
import os

from delegate_lib.core import now
from delegate_lib.ws_state import untriaged_messages
from delegate_lib.ws_store import local_folder, read_events, read_inbox

UNTRIAGED_SHOWN = 10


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

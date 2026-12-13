"""`workstream hook` and `workstream bind`: the session hooks in one command.

The hook reads one Claude Code hook payload from stdin and dispatches on its
`hook_event_name`. It always exits 0: a hook that breaks the session it serves
is worse than a hook that does nothing, so an unexpected failure becomes one
line in `<home>/delegate/workstreams/hook-errors.log` and nothing on stdout. A
`cwd` outside a repository simply has nothing to say.

A session is bound to one workstream by
`<home>/delegate/workstreams/sessions/<session_id>.json`. The hook uses that
binding when the workstream is open, binds the session itself when the
repository has exactly one open workstream, and otherwise leaves it unbound.

`Stop` reads only local facts: the inbox, the events and the pending review
files of this machine. It never runs `git log`, `git fetch`, `gh` or any other
network call. The inbox block comes first and only once per chain
(`stop_hook_active`); with nothing to block, an open batch may add its notice
as a `systemMessage`, which never blocks (see ws_batch_hook).
"""
import fcntl
import json
import os
import re
import shlex
import sys
from pathlib import Path

from delegate_lib.config import HOME
from delegate_lib.core import now, repo_identity, usage_error
from delegate_lib.ws_batch_hook import session_batch_line, stop_notice
from delegate_lib.ws_cli import valid_id, current_loose_ends, next_view, open_candidates, status_view
from delegate_lib.ws_loose import pending_loose_ends
from delegate_lib.ws_render import render_next_text, render_status_text
from delegate_lib.ws_state import untriaged_messages, triaged_ids
from delegate_lib.ws_store import (
    local_folder, read_events, read_inbox, read_registry, repo_slug,
)

SESSION_START = "SessionStart"
USER_PROMPT = "UserPromptSubmit"
STOP = "Stop"
MESSAGE_TEXT_CHARS = 80
UNTRIAGED_SHOWN = 10
ERROR_LOG = HOME / "delegate" / "workstreams" / "hook-errors.log"
# The destinations `workstream triage` takes, plus the way a new item inherits
# the message it came from. The text is fixed: the agent copies a form.
TRIAGE_FORMS = (
    "workstream triage <ids...> --no-demand",
    "workstream triage <ids...> --covered-by <item>",
    "workstream triage <ids...> --other-workstream <id>",
    "workstream add <type> --id <item> --title <title> --origin <id>",
)


def sessions_dir():
    return HOME / "delegate" / "workstreams" / "sessions"


def session_file(session):
    """The binding file of one session; its id is made path-safe, never traversed."""
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", str(session))[:128]
    return sessions_dir() / ("%s.json" % safe)


def read_binding(session):
    """The `{"slug", "id"}` binding of this session, or None."""
    if not session:
        return None
    try:
        value = json.loads(session_file(session).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def write_binding(session, slug, ws_id):
    target = session_file(session)
    target.parent.mkdir(parents=True, exist_ok=True)
    value = {"slug": slug, "id": ws_id}
    target.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return target


def _registered_home(slug, ws_id):
    registry = read_registry(slug, ws_id) or {}
    return registry.get("home")


def resolve_target(slug, session):
    """The open workstream of this session and the repository's open ids.

    The stored binding wins while its workstream is open; a single open
    workstream is bound to the session; anything else stays unbound.
    """
    candidates = open_candidates(slug)
    bound = read_binding(session)
    if bound and bound.get("slug") == slug and bound.get("id") in candidates:
        return bound["id"], _registered_home(slug, bound["id"]), candidates
    if len(candidates) == 1 and session:
        write_binding(session, slug, candidates[0])
        return candidates[0], _registered_home(slug, candidates[0]), candidates
    return None, None, candidates


def bind_hint(candidates):
    """What an unbound session of a repository with several workstreams needs to know."""
    if not candidates:
        return ""
    return "\n".join([
        "open workstreams: %s" % ", ".join(candidates),
        "bind one with: workstream bind <id> --session <session_id>",
    ])


def unbound_start(slug, candidates):
    """The bind hint, plus the batch line of every candidate that has one.

    A session that starts after `/clear` may carry a new id with no binding;
    the living state path must reach it all the same.
    """
    lines = [bind_hint(candidates)] if candidates else []
    for ws_id in candidates:
        home = _registered_home(slug, ws_id)
        line = session_batch_line(Path(home), ws_id) if home else ""
        if line:
            lines.append("%s: %s" % (ws_id, line))
    return "\n".join(lines)


def capture_message(slug, ws_id, session, text):
    """Append one message to the local inbox under a lock and return it."""
    folder = local_folder(slug, ws_id)
    folder.mkdir(parents=True, exist_ok=True)
    message = {
        "id": "m-" + os.urandom(4).hex(),
        "at": now().isoformat(),
        "session": session,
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


def prompt_output(slug, ws_id, home, session, prompt):
    message = capture_message(slug, ws_id, session, prompt)
    events, _ = read_events(home, ws_id)
    pending = untriaged_messages(read_inbox(slug, ws_id), events)
    return "workstream %s: captured as %s; untriaged: %s" % (
        ws_id, message["id"], untriaged_line(pending))


def append_exports(env_file, session, ws_id):
    """Add the two exports to the session env file, once per session."""
    if not env_file or not session:
        return
    lines = [
        "export ATOMIC_SKILLS_SESSION=%s" % shlex.quote(str(session)),
        "export ATOMIC_SKILLS_WORKSTREAM=%s" % shlex.quote(str(ws_id)),
    ]
    path = Path(env_file).expanduser()
    try:
        existing = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        existing = []
    missing = [line for line in lines if line not in existing]
    if not missing:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(str(path), "a", encoding="utf-8") as handle:
        handle.write("".join(line + "\n" for line in missing))


def session_output(slug, ws_id, home, session, env_file):
    events, skipped, definition, items, states, untriaged = status_view(slug, ws_id, home)
    facts = {"untriaged": untriaged, "skipped": skipped, "loose_ends": current_loose_ends(events)}
    lines = [
        "workstream %s (%s)" % (ws_id, definition.get("goal") or ""),
        render_status_text(definition, items, states, facts),
        render_next_text(next_view(slug, ws_id, home)),
    ]
    batch_line = session_batch_line(home, ws_id)
    if batch_line:
        lines.append(batch_line)
    append_exports(env_file, session, ws_id)
    return "\n".join(lines) + "\n"


def _entry_line(entry_id, text):
    if not isinstance(text, str):
        text = "" if text is None else json.dumps(text, ensure_ascii=False)
    flat = " ".join(text.split())
    return "%s: %s" % (entry_id, flat[:MESSAGE_TEXT_CHARS])


def stop_output(slug, ws_id, home, identity):
    """The block JSON when this workstream still has something to triage."""
    events, _ = read_events(home, ws_id)
    messages = untriaged_messages(read_inbox(slug, ws_id), events)
    loose = pending_loose_ends(identity, triaged_ids(events))
    if not messages and not loose:
        return ""
    lines = ["untriaged messages and pending loose ends of workstream %s:" % ws_id]
    lines.extend(_entry_line(message.get("id"), message.get("text")) for message in messages)
    lines.extend(_entry_line(entry["key"], entry["text"]) for entry in loose)
    lines.append("triage each one:")
    lines.extend(TRIAGE_FORMS)
    return json.dumps({"decision": "block", "reason": "\n".join(lines)}, ensure_ascii=False)


def dispatch(payload):
    """The stdout text of one hook payload, or "" when the hook has nothing to say."""
    event = payload.get("hook_event_name")
    cwd = payload.get("cwd") or os.getcwd()
    session = payload.get("session_id")
    slug = repo_slug(cwd)
    if not slug:  # a global hook also runs outside a repository: nothing to say
        return ""
    ws_id, home, candidates = resolve_target(slug, session)
    if event == SESSION_START:
        if not ws_id:
            return unbound_start(slug, candidates)
        return session_output(slug, ws_id, home, session, os.environ.get("CLAUDE_ENV_FILE"))
    if event == USER_PROMPT:
        prompt = payload.get("prompt")
        if not ws_id or not isinstance(prompt, str) or not prompt.strip():
            return ""
        return prompt_output(slug, ws_id, home, session, prompt)
    if event == STOP:
        return stop_answer(slug, ws_id, home, payload) if ws_id else ""
    return ""


def stop_answer(slug, ws_id, home, payload):
    """The inbox block first, once per chain; else the batch notice, which never blocks."""
    if payload.get("stop_hook_active") is not True:
        cwd = payload.get("cwd") or os.getcwd()
        block = stop_output(slug, ws_id, home, repo_identity(cwd))
        if block:
            return block
    return stop_notice(slug, ws_id, home, payload)


def event_name(raw):
    try:
        value = json.loads(raw)
    except ValueError:
        return "-"
    return value.get("hook_event_name") if isinstance(value, dict) else "-"


def log_error(event, detail):
    """One line per failure; an unwritable log is the only thing left to swallow."""
    line = "%s %s %s" % (now().isoformat(), event or "-", " ".join(str(detail).split()))
    try:
        ERROR_LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(str(ERROR_LOG), "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        return  # the hook must never fail because its own log is unwritable


def cmd_hook(a):
    """Read one payload, print at most one answer, and always exit 0."""
    try:
        raw = sys.stdin.read()
    except (OSError, UnicodeError):
        raw = ""
    try:
        output = dispatch(json.loads(raw) if raw.strip() else {})
    except BaseException as exc:  # a hook failure must never break the session
        output = ""
        log_error(event_name(raw), "%s: %s" % (type(exc).__name__, exc))
    if output:
        sys.stdout.write(output if output.endswith("\n") else output + "\n")
        sys.stdout.flush()
    sys.exit(0)


def cmd_bind(a):
    slug = repo_slug(os.getcwd())
    if not slug:
        usage_error("not inside a git repository")
    if not valid_id(a.id):
        usage_error("invalid workstream id: use 1 to 64 letters, digits, dots, underscores or hyphens")
    if a.id not in open_candidates(slug):
        usage_error('workstream "%s" is not open for this repository' % a.id)
    session = a.session or os.environ.get("ATOMIC_SKILLS_SESSION")
    if not session:
        usage_error("no session: pass --session or set ATOMIC_SKILLS_SESSION")
    write_binding(session, slug, a.id)
    print("session %s bound to workstream %s" % (session, a.id))

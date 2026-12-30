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
With several open, the one whose home or branch is the payload's `cwd` comes
before the binding, and a prompt that belongs to none says it was not captured.

`Stop` reads only local facts: the inbox, the events and the pending review
files of this machine. It never runs `git log`, `git fetch`, `gh` or any other
network call; with several workstreams open, two local `rev-parse` reads name
the folder. The inbox block comes first and only once per chain
(`stop_hook_active`); with nothing to block, an open batch may add its notice
as a `systemMessage`, which never blocks (see ws_batch_hook).
"""
import json
import os
import shlex
import sys
from pathlib import Path

from delegate_lib.config import HOME
from delegate_lib.core import now, repo_identity, usage_error
from delegate_lib.ws_batch_hook import session_batch_line, stop_notice
from delegate_lib.ws_cli import current_loose_ends, next_view, status_view
from delegate_lib.ws_inbox import capture_line, capture_message, human_text
from delegate_lib.ws_loose import pending_loose_ends
from delegate_lib.ws_render import render_next_text, render_status_text
from delegate_lib.ws_resolve import INVALID_ID, folder_match, open_candidates, split_registries, valid_id
from delegate_lib.ws_session import read_binding, write_binding
from delegate_lib.ws_state import untriaged_messages, triaged_ids
from delegate_lib.ws_store import (
    current_git_context, read_events, read_inbox, read_registry, repo_slug,
)

SESSION_START = "SessionStart"
USER_PROMPT = "UserPromptSubmit"
STOP = "Stop"
MESSAGE_TEXT_CHARS = 80
ERROR_LOG = HOME / "delegate" / "workstreams" / "hook-errors.log"
# The destinations `workstream triage` takes, plus the way a new item inherits
# the message it came from. The text is fixed: the agent copies a form.
TRIAGE_FORMS = (
    "workstream triage <ids...> --no-demand",
    "workstream triage <ids...> --covered-by <item>",
    "workstream triage <ids...> --other-workstream <id>",
    "workstream add <type> --id <item> --title <title> --origin <id>",
)


def _registered_home(slug, ws_id):
    registry = read_registry(slug, ws_id) or {}
    return registry.get("home")


def resolve_target(slug, session, cwd):
    """The open workstream this payload belongs to and the repository's open ids.

    A single open workstream takes everything and is bound to the session. With
    several, the one whose home or branch is the payload's folder wins, then the
    session binding; the folder never changes that binding.
    """
    opened, _ = split_registries(slug)
    homes = {ws_id: registry["home"] for ws_id, registry in opened}
    candidates = list(homes)
    if len(candidates) > 1:
        matched = folder_match(opened, current_git_context(cwd))
        if matched:
            return matched[0], matched[1], candidates
    bound = bound_id(slug, session, candidates)
    if bound:
        return bound, homes[bound], candidates
    if len(candidates) == 1 and session:
        write_binding(session, slug, candidates[0])
        return candidates[0], homes[candidates[0]], candidates
    return None, None, candidates


def bound_id(slug, session, candidates):
    """The open workstream this session is bound to, or None."""
    bound = read_binding(session) or {}
    if bound.get("slug") == slug and bound.get("id") in candidates:
        return bound["id"]
    return None


def open_hint(candidates):
    """What a session that belongs to no open workstream needs to know."""
    return "\n".join([
        "open workstreams: %s" % ", ".join(candidates),
        "messages typed in this folder are not captured: work in the home or branch of one,"
        " or record one with: workstream say --workstream <id> --text \"<message>\"",
    ])


def not_captured(candidates):
    """The one line that says a message reached no workstream."""
    return ("this message was NOT captured: it belongs to no open workstream (%s); record it with"
            " `workstream say --workstream <id> --text \"<message>\"`" % ", ".join(candidates))


def unbound_start(slug, candidates):
    """The open workstreams, plus the batch line of every candidate that has one.

    A session that starts after `/clear` may carry a new id with no binding;
    the living state path must reach it all the same.
    """
    lines = [open_hint(candidates)] if candidates else []
    for ws_id in candidates:
        home = _registered_home(slug, ws_id)
        line = session_batch_line(Path(home), ws_id) if home else ""
        if line:
            lines.append("%s: %s" % (ws_id, line))
    return "\n".join(lines)


def prompt_output(slug, ws_id, home, session, prompt):
    message = capture_message(slug, ws_id, session, prompt, "hook")
    return capture_line(slug, ws_id, home, message["id"])


def append_exports(env_file, session, ws_id):
    """Add the session exports to its env file, once per session.

    `ws_id` is the bound workstream, not the one of the folder: outside every
    open home the commands then reach the same workstream as the hook.
    """
    if not env_file or not session:
        return
    lines = ["export ATOMIC_SKILLS_SESSION=%s" % shlex.quote(str(session))]
    if ws_id:
        lines.append("export ATOMIC_SKILLS_WORKSTREAM=%s" % shlex.quote(str(ws_id)))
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


def session_output(slug, ws_id, home):
    events, skipped, definition, items, states, untriaged = status_view(slug, ws_id, home)
    facts = {"untriaged": untriaged, "skipped": skipped, "loose_ends": current_loose_ends(events, ws_id)}
    lines = [
        "workstream %s (%s)" % (ws_id, definition.get("goal") or ""),
        render_status_text(definition, items, states, facts),
        render_next_text(next_view(slug, ws_id, home)),
    ]
    batch_line = session_batch_line(home, ws_id)
    if batch_line:
        lines.append(batch_line)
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
    ws_id, home, candidates = resolve_target(slug, session, cwd)
    if event == SESSION_START:
        if not ws_id:
            return unbound_start(slug, candidates)
        append_exports(os.environ.get("CLAUDE_ENV_FILE"), session,
                       bound_id(slug, session, candidates))
        return session_output(slug, ws_id, home)
    if event == USER_PROMPT:
        prompt = payload.get("prompt")
        prompt = human_text(prompt) if isinstance(prompt, str) else ""
        if not candidates or not prompt.strip():
            return ""
        if not ws_id:
            return not_captured(candidates)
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
        usage_error(INVALID_ID)
    if a.id not in open_candidates(slug):
        usage_error('workstream "%s" is not open for this repository' % a.id)
    session = a.session or os.environ.get("ATOMIC_SKILLS_SESSION")
    if not session:
        usage_error("no session: pass --session or set ATOMIC_SKILLS_SESSION")
    write_binding(session, slug, a.id)
    print("session %s bound to workstream %s" % (session, a.id))

"""Session binding helpers for workstream hooks and pipeline limits."""
import json
import re

from delegate_lib.config import HOME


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

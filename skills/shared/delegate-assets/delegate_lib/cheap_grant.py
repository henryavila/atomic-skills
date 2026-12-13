"""The operator's yes to the cheap reviewer, given once for a session or a batch.

`--allow-claude-review` is the yes for one command. `cheap-review allow --scope
<name>` records the yes once, with the reason the operator gave and an end
time; while it lasts, `--cheap-review-grant <name>` on `run`, `pipeline` and
`review-pending` stands for `--allow-claude-review`. Nothing grants itself: the
orchestrator writes a grant only after the operator said yes to the cheap
reviewer for that session or batch, and the grant is in the audit log.
"""
import datetime as dt
import json
import sys

from delegate_lib.config import (
    CHEAP_REVIEW_GRANT_DEFAULT_H, CHEAP_REVIEW_GRANT_MAX_H, CHEAP_REVIEW_GRANTS, CLAUDE_REVIEWS,
)
from delegate_lib.core import append, now, usage_error
from delegate_lib.remote_protocol import safe_remote_name


def grant_path(scope):
    return CHEAP_REVIEW_GRANTS / f"{safe_remote_name(scope)}.json"


def read_grant(scope):
    """The grant of this scope, or None when there is none or it is unreadable."""
    try:
        data = json.loads(grant_path(scope).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and data.get("scope") == scope else None


def grant_expired(grant, at=None):
    try:
        until = dt.datetime.fromisoformat(grant["until"])
    except (KeyError, TypeError, ValueError):
        return True
    return (at or now()) >= until


def apply_cheap_review_grant(a):
    """Turn a valid --cheap-review-grant into --allow-claude-review; refuse any other."""
    scope = getattr(a, "cheap_review_grant", None)
    if not scope:
        return
    grant = read_grant(scope)
    if grant is None:
        usage_error(f'no cheap-review grant "{scope}": record the operator\'s yes first with '
                    f"`cheap-review allow --scope {scope} --reason <their words>`")
    if grant_expired(grant):
        usage_error(f'the cheap-review grant "{scope}" ended at {grant.get("until")}: '
                    "ask the operator again before recording a new one")
    a.allow_claude_review = True
    print(f'delegate: cheap reviewer allowed by grant "{scope}" until {grant["until"]}',
          file=sys.stderr)


def cmd_cheap_review(a):
    if a.action == "allow":
        if not a.reason or not a.reason.strip():
            usage_error("--reason is required: write what the operator said yes to")
        hours = a.hours
        if hours <= 0 or hours > CHEAP_REVIEW_GRANT_MAX_H:
            usage_error(f"--hours must be above 0 and at most {CHEAP_REVIEW_GRANT_MAX_H}")
        start = now()
        grant = {"scope": a.scope, "reason": a.reason.strip(), "profiles": list(CLAUDE_REVIEWS),
                 "from": start.isoformat(timespec="seconds"),
                 "until": (start + dt.timedelta(hours=hours)).isoformat(timespec="seconds")}
        CHEAP_REVIEW_GRANTS.mkdir(parents=True, exist_ok=True)
        grant_path(a.scope).write_text(json.dumps(grant, indent=1) + "\n", encoding="utf-8")
        append({"kind": "cheap_review_grant", "at": grant["from"], **grant})
        print(f'cheap-review grant "{a.scope}" until {grant["until"]}: '
              f"pass --cheap-review-grant {a.scope}")
    elif a.action == "revoke":
        grant_path(a.scope).unlink(missing_ok=True)
        append({"kind": "cheap_review_revoked", "at": now().isoformat(timespec="seconds"),
                "scope": a.scope})
        print(f'cheap-review grant "{a.scope}" revoked')
    else:
        grants = sorted(CHEAP_REVIEW_GRANTS.glob("*.json")) if CHEAP_REVIEW_GRANTS.is_dir() else []
        shown = 0
        for path in grants:
            try:
                grant = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            state = "ended" if grant_expired(grant) else "active"
            print(f'{grant.get("scope")} | {state} until {grant.get("until")} | {grant.get("reason")}')
            shown += 1
        if not shown:
            print("no cheap-review grant")


def add_cheap_review_parser(sub):
    p = sub.add_parser("cheap-review", help="record the operator's yes to the cheap reviewer "
                                            "for a session or batch")
    p.add_argument("action", choices=["allow", "show", "revoke"])
    p.add_argument("--scope", help="name of the session or batch the yes covers")
    p.add_argument("--reason", help="allow: what the operator said yes to, in their words")
    p.add_argument("--hours", type=float, default=CHEAP_REVIEW_GRANT_DEFAULT_H,
                   help=f"allow: how long the grant lasts, default {CHEAP_REVIEW_GRANT_DEFAULT_H}, "
                        f"at most {CHEAP_REVIEW_GRANT_MAX_H}")

    def run(a):
        if a.action in ("allow", "revoke") and not a.scope:
            usage_error(f"cheap-review {a.action} needs --scope")
        cmd_cheap_review(a)

    p.set_defaults(f=run)

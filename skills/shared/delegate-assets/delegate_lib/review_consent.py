"""The operator's yes to a review: `--confirmed`, or the approval of a workstream.

Inside a workstream the operator approves the routes once, so `review
--workstream <id>` asks for nothing more, and a reviewer that approval does not
name is refused before anything runs.
"""
import dataclasses
from pathlib import Path

from delegate_lib.config import MODELS
from delegate_lib.core import usage_error
from delegate_lib.ws_approval import latest_approval, normalize_profiles
from delegate_lib.ws_cli import open_events
from delegate_lib.ws_items import fold_events
from delegate_lib.ws_plan import PLAN_FILE
from delegate_lib.ws_resolve import resolve_workstream
from delegate_lib.ws_store import repo_slug, workstream_folder

APPROVE_HINT = "run `workstream approve --message <id> --route <profiles> --review-route <profiles>` first"


@dataclasses.dataclass
class Consent:
    """What the approval of a workstream gives a review; empty outside one."""
    workstream: object = None
    review_route: tuple = ()
    allow_claude_review: bool = False
    allow_muse: bool = False
    reason: str = ""

    def refusal(self, route, author_family):
        """Why the approval does not cover `route`, or "" when it does. A
        reviewer of the author family is never launched, so it needs no yes."""
        if self.reason:
            return self.reason
        outside = [p for p in route if p not in self.review_route and MODELS[p][2] != author_family]
        if not outside:
            return ""
        return "the approval of workstream %s does not name the reviewer %s: %s" % (
            self.workstream, ", ".join(outside), APPROVE_HINT)


def _refuse_own_consent(a):
    given = [flag for flag, value in (("--allow-claude-review", a.allow_claude_review),
                                      ("--cheap-review-grant", a.cheap_review_grant)) if value]
    # A grant sets the other option too: name what the operator typed.
    if given:
        usage_error("%s cannot be given with --workstream; its approval says whether a "
                    "Claude reviewer may run" % given[-1])


def _plan_route(a, home, ws_id, events):
    """The reviewers `init` showed for the workstream's own plan; empty for any other review."""
    if a.kind != "plan" or Path(a.artifact).resolve() != (workstream_folder(home, ws_id) / PLAN_FILE).resolve():
        return ()
    policy = fold_events(events)[0].get("policy")
    return tuple((policy.get("plan_review_route") or ()) if isinstance(policy, dict) else ())


def workstream_consent(a, cwd):
    """The consent the latest approval of `--workstream` holds; exit 2 when the
    workstream is unknown or closed."""
    _refuse_own_consent(a)
    slug = repo_slug(cwd)
    if not slug:
        usage_error("--workstream needs a --cwd inside a git repository")
    ws_id, home = resolve_workstream(slug, a.workstream)
    events = open_events(Path(home), ws_id)
    plan_route = _plan_route(a, home, ws_id, events)
    if plan_route:
        return Consent(ws_id, plan_route)
    approval = latest_approval(events)
    if approval is None:
        return Consent(ws_id, reason="workstream %s has no approved route: %s" % (ws_id, APPROVE_HINT))
    return Consent(ws_id, tuple(normalize_profiles(approval.get("review_route"), review=True)),
                   bool(approval.get("allow_claude_review")), bool(approval.get("allow_muse")))

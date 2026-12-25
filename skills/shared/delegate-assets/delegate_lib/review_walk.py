"""Walk a review route: the one loop every review of the runner goes through.

A pipeline review, `review-pending` and `review` all try the reviewers of a
route in order until one of them reads the work. What each caller keeps for
itself is how a step is launched and which profiles it skips before launching;
the order of decisions after a step is the same everywhere and lives here.
"""
import dataclasses

from delegate_lib.config import NO_CAPACITY, OVER_MODEL_CAP, REVIEW_RETRY
from delegate_lib.core import tree_snapshot

TREE_CHANGED_ERROR = "review_wrote: tree changed after gate"


@dataclasses.dataclass
class WalkResult:
    """How a walk ended. `outcome` is None when every reviewer was tried and
    none read the work: the caller then decides with `exhausted_outcome`."""
    outcome: object = None
    profile: object = None
    rec: object = None
    error: str = ""


def walk_review_route(profiles, run_step, cwd, snapshot, skip=None):
    """Run `run_step(profile)` for each profile until one reviewer reads the work.

    `skip(profile)` returns true for a profile that must not be launched; the
    caller records why. A reviewer that changed the tree ends the walk, because
    a write is never safe to retry. A failure in REVIEW_RETRY moves to the next
    profile; any other failure ends the walk with its error.
    """
    for profile in profiles:
        if skip is not None and skip(profile):
            continue
        rec = run_step(profile)
        if tree_snapshot(cwd) != snapshot:
            return WalkResult("no_reviewer", profile, rec, TREE_CHANGED_ERROR)
        if rec["failure"] in REVIEW_RETRY:
            continue
        if rec["failure"] == "none":
            return WalkResult("reviewed", profile, rec)
        hint = f": {rec['hint']}" if rec.get("hint") else ""
        return WalkResult("no_reviewer", profile, rec, rec["failure"] + hint)
    return WalkResult()


def exhausted_outcome(tried, waiting_elsewhere=False):
    """`review_pending` when only capacity stopped the route, else `no_reviewer`.

    A reviewer refused for size will refuse again, so it does not decide.
    `waiting_elsewhere` is true when a reviewer was skipped for a reason that
    ends by itself (cooling, not offered by the catalogue right now).
    """
    waiting = [rec for rec in tried if rec["failure"] != OVER_MODEL_CAP]
    if (waiting or waiting_elsewhere) and all(rec["failure"] in NO_CAPACITY for rec in waiting):
        return "review_pending"
    return "no_reviewer"

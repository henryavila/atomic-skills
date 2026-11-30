from delegate_lib.availability import (
    usable,
)
from delegate_lib.config import (
    ALIASES, MODELS, PENDING, REMOVED_PROFILES, REMOVED_PROFILE_MESSAGE, REVIEW_PROFILES,
)
from delegate_lib.remote_protocol import (
    safe_remote_name,
)


def pending_files(task_id=None, project=None):
    if not PENDING.is_dir():
        return []
    return sorted(p for p in PENDING.glob("*/*.json")
                  if (task_id is None or p.stem == safe_remote_name(task_id))
                  and (project is None or p.parent.name == safe_remote_name(project)))


def first_reviewer_back(executor_family, review_route, avail):
    """Text for a pending review: who can review now, or who returns first."""
    reviewers = [p for p in review_route if MODELS[p][2] != executor_family]
    if any(usable(p, avail) for p in reviewers):
        return "a reviewer is usable now"
    back = sorted((avail[p]["cooling_until"], p) for p in reviewers
                  if avail[p]["found"] and avail[p]["cooling_until"])
    return f"first back: {back[0][1]} at {back[0][0]}" if back else "no reviewer CLI was found"


def canonical_route(raw, review=False, validate=True):
    """The profiles of a route option: aliases resolved, a list joined, and
    review names mapped to their review profile. `validate` refuses a removed
    or unknown profile; callers that report the reason themselves turn it off."""
    text = ",".join(str(part) for part in raw) if isinstance(raw, (list, tuple)) else str(raw or "")
    route = [ALIASES.get(p.strip(), p.strip()) for p in text.split(",") if p.strip()]
    if validate:
        for p in route:
            if p in REMOVED_PROFILES:
                raise ValueError(REMOVED_PROFILE_MESSAGE.format(name=p))
        if not route or any(p not in MODELS for p in route):
            raise ValueError(f"invalid route: {raw}")
    if review:
        route = [REVIEW_PROFILES.get(p, p) for p in route]
    return route

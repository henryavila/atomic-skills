from delegate_lib.availability import (
    usable,
)
from delegate_lib.config import (
    AGY_MODEL_PATTERNS, ALIASES, MODELS, ORCHESTRATOR, PENDING, REMOVED_PROFILES, REMOVED_PROFILE_MESSAGE,
    REVIEW_PROFILES,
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
    gone = [p for p in reviewers if avail[p].get("offered") is False]
    parts = []
    if back:
        parts.append(f"first back: {back[0][1]} at {back[0][0]}")
    if gone:
        parts.append("not offered: " + ", ".join(
            f"{p} ({AGY_MODEL_PATTERNS[p]} not in agy models)" if p in AGY_MODEL_PATTERNS else p
            for p in gone))
    return "; ".join(parts) if parts else "no reviewer CLI was found"


def route_profiles(raw):
    """The profiles of a route option, aliases resolved and a list joined."""
    text = ",".join(str(part) for part in raw) if isinstance(raw, (list, tuple)) else str(raw or "")
    return [ALIASES.get(p.strip(), p.strip()) for p in text.split(",") if p.strip()]


def review_profiles(raw):
    """The profiles of a review route, review names mapped to their profile."""
    return [REVIEW_PROFILES.get(p, p) for p in route_profiles(raw)]


def _validate_route(route, raw):
    for profile in route:
        if profile in REMOVED_PROFILES:
            raise ValueError(REMOVED_PROFILE_MESSAGE.format(name=profile))
    if not route or any(profile not in MODELS for profile in route):
        raise ValueError(f"invalid route: {raw}")


def canonical_route(raw):
    """The profiles of an executor route option; an unknown one is refused."""
    route = route_profiles(raw)
    if set(route) == {ORCHESTRATOR}:
        return [ORCHESTRATOR]
    if ORCHESTRATOR in route:
        raise ValueError(f"{ORCHESTRATOR} goes alone in a route: {raw}")
    _validate_route(route, raw)
    return route


def canonical_review_route(raw):
    """The profiles of a review route option; an unknown one is refused."""
    route = review_profiles(raw)
    _validate_route(route, raw)
    return route

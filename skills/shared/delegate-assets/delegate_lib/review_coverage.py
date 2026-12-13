"""How many families read the work before a Claude reviewer does.

A Claude reviewer is the last reserve of a review route. When only one family
other than Claude stands before it, one provider limit (the Codex weekly limit,
say) sends every review of the batch to Claude. `route` and `pipeline` say so.
"""
from delegate_lib.config import (
    MODELS, REVIEW_ROUTES,
)

CLAUDE_FAMILY = "anthropic"
MIN_FAMILIES_BEFORE_CLAUDE = 2


def families_before_claude(author_family, route, usable_now=None):
    """(families before the first Claude profile, that profile) of a review route.

    The families are the distinct non-Claude families other than the author's,
    in route order, counting only the profiles `usable_now` accepts when it is
    given; a Claude profile out of use is passed over, since the review would
    go on to the next one. The profile is None when the route names no Claude
    reviewer that can run.
    """
    families, claude = [], None
    for profile in route:
        family = MODELS[profile][2]
        if family == CLAUDE_FAMILY:
            if usable_now is not None and not usable_now(profile):
                continue
            claude = profile
            break
        if family == author_family or family in families:
            continue
        if usable_now is None or usable_now(profile):
            families.append(family)
    return families, claude


def short_review_route(author_family, route, usable_now=None):
    """One warning line when a Claude reviewer comes after fewer than two other families, else None.

    Without `usable_now` the route is the one the operator gave, and the line
    names what the default route of the author family would add. With it, the
    route is the default one and the line names what is out of use now. A
    route that is short by design (no other family exists for that author)
    gets no line: there is nothing to add or to wait for.
    """
    families, claude = families_before_claude(author_family, route, usable_now)
    if claude is None or len(families) >= MIN_FAMILIES_BEFORE_CLAUDE:
        return None
    named = ", ".join(families) if families else "none"
    others = [p for p in route if MODELS[p][2] not in (CLAUDE_FAMILY, author_family)]
    if usable_now is None:
        left_out = [p for p in REVIEW_ROUTES.get(author_family, [])
                    if MODELS[p][2] not in (CLAUDE_FAMILY, author_family, *families)]
        if not left_out:
            return None
        advice = f"; add {', '.join(left_out)} before it, or say why the route stays short"
        now = ""
    else:
        # The route `route` prints is reordered by quota, so a profile out of
        # use can stand after the Claude reviewer: look at the whole route.
        # A route that cannot reach two families even with every profile
        # usable (Codex work: Gemini only) is short by design.
        if len({MODELS[p][2] for p in others}) < MIN_FAMILIES_BEFORE_CLAUDE:
            return None
        idle = [p for p in others if not usable_now(p)]
        if not idle:
            return None
        advice = f"; out of use now: {', '.join(idle)}"
        now = " usable now"
    return (f"short review route for {author_family} work: {len(families)} non-Claude "
            f"{'family' if len(families) == 1 else 'families'}{now} ({named}) before {claude}{advice}")


def short_review_routes(executor_route, review_route, usable_now=None, per_family=None):
    """The warnings of the review route for each executor family of the executor route.

    `per_family` maps a family to its own review route, as `route` prints them;
    without it every family shares `review_route`, as in `pipeline`.
    """
    warnings = []
    for family in dict.fromkeys(MODELS[p][2] for p in executor_route):
        reviewers = per_family[family] if per_family is not None else review_route
        warning = short_review_route(family, reviewers, usable_now)
        if warning:
            warnings.append(warning)
    return warnings

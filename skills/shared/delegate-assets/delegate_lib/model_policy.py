import sys
from fnmatch import fnmatchcase

from delegate_lib.availability import (
    agy_claude_model,
)
from delegate_lib.config import (
    AGY_MODEL_FAMILIES, CLAUDE_REVIEW, CLAUDE_REVIEWS, FAMILIES_TEXT, FLASH_MODEL, FLASH_PROFILES,
    HY4_FLASH_MODEL, MODELS, MUSE_MODEL, MUSE_WARNING, OPENCODE_FAMILIES, OPENCODE_MODELS,
    ORCHESTRATOR, SAVANT_MODEL, SAVANT_WARNING,
)
from delegate_lib.core import (
    usage_error,
)


def check_model_allowed(role, executor, model, profile=None):
    """The one check for the OpenCode rule.

    OpenCode runs DeepSeek Flash, Hy4 flash, SubQ Savant 1.4 Free and Muse Spark
    only. DELEGATE_OPENCODE_MODEL may name nothing but Flash: a Flash profile it
    points at another model, Hy4 flash, Savant or Muse included, is refused,
    while the Hy4 flash, Savant and Muse profiles keep their fixed models, and an
    override cannot point them elsewhere. The reviewer rule lives in
    check_review_family and in the pipeline family check, not here. Called after
    every alias, profile, flag and environment override is resolved, and before
    anything is launched or any slot is taken.
    """
    if executor != "opencode":
        return
    pinned = MODELS.get(profile)
    if (model not in OPENCODE_MODELS
            or (profile in FLASH_PROFILES and model != FLASH_MODEL)
            or (pinned and pinned[0] == "opencode" and profile not in FLASH_PROFILES
                and model != pinned[1])):
        print(f"delegate: OpenCode runs only {FLASH_MODEL}, {HY4_FLASH_MODEL}, "
              f"{SAVANT_MODEL} and {MUSE_MODEL}; use codex or agy for another model",
              file=sys.stderr)
        sys.exit(2)


def model_family(executor, model, family=None):
    """The family a model belongs to, from its id when no table names it.

    OpenCode and Antigravity launch ids a profile table does not know; their
    family comes from the same patterns the routes use, never from an exact id.
    None means unknown, and an unknown family is never used for a review.
    """
    if executor == "opencode":
        return OPENCODE_FAMILIES.get(model, family)
    if executor == "agy":
        return next((f for pattern, f in AGY_MODEL_FAMILIES if fnmatchcase(model, pattern)), None)
    if executor == "claude":
        return "anthropic"
    if executor == "codex":
        # A raw --model has no profile family; the table names the model the
        # runner launches, exactly as it did before an agy id could be resolved.
        return family or next((f for e, m, f in MODELS.values() if e == executor and m == model), None)
    return family


def check_review_family(role, executor, model, family, author_family):
    """A standalone review names the author's family; it is never the reviewer's own."""
    if role != "review":
        return
    family = model_family(executor, model, family)
    if family is None:
        usage_error(f"the family of {model} is unknown; a review is never launched "
                    "when the runner cannot tell which family wrote it")
    if not author_family:
        return
    if family == author_family:
        usage_error("the reviewer is never of the family that wrote the code: "
                    f"{model} is {family} and cannot review {author_family} work")


def check_claude_review(executor, role, allowed, author_family, host=None):
    """The rules of the fallback reviewer, checked before anything is launched."""
    if executor != "claude":
        return
    if role != "review":
        usage_error(f"{CLAUDE_REVIEW} only reviews; there is no Claude executor profile")
    if not allowed:
        usage_error(f"{CLAUDE_REVIEW} needs --allow-claude-review: pass it only after the operator "
                    "said yes to a Claude review for this task")
    if not author_family:
        usage_error(f"{CLAUDE_REVIEW} needs --author-family <family of the model that wrote the code> "
                    f"({FAMILIES_TEXT})")
    if author_family == "anthropic":
        usage_error("the reviewer is never of the family that wrote the code: "
                    f"{CLAUDE_REVIEW} cannot review work written by a Claude model")
    if host:
        usage_error(f"{CLAUDE_REVIEW} does not run on a remote host; drop --host for this review")


def check_agy_claude(executor, model, role, author_family):
    """A Claude model on Antigravity only reviews, and never a Claude model's code."""
    if not agy_claude_model(executor, model):
        return
    if role != "review":
        usage_error(f"Claude models on Antigravity only review; {model} cannot take the role {role}")
    if not author_family:
        usage_error(f"{model} on Antigravity needs --author-family <family of the model that wrote "
                    f"the code> ({FAMILIES_TEXT})")
    if author_family == "anthropic":
        usage_error("the reviewer is never of the family that wrote the code: "
                    f"{model} cannot review work written by a Claude model")


def claude_last(route):
    """The cheap reviewer goes after every other reviewer, wherever it was named."""
    return [p for p in route if p not in CLAUDE_REVIEWS] + [p for p in route if p in CLAUDE_REVIEWS]


def check_one_cheap_reviewer(route):
    """A review route names one cheap reviewer at most: never Sonnet and Haiku together."""
    named = [p for p in dict.fromkeys(route) if p in CLAUDE_REVIEWS]
    if len(named) > 1:
        usage_error("a review route names one cheap reviewer at most, never two: "
                    f"{', '.join(named)}; keep the one `route --risk` names")


def check_executor_route(route, role, allow_claude_review):
    """Every executor profile of a pipeline route may take the role."""
    for profile in route:
        if profile == ORCHESTRATOR:
            continue
        executor, model, _ = MODELS[profile]
        check_model_allowed(role, executor, model, profile)
        check_claude_review(executor, role, allow_claude_review, None)
        check_agy_claude(executor, model, role, None)


def check_savant(model):
    """Savant runs after its warning, and is never refused: it is the reserve."""
    if model != SAVANT_MODEL:
        return
    print(f"delegate: WARNING: {SAVANT_WARNING}", file=sys.stderr)


def check_muse(model, allow_muse):
    """Muse runs only when the operator asked for it by name, and always after the warning."""
    if model != MUSE_MODEL:
        return
    if not allow_muse:
        usage_error(f"{MUSE_WARNING}. Run it only when the operator asked for Muse by name, "
                    "after showing them this warning, and pass --allow-muse")
    print(f"delegate: WARNING: {MUSE_WARNING}", file=sys.stderr)

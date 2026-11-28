import sys

from delegate_lib.availability import (
    agy_claude_model,
)
from delegate_lib.config import (
    CLAUDE_REVIEW, FAMILIES_TEXT, FLASH_MODEL, FLASH_PROFILES, MODELS, MUSE_MODEL,
    OPENCODE_FAMILIES, OPENCODE_MODELS,
)
from delegate_lib.core import (
    usage_error,
)


def check_model_allowed(role, executor, model, profile=None):
    """The one check for the OpenCode rule.

    OpenCode runs DeepSeek Flash and Muse Spark only, and DELEGATE_OPENCODE_MODEL
    may name nothing but Flash: a Flash profile it points at another model, Muse
    included, is refused, while the Muse profiles keep their fixed model. The
    reviewer rule lives in check_review_family and in the pipeline family check,
    not here. Called after every alias, profile, flag and environment override
    is resolved, and before anything is launched or any slot is taken.
    """
    if executor != "opencode":
        return
    if model not in OPENCODE_MODELS or (profile in FLASH_PROFILES and model != FLASH_MODEL):
        print(f"delegate: OpenCode runs only {FLASH_MODEL} and {MUSE_MODEL}; "
              "use codex or agy for another model",
              file=sys.stderr)
        sys.exit(2)


def check_review_family(role, executor, model, family, author_family):
    """A standalone review names the author's family; it is never the reviewer's own."""
    if role != "review" or not author_family:
        return
    if executor == "opencode":
        family = OPENCODE_FAMILIES.get(model, family)
    elif family is None:
        family = next((f for e, m, f in MODELS.values() if e == executor and m == model), None)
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
    """The fallback reviewer goes after every other reviewer, wherever it was named."""
    return [p for p in route if p != CLAUDE_REVIEW] + [p for p in route if p == CLAUDE_REVIEW]

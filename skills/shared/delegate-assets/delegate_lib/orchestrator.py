"""The `orchestrator` route: the model of the session writes the code itself.

`orchestrator` is not a model the runner can launch, so it stays out of
`MODELS`: it has no CLI, no slot and no quota. A route names it alone, its
family is the `orchestrator_family` of the layered config, and the pipeline
starts at the scope check of the commits that are already there.
"""
import contextlib

from delegate_lib import route_config
from delegate_lib.config import MODELS, ORCHESTRATOR
from delegate_lib.core import git, tree_snapshot, usage_error
from delegate_lib.review_checkout import checkout_at

MODEL_NAMES = {"anthropic": "Claude", "openai": "Codex", "gemini": "Gemini"}


def orchestrator_name(family):
    """How a table shows the orchestrator as the executor of a card."""
    return MODEL_NAMES.get(family, family)


def profile_family(profile, orchestrator_family):
    """The family that writes the code of an executor profile."""
    return orchestrator_family if profile == ORCHESTRATOR else MODELS[profile][2]


def is_orchestrator(raw):
    """Whether a route option names the orchestrator."""
    return ORCHESTRATOR in [part.strip() for part in str(raw or "").split(",")]


def require_review_route(family, review_route):
    """Refuse orchestrator work that no reviewer of another family can read."""
    if any(MODELS[p][2] != family for p in review_route if p in MODELS):
        return
    said = (f"every reviewer of the route is {family} too" if review_route
            else "it has no review route")
    usage_error(f"{ORCHESTRATOR} writes as {family} and {said}; set review_routes.{family} "
                f"(`config set review_routes.{family} <profiles> --scope user`) or pass --review-route")


def fill_review_route(a, home):
    """A card of the orchestrator takes the configured review route when it names none."""
    if a.item_type != "card" or a.review_route or not is_orchestrator(a.route):
        return
    try:
        cfg = route_config.load(home)
    except route_config.ConfigError as exc:
        usage_error(str(exc))
    route = cfg.review_route(cfg.orchestrator_family())
    require_review_route(cfg.orchestrator_family(), route)
    a.review_route = ",".join(route)


def committed_work(cwd, base, integration_ref):
    """The commit the orchestrator's work starts from; refuse work that is not committed.

    The start is `--base`, else the merge base with the integration branch: the
    commits are already there, so HEAD is the end of the work and not its start.
    """
    if not base and not integration_ref:
        usage_error(f"the {ORCHESTRATOR} route needs --base <commit>: the commit your work starts from")
    head = git(cwd, "rev-parse", "HEAD")
    named = base or integration_ref
    commit = git(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", f"{named}^{{commit}}")
    start = commit and git(cwd, "merge-base", commit, head)
    if not start or (base and start != commit):
        usage_error(f"{named} is not a commit the work of {cwd} starts from")
    if tree_snapshot(cwd)[1]:
        usage_error(f"{cwd} has uncommitted changes: commit the work of this card first")
    if start == head:
        usage_error(f"{cwd} has no commit after {start[:10]}: write the work of this card there, "
                    "commit it and run this again")
    return start


def moved_head(cwd, head):
    """Why the gate does not speak for `head` any more, or None."""
    current = git(cwd, "rev-parse", "HEAD")
    if current == head:
        return None
    return (f"HEAD moved from {head[:10]} to {current[:10]} while the gate ran, so the gate "
            "judged no single commit; run it again")


@contextlib.contextmanager
def review_folder(cwd, commit, copied):
    """The folder of a review: a copy of `commit` when the author goes on working in `cwd`."""
    if not copied:
        yield cwd
        return
    with checkout_at(cwd, commit, always=True) as checkout:
        yield checkout.cwd

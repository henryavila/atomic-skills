"""The project's quality gate inside a workstream: its command, its debt, the package check.

`policy.quality_gate` keeps the state of the regime and the command of the one
gate script, which takes `changed` and `full`. Only an `installed` regime is
enforced; a leva keeps the one in force when it opened.
"""
from pathlib import Path

from delegate_lib import route_config
from delegate_lib.config import CLAUDE_REVIEWS, MUSE_PROFILES
from delegate_lib.core import git, usage_error
from delegate_lib.review_routes import canonical_review_route

GATE_SCRIPT = "scripts/qa.sh"
REGIME_FILES = (GATE_SCRIPT, "qa/ratchet.py", "qa/stacks.tsv", "qa/ceilings.tsv", "qa/dimensions.tsv")
DEBT_DIR = "qa/debt"
REFUSED = "none"


def _config(home):
    try:
        return route_config.load(home)
    except route_config.ConfigError as exc:
        usage_error(str(exc))


def author_family(home):
    """The family of the model that writes the cards."""
    return _config(home).orchestrator_family()


def plan_route(raw, home):
    """The reviewers of the plan: the named ones, else the configured route of the author.

    `init` shows this route and its yes covers it, so it holds no reviewer that
    needs a yes of its own.
    """
    special = set(CLAUDE_REVIEWS) | set(MUSE_PROFILES)
    if raw:
        try:
            route = canonical_review_route(raw)
        except ValueError as exc:
            usage_error(str(exc))
        refused = [profile for profile in route if profile in special]
        if refused:
            usage_error("--plan-review-route takes no cheap reviewer and no Muse: " + ", ".join(refused))
        return route
    config = _config(home)
    family = config.orchestrator_family()
    route = [p for p in config.review_route(family) if p not in special]
    if not route:
        usage_error("no reviewer is configured for the plan: pass --plan-review-route <profiles>, or set "
                    "review_routes.%s in the delegate config; --plan-review off turns the review off" % family)
    return route


def detect(folder, named=None):
    """The regime of the project in `folder`: its state, its command and what is missing."""
    if named is not None:
        named = " ".join(named.split())
        if not named:
            usage_error("--quality-gate needs the gate command, or %s" % REFUSED)
        if named == REFUSED:
            return {"state": "declined", "command": None}
        return {"state": "installed", "command": named}
    missing = [name for name in REGIME_FILES if not (Path(folder) / name).is_file()]
    command = None if GATE_SCRIPT in missing else "bash " + GATE_SCRIPT
    if not missing:
        return {"state": "installed", "command": command}
    if len(missing) == len(REGIME_FILES):
        return {"state": "absent", "command": None}
    return {"state": "partial", "command": command, "missing": missing}


def regime_line(regime):
    line = "quality gate: " + regime["state"]
    if regime.get("missing"):
        line += " (missing: %s)" % ", ".join(regime["missing"])
    return line + ("; command: " + regime["command"] if regime.get("command") else "")


def gate_command(definition):
    """The gate command this workstream enforces, or None."""
    policy = definition.get("policy")
    regime = policy.get("quality_gate") if isinstance(policy, dict) else None
    if isinstance(regime, dict) and regime.get("state") == "installed":
        return regime.get("command")
    return None


def card_warning(definition, item_id, gate):
    """The warning of a card whose gate leaves the project's own gate out, or None."""
    command = gate_command(definition)
    if not command or not gate or command + " changed" in gate:
        return None
    return ('warning: the gate of card "%s" does not run the project gate: start it with '
            "`%s changed && ...`" % (item_id, command))


def debt_at(home, ref):
    """The recorded debt at a commit, `{"commit", "items", "metrics"}`; None when unreadable."""
    commit = git(str(home), "rev-parse", "--verify", "--quiet", "%s^{commit}" % ref) if ref else ""
    if not commit:
        return None
    metrics: dict = {}
    for line in git(str(home), "grep", "-I", "-e", "", commit, "--", DEBT_DIR).splitlines():
        _, path, entry = line.split(":", 2)
        try:
            value = float(entry.rsplit("\t", 1)[1])
        except (IndexError, ValueError):
            continue
        count, total = metrics.get(Path(path).stem, (0, 0))
        metrics[Path(path).stem] = (count + 1, round(total + value, 4))
    return {"commit": commit, "items": sum(count for count, _ in metrics.values()),
            "metrics": {name: list(pair) for name, pair in sorted(metrics.items())}}


def debt_rise(before, after):
    """The metrics with more items, or a higher total, than at the open."""
    risen = []
    for name, (count, total) in after["metrics"].items():
        old_count, old_total = before["metrics"].get(name) or (0, 0)
        if count > old_count or total > old_total:
            risen.append("%s (%d items, total %g; was %d, %g)" % (
                name, count, total, old_count, old_total))
    return risen


def opening(definition, home, branch):
    """What a leva keeps of the regime in force when it opens, or None."""
    command = gate_command(definition)
    if not command:
        return None
    start = git(str(home), "rev-parse", "--verify", "--quiet", "refs/heads/%s" % branch) if branch else ""
    return {"command": command, "debt": debt_at(home, start or definition.get("integration_ref"))}


def final_commit(fact):
    """The last commit of the package, from the cached fact: the merged head, else the local tip."""
    fact = fact or {}
    if fact.get("ci") == "merged":
        return fact.get("head") or fact.get("tip")
    return fact.get("tip") or fact.get("head")


def add_package_facts(fact, home, branch):
    """Add the local tip of the package branch and the debt of its final commit to the fact."""
    fact["tip"] = git(str(home), "rev-parse", "--verify", "--quiet", "refs/heads/%s" % branch) or None
    fact["debt"] = debt_at(home, final_commit(fact))
    return fact


def _gate_reason(gates, branch, fact):
    final, head, tip = final_commit(fact), fact.get("head"), fact.get("tip")
    if not final:
        return "the final commit of %s is not known" % branch
    if fact.get("ci") != "merged" and head and tip and head != tip:
        return "%s is at %s and the pull request at %s: push or fetch it" % (branch, tip[:10], head[:10])
    ran = [gate for gate in gates if gate.get("head") == final]
    if (ran and ran[-1].get("exit") == 0) or (head == final and fact.get("checks") == "ci_green"):
        return None
    return "no green `full` gate on %s, the final commit of %s: run `workstream batch gate`" % (
        final[:10], branch)


def _debt_reason(before, after):
    if before is None:
        return None
    if after is None:
        return "the debt of the final commit cannot be read here: fetch it"
    risen = debt_rise(before, after)
    return "debt rose: " + "; ".join(risen) if risen else None


def package_reasons(batch, fact):
    """Why the project's quality gate keeps this leva open; empty without an enforced regime."""
    regime, branch = batch.get("quality"), batch.get("package_branch")
    if not regime or not branch:
        return []
    fact = fact or {}
    found = (_gate_reason(batch["gates"], branch, fact), _debt_reason(regime.get("debt"), fact.get("debt")))
    return [reason for reason in found if reason]


def leva_summary(batch, fact):
    """The `quality` value of the leva in `status`."""
    gates = batch["gates"]
    return {"command": batch["quality"]["command"], "debt_open": batch["quality"].get("debt"),
            "debt_now": (fact or {}).get("debt"), "gate": gates[-1] if gates else None}


def debt_line(quality):
    before, after = quality.get("debt_open"), quality.get("debt_now")
    return "debt: %s item(s) at the open, %s now" % (
        before["items"] if before else "?", after["items"] if after else "?")

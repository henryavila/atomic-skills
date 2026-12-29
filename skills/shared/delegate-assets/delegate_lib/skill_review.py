"""`review`: the review of a code diff or a plan for the review-code and
review-plan skills, through the review route of the delegate.

The skills decide what to review and triage the findings; this command decides
who reviews. It walks the review route with the shared walker (review_walk.py),
so the family rule, cooling, quota and the severity rubric are the same as in a
pipeline review.
"""
from pathlib import Path
import dataclasses
import json
import subprocess
import sys
import tempfile

from delegate_lib.availability import availability, no_sandbox, order_route, usable
from delegate_lib.config import CLAUDE_REVIEWS, FAMILIES, HOME, MODELS
from delegate_lib.core import (
    ATTRIBUTION, append, git, now, set_attribution, tree_snapshot, usage_error,
)
from delegate_lib.failures import attempt_failure, check_claude_login
from delegate_lib.local_run import execute_run
from delegate_lib.model_policy import check_claude_review, check_one_cheap_reviewer, claude_last
from delegate_lib.pipeline import cooling_until, not_offered_entries
from delegate_lib.prompts import diff_exclude_arg, read_attachment, read_severity_rubric
from delegate_lib.review_checkout import ISOLATED_NOTE, ReviewCheckout, checkout_at, resolve_range
from delegate_lib.review_consent import Consent, workstream_consent
from delegate_lib.review_routes import canonical_review_route
from delegate_lib.review_summary import merge_reviews, review_findings, review_left
from delegate_lib.review_walk import exhausted_outcome, walk_review_route
from delegate_lib.slots import SlotTimeoutError
from delegate_lib import route_config

REVIEW_KINDS = ("code", "plan")
# The review cards live beside delegate.py, with the other card templates.
ASSETS_DIR = Path(__file__).resolve().parent.parent
CARDS = {"code": "review-code-card.md", "plan": "review-plan-card.md"}
# A plan this short is a stub or a wrong path, not something to review.
MIN_PLAN_LINES = 10
SOURCES_NOTE = """

## Source documents attached after the plan

{listed}

The first attached file is the plan; the ones above follow it in this order. Apply the section "When source documents are attached".
"""


@dataclasses.dataclass
class SkillReview:
    """The state of one `review` invocation, as it goes."""
    a: object
    cwd: str
    project: str
    route: list
    consent: Consent = dataclasses.field(default_factory=Consent)
    attempt_root: object = None
    card: object = None
    diff_range: object = None
    tip: object = None
    # Where the reviewers read: `cwd`, or a temporary copy at the tip.
    checkout: object = None
    snapshot: object = None
    attempts: list = dataclasses.field(default_factory=list)
    reviews: list = dataclasses.field(default_factory=list)
    skipped_family: list = dataclasses.field(default_factory=list)
    skipped_cooling: list = dataclasses.field(default_factory=list)
    skipped_not_offered: list = dataclasses.field(default_factory=list)
    skipped_no_sandbox: list = dataclasses.field(default_factory=list)
    outcome: object = None
    error: str = ""
    review_file: object = None


def check_sources(a):
    """Every source must be readable now, not after a reviewer was picked."""
    if a.source and a.kind != "plan":
        usage_error("--source needs --kind plan: it is a document the plan is checked against")
    for source in a.source:
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in source):
            usage_error(f"source path contains control characters: {source!r}")
        read_attachment(source)


def check_input(a):
    """Refuse a review whose material is missing before anything runs."""
    if not (a.confirmed or a.show_route or a.workstream):
        usage_error("--confirmed required: show the reviewer table and get the operator's yes first")
    if a.reviewers < 1:
        usage_error("--reviewers must be 1 or more")
    check_sources(a)
    if a.kind == "code":
        # Committed work goes by its range; uncommitted work (the wip and all
        # scopes of review-code) by the diff the skill captured, as a file.
        if bool(a.diff_range) == bool(a.artifact):
            usage_error("a code review needs --diff-range <base>...<head>, "
                        "or --artifact <captured diff file> for uncommitted work (not both)")
        if a.artifact and not Path(a.artifact).is_file():
            usage_error(f"cannot read the diff {a.artifact}: no such file")
        return
    if a.diff_range:
        usage_error("a plan review reads --artifact, not --diff-range")
    if not a.artifact:
        usage_error("a plan review needs --artifact <plan file>")
    plan = Path(a.artifact)
    if not plan.is_file():
        usage_error(f"cannot read the plan {a.artifact}: no such file")
    if len(plan.read_text(encoding="utf-8", errors="replace").splitlines()) < MIN_PLAN_LINES:
        usage_error(f"the plan {a.artifact} has fewer than {MIN_PLAN_LINES} lines")


def review_route(a, cwd, consent):
    """The review route: --review-route, else the one the workstream approved,
    else the layered config for the author family."""
    raw = a.review_route or list(consent.review_route) or None
    if raw is None:
        try:
            raw = route_config.load(cwd).review_route(a.author_family)
        except route_config.ConfigError as exc:
            usage_error(str(exc))
    try:
        route = canonical_review_route(raw)
    except ValueError as exc:
        usage_error(str(exc))
    check_one_cheap_reviewer(route)
    refusal = consent.refusal(route, a.author_family) if consent.workstream else ""
    if refusal and not a.show_route:
        usage_error(refusal)
    if refusal:  # shown, not run: the login and the yes of a reviewer do not matter
        return route
    # Only a reviewer that may run is checked: one of the author family is
    # skipped anyway, and its own refusal would stop the whole route.
    others = [p for p in route if MODELS[p][2] != a.author_family]
    for profile in others:
        check_claude_review(MODELS[profile][0], "review", a.allow_claude_review, a.author_family)
    avail = availability()
    claude = [p for p in others if p in CLAUDE_REVIEWS]
    # One without its sandbox is skipped, so its login must not stop the route.
    if claude and not no_sandbox(claude, avail):
        check_claude_login()
    return claude_last(order_route(route, avail))


def build_state(a):
    check_input(a)
    cwd = str(Path(a.cwd).resolve())
    top = git(cwd, "rev-parse", "--show-toplevel") or cwd
    consent = workstream_consent(a, cwd) if a.workstream else Consent()
    a.allow_claude_review = a.allow_claude_review or consent.allow_claude_review
    route = review_route(a, cwd, consent)
    read_severity_rubric()
    diff_range, tip = resolve_range(cwd, a.diff_range) if a.diff_range else (None, None)
    return SkillReview(a=a, cwd=cwd, project=Path(top).name, route=route, consent=consent,
                       diff_range=diff_range, tip=tip, checkout=ReviewCheckout(cwd, tip))


def prepare_outputs(st):
    """The run's own folder, and the review card with what it reviews named."""
    out = Path(st.a.out or HOME / "delegate" / "out" / st.project).resolve()
    out.mkdir(parents=True, exist_ok=True)
    st.attempt_root = Path(tempfile.mkdtemp(prefix=f"{st.a.id}-review-", dir=out))
    # The card names what is reviewed; a captured diff has no range to name.
    st.card = st.attempt_root / "review-card.md"
    text = (ASSETS_DIR / CARDS[st.a.kind]).read_text(encoding="utf-8").replace(
        "{{DIFF_RANGE}}", st.diff_range or "the attached diff")
    if st.a.source:
        text += SOURCES_NOTE.format(listed="\n".join(
            f"{number}. {source}" for number, source in enumerate(st.a.source, 1)))
    st.card.write_text(text, encoding="utf-8")


def empty_diff(st):
    """True when the code to review has no change: nothing is sent to a reviewer."""
    if st.a.artifact:
        return not Path(st.a.artifact).read_text(encoding="utf-8", errors="replace").strip()
    result = subprocess.run(
        ["git", "-C", st.cwd, "diff", "--no-ext-diff", st.diff_range, "--", ":/",
         *(f":(exclude){p}" for p in st.a.diff_exclude)], capture_output=True)
    if result.returncode:
        usage_error("cannot read --diff-range: " + result.stderr.decode("utf-8", errors="replace").strip())
    return not result.stdout.strip()


def run_step(st, profile):
    """Run one reviewer of the route and return its record."""
    step = len(st.attempts) + 1
    rec = {"profile": profile, "role": "review", "failure": "interrupted", "duration_s": 0}
    st.attempts.append(rec)
    a = st.a
    try:
        rec.update(execute_run(
            task_id=a.id, task=f"{a.kind} review", role="review", profile=profile, cwd=st.checkout.cwd,
            card=str(st.card), out=str(st.attempt_root / f"{step}-review-{profile}"),
            project=st.project, timeout=a.timeout, wait_s=a.wait, confirmed=True, attempt=1,
            diff_range=st.diff_range, attachments=[*([a.artifact] if a.artifact else []), *a.source],
            allow_claude_review=a.allow_claude_review,
            allow_muse=st.consent.allow_muse, author_family=a.author_family,
            diff_exclude=a.diff_exclude or None))
    except SlotTimeoutError as exc:
        rec.update(exc.record)
    rec["profile"] = profile
    return rec


def sort_out_route(st):
    """Set aside, before the walk, the reviewers that may not or cannot run now.

    They are listed whether or not the walk would have reached them, so the
    operator sees every reviewer of the route that was left out and why."""
    st.skipped_family = [p for p in st.route if MODELS[p][2] == st.a.author_family]
    candidates = [p for p in st.route if p not in st.skipped_family]
    st.skipped_not_offered = not_offered_entries(candidates)
    gone = {entry["profile"] for entry in st.skipped_not_offered}
    # Claude Code would refuse to start: such a reviewer is treated as a missing CLI.
    avail = availability()
    st.skipped_no_sandbox = [
        {"profile": p, "sandbox": avail[p]["sandbox"]["state"], "fix": avail[p]["sandbox"]["fix"]}
        for p in no_sandbox(candidates, avail) if p not in gone]
    gone |= {entry["profile"] for entry in st.skipped_no_sandbox}
    for profile in candidates:
        until = None if profile in gone else cooling_until(profile)
        if until:
            st.skipped_cooling.append({"profile": profile, "until": until})
    cooling = {entry["profile"] for entry in st.skipped_cooling}
    return [p for p in candidates if p not in gone and p not in cooling]


def run_reviews(st):
    """Walk the route until --reviewers reviewers of different families read the work."""
    st.snapshot = tree_snapshot(st.checkout.cwd)
    remaining, families_done = sort_out_route(st), set()
    while len(st.reviews) < st.a.reviewers:
        walk = walk_review_route(remaining, lambda p: run_step(st, p), st.checkout.cwd, st.snapshot,
                                 lambda p: MODELS[p][2] in families_done)
        if walk.outcome != "reviewed":
            if walk.outcome is not None:
                st.outcome, st.error = walk.outcome, walk.error
            break
        st.reviews.append(walk.rec)
        families_done.add(MODELS[walk.profile][2])
        remaining = remaining[remaining.index(walk.profile) + 1:]
    if st.outcome is not None:
        return
    if st.reviews:
        st.outcome = "reviewed"
        if len(st.reviews) < st.a.reviewers:
            st.error = (f"{len(st.reviews)} of {st.a.reviewers} reviewers read the work; "
                        "the route had no other family that could run")
        return
    tried = list(st.attempts)
    waiting = bool(st.skipped_cooling or st.skipped_not_offered)
    st.outcome = exhausted_outcome(tried, waiting_elsewhere=waiting)
    st.error = exhausted_error(st, tried)


def exhausted_error(st, tried):
    if tried:
        return "reviewer route exhausted: " + ", ".join(
            f"{rec['profile']} ({attempt_failure(rec)})" for rec in tried)
    parts = []
    if st.skipped_family:
        parts.append(f"of the author family {st.a.author_family}: {', '.join(st.skipped_family)}")
    if st.skipped_cooling:
        parts.append("cooling: " + ", ".join(
            f"{entry['profile']} until {entry['until']}" for entry in st.skipped_cooling))
    if st.skipped_not_offered:
        parts.append("not offered: " + ", ".join(entry["profile"] for entry in st.skipped_not_offered))
    if st.skipped_no_sandbox:
        parts.append("without sandbox: " + ", ".join(
            f"{entry['profile']} ({entry['sandbox']}"
            + (f"; fix: {entry['fix']}" if entry["fix"] else "") + ")"
            for entry in st.skipped_no_sandbox))
    return "no reviewer could run (" + "; ".join(parts or ["empty route"]) + ")"


def answer_file(rec):
    return rec.get("last_message") or rec.get("stdout")


def write_review_file(st):
    """The findings of every reviewer as one file, a repeated `file:line` once."""
    merged = st.attempt_root / "review.md"
    first = answer_file(st.reviews[0])
    merged.write_text(Path(first).read_text(errors="replace"), encoding="utf-8")
    for rec in st.reviews[1:]:
        merge_reviews(merged, answer_file(rec), merged)
    st.review_file = merged


def result(st):
    review = review_findings(st.review_file) if st.review_file else None
    return {
        **({"workstream": st.consent.workstream} if st.consent.workstream else {}),
        "kind": "review", "id": st.a.id, "review_kind": st.a.kind, "outcome": st.outcome,
        "completed": now().isoformat(timespec="seconds"), "project": st.project,
        "repo": ATTRIBUTION.get("repo"), "author_family": st.a.author_family, "route": st.route,
        "reviewed_commit": st.tip, "isolated": st.checkout.isolated,
        "sources": list(st.a.source),
        "reviewers": [rec["profile"] for rec in st.reviews],
        "attempts": [{"profile": rec["profile"], "failure": rec["failure"]} for rec in st.attempts],
        "skipped_family": st.skipped_family, "skipped_cooling": st.skipped_cooling,
        "skipped_not_offered": [entry["profile"] for entry in st.skipped_not_offered],
        "skipped_no_sandbox": st.skipped_no_sandbox,
        "review_file": str(st.review_file) if st.review_file else None,
        "counts": review["counts"] if review else None,
        "findings_left": review_left(review) if review else [], "error": st.error,
    }


def show_route(st):
    """The reviewers the operator approves: who would run, in order, and who is left out."""
    runnable = sort_out_route(st)
    avail = availability()
    refusal = st.consent.refusal(st.route, st.a.author_family)
    print(json.dumps({
        **({"approval": {"workstream": st.consent.workstream, "covered": not refusal, "reason": refusal}}
           if st.consent.workstream else {}),
        "review_kind": st.a.kind, "author_family": st.a.author_family, "reviewers": st.a.reviewers,
        "route": [{"profile": p, "family": MODELS[p][2], "model": MODELS[p][1],
                   "usable": usable(p, avail)} for p in runnable],
        "skipped_family": st.skipped_family, "skipped_cooling": st.skipped_cooling,
        "skipped_not_offered": [entry["profile"] for entry in st.skipped_not_offered],
        "skipped_no_sandbox": st.skipped_no_sandbox,
    }, ensure_ascii=False, indent=1))


def cmd_review(a):
    st = build_state(a)
    if a.show_route:
        show_route(st)
        return
    set_attribution(st.cwd, None)
    prepare_outputs(st)
    if a.kind == "code" and empty_diff(st):
        st.outcome, st.error = "empty_diff", f"{a.diff_range} has no change to review"
    else:
        with checkout_at(st.cwd, st.tip) as st.checkout:
            if st.checkout.isolated:
                with st.card.open("a", encoding="utf-8") as card:
                    card.write(ISOLATED_NOTE)
            run_reviews(st)
        if st.outcome == "reviewed":
            write_review_file(st)
    rec = result(st)
    append(rec)
    print(json.dumps(rec, ensure_ascii=False, indent=1))
    sys.exit(0 if st.outcome == "reviewed" else 1)


def add_review_parser(sub, duration_arg, default_timeout_s):
    r = sub.add_parser("review", help="review a code diff or a plan for review-code and review-plan")
    r.add_argument("--kind", required=True, choices=REVIEW_KINDS)
    r.add_argument("--id", required=True)
    r.add_argument("--cwd", required=True)
    r.add_argument("--diff-range", help="the code to review, <base>...<head> (--kind code)")
    r.add_argument("--diff-exclude", action="append", default=[], type=diff_exclude_arg, metavar="PATHSPEC",
                   help="leave this git pathspec out of the review diff (repeatable)")
    r.add_argument("--artifact", help="the plan file to review (--kind plan)")
    r.add_argument("--source", action="append", default=[], metavar="FILE",
                   help="a document the plan is checked against, such as a PRD or a spec "
                        "(--kind plan, repeatable)")
    r.add_argument("--author-family", required=True, choices=FAMILIES,
                   help="family of the model that wrote the code or the plan; its reviewers are skipped")
    r.add_argument("--review-route",
                   help="review route; default: the layered route config for the author family")
    r.add_argument("--reviewers", type=int, default=1,
                   help="how many reviewers of different families read the work, default 1")
    r.add_argument("--out")
    r.add_argument("--timeout", type=duration_arg, default=default_timeout_s)
    r.add_argument("--wait", type=duration_arg, default=3600)
    r.add_argument("--allow-short-timeout", action="store_true",
                   help="accept a --timeout below 60 seconds")
    r.add_argument("--show-route", action="store_true",
                   help="print the reviewers that would run and the ones left out, launch nothing")
    r.add_argument("--confirmed", action="store_true",
                   help="the operator approved the reviewers shown in the table")
    r.add_argument("--workstream", metavar="ID",
                   help="take the operator's yes from the route this workstream approved, instead of --confirmed")
    r.add_argument("--allow-claude-review", action="store_true",
                   help="the operator said yes to the cheap reviewer for this review")
    r.add_argument("--cheap-review-grant", metavar="SCOPE",
                   help="the operator's yes to the cheap reviewer for this session or batch")
    r.set_defaults(f=cmd_review)

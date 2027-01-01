from pathlib import Path
import contextlib
import dataclasses
import json
import sys
import tempfile
import time

from delegate_lib.availability import (
    availability, no_reviewer_reason, no_sandbox, order_route,
)
from delegate_lib.config import (
    CLAUDE_REVIEWS, DEFAULT_GATE_TIMEOUT_S, DEFAULT_TIMEOUT_S, MODELS, NO_CAPACITY, OVER_MODEL_CAP,
    ORCHESTRATOR, REVIEW_RETRY, FIDELITY_REVIEWERS,
)
from delegate_lib.core import (
    append, git, now, set_attribution, tree_snapshot, usage_error,
)
from delegate_lib.failures import (
    attempt_failure, check_claude_login,
)
from delegate_lib.fix_round import (
    FixRoundRequest, StepRequest, fix_round, observed_gate,
)
from delegate_lib.fix_state import open_fix
from delegate_lib.local_run import (
    execute_run,
)
from delegate_lib.model_policy import (
    check_claude_review, check_one_cheap_reviewer, claude_last,
)
from delegate_lib.pipeline import (
    VerdictInput, claude_sandbox_ready, not_offered_entries, pipeline_verdict,
)
from delegate_lib.orchestrator import review_folder
from delegate_lib.pipeline_review import (
    _end_run, _start_run, _write_outcome, fidelity_no_reviewer_error,
)
from delegate_lib.prompts import (
    read_severity_rubric,
)
from delegate_lib.review_routes import (
    first_reviewer_back, pending_files,
)
from delegate_lib.review_summary import (
    UNFINISHED, conclude, final_lines, fix_needed_line, fix_record, fix_step_lines, out_of_scope,
    review_findings, review_pipeline_fields, reviewer_ran_line, reviews_summary, with_scope,
)
from delegate_lib.review_walk import (
    exhausted_outcome, walk_review_route,
)
from delegate_lib.scope import (
    scope_violations,
)
from delegate_lib.severity_data import (
    COUNTED,
)
from delegate_lib.slots import (
    PausedError, SlotTimeoutError, exception_reason,
)


@dataclasses.dataclass
class PendingReview:
    """The state of one `review-pending --id` run, as it goes."""
    a: object
    pending_file: Path
    p: dict
    task_id: str
    task: str
    project: str
    cwd: str
    out: Path
    attempt_root: Path
    snapshot: object
    base: str
    head: str
    executor_family: str
    executor_timeout: int
    t0: float
    route: list = dataclasses.field(default_factory=list)
    # The route as given, including an explicit --reviewer outside the stored one.
    wanted: list = dataclasses.field(default_factory=list)
    attempts: list = dataclasses.field(default_factory=list)
    skipped_not_offered: list = dataclasses.field(default_factory=list)
    # Claude reviewers skipped because Claude Code's sandbox cannot start here.
    skipped_no_sandbox: list = dataclasses.field(default_factory=list)
    reviewer_profile: object = None
    review_rec: object = None
    outcome: object = None
    error: str = ""
    review: object = None
    review_file: object = None
    fix: object = None
    # The folder the reviewers read, set while a review of the orchestrator's
    # own work runs in a copy of its commit.
    review_cwd: object = None
    fix_file: object = None
    # What the card's file rules saw, when it names files.
    scope: object = None
    # The workstream card and run the review belongs to, when a card started it.
    ws: object = None
    run_token: object = None
    # Which unfinished run this command finishes.
    resumed_from: str = "review_pending"

    @property
    def by_orchestrator(self):
        return self.p["executor_profile"] == ORCHESTRATOR


def pending_review_folder(ctx):
    """The folder of this review; the orchestrator's own work is read in a copy."""
    return _set_review_cwd(ctx, ctx.by_orchestrator and not ctx.p["host"])


@contextlib.contextmanager
def _set_review_cwd(ctx, copied):
    with review_folder(ctx.cwd, ctx.head, copied) as folder:
        ctx.review_cwd = folder
        try:
            yield folder
        finally:
            ctx.review_cwd = None


def list_pending_reviews(a):
    """The `review-pending` listing, one line per pending review."""
    files = pending_files(project=a.project)
    if not files:
        print("no pending reviews")
        return
    avail = availability()
    for path in files:
        try:
            p = json.loads(path.read_text())
            back = first_reviewer_back(p["executor_family"], p["review_route"], avail)
            print(f"{p['id']} | {p['project']} | written by {p['executor_profile']} | "
                  f"since {p['created']} | {back}")
        except (ValueError, KeyError, OSError):
            print(f"{path.stem} | {path.parent.name} | unreadable pending file: {path}")


def load_pending_review(a):
    """Read and validate the pending file `--id` names; exit on a usage error."""
    if not a.confirmed:
        usage_error("--confirmed required")
    read_severity_rubric()
    files = pending_files(a.id, a.project)
    if not files:
        usage_error(f"no pending review for {a.id}")
    if len(files) > 1:
        usage_error(f"{a.id} is pending in several projects; add --project "
                    + " or ".join(path.parent.name for path in files))
    pending_file = files[0]
    return pending_file, json.loads(pending_file.read_text())


def pending_context(a, pending_file, p):
    """The review state, after refusing a worktree that moved since the gate."""
    task_id, task, project, cwd = p["id"], p["task"], p["project"], p["cwd"]
    base, head, executor_family = p["base"], p["head"], p["executor_family"]
    # The review belongs to the milestone the pipeline was started for.
    set_attribution(cwd, p.get("milestone"))
    snapshot = tree_snapshot(cwd)
    if snapshot[0] != head or snapshot[1]:
        usage_error(f"the worktree changed since the gate of {task_id} ({cwd}: HEAD "
                    f"{snapshot[0][:10] or 'unknown'}, gated {head[:10]}, dirty: {bool(snapshot[1])}). "
                    "Run the gate again and review with `run --role review --diff-range`, "
                    f"then delete {pending_file}")
    t0 = time.monotonic()
    out = Path(p["out"])
    out.mkdir(parents=True, exist_ok=True)
    attempt_root = Path(tempfile.mkdtemp(prefix=f"{task_id}-review-", dir=out))
    return PendingReview(a=a, pending_file=pending_file, p=p, task_id=task_id, task=task,
                         project=project, cwd=cwd, out=out, attempt_root=attempt_root,
                         snapshot=snapshot, base=base, head=head, executor_family=executor_family,
                         executor_timeout=p.get("executor_timeout", DEFAULT_TIMEOUT_S), t0=t0,
                         ws=p.get("ws"))


def pending_route(a, ctx):
    """The reviewers of this pending review, checked and ordered by availability."""
    wanted = [*ctx.p["review_route"], *([a.reviewer] if a.reviewer else [])]
    ctx.wanted = wanted
    for profile in wanted:
        check_claude_review(MODELS[profile][0], "review", a.allow_claude_review,
                            ctx.executor_family, ctx.p["host"])
    check_one_cheap_reviewer(wanted)
    # A Claude reviewer whose sandbox cannot start is skipped; with no other
    # reviewer left the command stops here and the review stays pending.
    if (any(p in CLAUDE_REVIEWS for p in wanted)
            and claude_sandbox_ready({ctx.executor_family}, wanted)):
        check_claude_login()
    avail = availability()
    candidates = list(dict.fromkeys(r for r in wanted if MODELS[r][2] != ctx.executor_family))
    if ctx.p.get("review_class", "logic") == "fidelity":
        candidates = [r for r in candidates if r in FIDELITY_REVIEWERS]
    ctx.skipped_not_offered = not_offered_entries(candidates, avail)
    ctx.skipped_no_sandbox = [{"profile": r, "sandbox": avail[r]["sandbox"]["state"],
                               "fix": avail[r]["sandbox"]["fix"]}
                              for r in no_sandbox(candidates, avail)]
    gone = ({entry["profile"] for entry in ctx.skipped_not_offered}
            | {entry["profile"] for entry in ctx.skipped_no_sandbox})
    reviewers = [r for r in candidates if r not in gone]
    return claude_last(order_route(reviewers, avail))


def pending_run_step(ctx, request):
    """Run one step of a pending review and return its record."""
    profile, role, card = request.profile, request.role, request.card
    # The steps continue the numbering of the pipeline that left the review
    # pending; the run itself starts at attempt 1, as every pipeline step does.
    step_number = ctx.p["attempts"] + len(ctx.attempts) + 1
    rec = {"profile": profile, "role": role, "pipeline_step": step_number,
           "failure": "interrupted", "duration_s": 0}
    ctx.attempts.append(rec)
    try:
        rec.update(execute_run(
            task_id=ctx.task_id, task=ctx.task, role=role, profile=profile,
            cwd=(ctx.review_cwd or ctx.cwd) if role == "review" else ctx.cwd,
            card=card, out=str(ctx.attempt_root / f"{step_number}-{role}-{profile}"),
            project=ctx.project,
            timeout=(ctx.a.review_timeout or ctx.p["timeout"]) if role == "review" else ctx.executor_timeout,
            wait_s=ctx.a.wait, confirmed=True, attempt=1, pipeline_step=step_number,
            diff_range=request.diff_range,
            attachments=request.attachments, access_mode=ctx.p["access"], host=ctx.p["host"],
            idle_timeout=ctx.p["idle_timeout"], allow_claude_review=ctx.a.allow_claude_review,
            allow_muse=getattr(ctx.a, "allow_muse", False),
            author_family=request.author_family or ctx.executor_family,
            diff_exclude=ctx.p.get("diff_exclude") if role == "review" else None))
    except SlotTimeoutError as exc:
        rec.update(exc.record)
    return rec


def run_pending_route(ctx):
    """Try the ordered reviewers until one reads the work or the route ends."""
    def run_step(profile):
        return pending_run_step(ctx, StepRequest(profile, "review", ctx.p["review_card"],
                                                 f"{ctx.base}...{ctx.head}", ctx.p["attachments"]))

    try:
        with pending_review_folder(ctx) as folder:
            snapshot = ctx.snapshot if folder == ctx.cwd else tree_snapshot(folder)
            walk = walk_review_route(ctx.route, run_step, folder, snapshot)
    except PausedError:
        ctx.error, ctx.outcome = "paused", "paused"
        return
    if walk.outcome == "reviewed":
        ctx.reviewer_profile, ctx.review_rec, ctx.outcome = walk.profile, walk.rec, "reviewed"
        return
    if walk.outcome is not None:
        ctx.error, ctx.outcome = walk.error, walk.outcome
        return
    # A skipped not-offered reviewer leaves the review pending, as a cooling
    # one does: the catalogue may offer the model again later.
    ctx.outcome = exhausted_outcome(ctx.attempts, waiting_elsewhere=bool(ctx.skipped_not_offered))
    gone = [entry["profile"] for entry in ctx.skipped_not_offered]
    if ctx.attempts:
        ctx.error = "reviewer routes exhausted: " + ", ".join(
            f"{rec['profile']} ({attempt_failure(rec)})" for rec in ctx.attempts)
        if gone:
            ctx.error += "; not offered: " + ", ".join(gone)
        if ctx.skipped_no_sandbox:
            ctx.error += "; skipped without sandbox: " + ", ".join(
                entry["profile"] for entry in ctx.skipped_no_sandbox)
    else:
        _, ctx.error = no_reviewer_reason(
            ctx.executor_family, ctx.wanted, availability())


def pending_fix(ctx):
    """Read the finished review, then run the one fix round if it has a major."""
    if ctx.outcome != "reviewed":
        return
    # The review is done: the file goes before a fix round starts.
    ctx.pending_file.unlink()
    ctx.review_file = ctx.review_rec.get("last_message") or ctx.review_rec["stdout"]
    ctx.review = review_findings(ctx.review_file)
    if not ctx.review["counts"]["major"] or out_of_scope(ctx.scope):
        return
    if ctx.by_orchestrator:
        ctx.fix_file = open_fix({**ctx.p, "attempts": ctx.p["attempts"] + len(ctx.attempts)}, {
            "review": ctx.review, "review_file": str(ctx.review_file),
            "reviewer_profile": ctx.reviewer_profile})
        ctx.outcome = "fix_needed"
        return
    ctx.fix = {}
    try:
        fix_round(ctx.fix, lambda request: pending_run_step(ctx, request), pending_fix_request(ctx))
    except (Exception, SystemExit, KeyboardInterrupt) as exc:
        ctx.fix.update(state="paused" if isinstance(exc, PausedError) else "stopped",
                       error=exception_reason(exc))


def pending_fix_request(ctx):
    """The fix round of a review whose pipeline already ended."""
    return FixRoundRequest(
        task_id=ctx.task_id, task=ctx.task, cwd=ctx.cwd, out=ctx.out,
        attempt_root=ctx.attempt_root,
        card=ctx.p.get("card") or next(iter(ctx.p["attachments"]), None),
        route=ctx.p.get("route") or [ctx.p["executor_profile"]],
        executor_profile=ctx.p["executor_profile"], gate=ctx.p["gate"],
        gate_timeout=ctx.p.get("gate_timeout", DEFAULT_GATE_TIMEOUT_S),
        gate_retries=ctx.p.get("gate_retries", 1), review_route=ctx.route,
        first=ctx.review, first_reviewer=ctx.reviewer_profile,
        project=ctx.project, base=ctx.base, files=ctx.p.get("files") or [],
        forbidden_path=ctx.p.get("forbidden_path") or [],
        orchestrator_family=ctx.executor_family)


def pending_summary(ctx, c):
    """Print and write the summary of a finished pending review; return its path."""
    outcome = c["outcome"]
    lines = [f"# Pipeline {ctx.task_id}: {ctx.task} — {outcome}", *final_lines(c, ctx.fix, ctx.error),
             f"- committed: {ctx.base}..{ctx.head}; "
             + ("the fix of the orchestrator" if ctx.resumed_from == "fix_needed"
                else "review finished after a pending review")]
    if outcome == "fix_needed":
        lines.append(fix_needed_line(ctx.task_id, ctx.project))
    if outcome == "review_pending":
        lines.append(f"- still pending: {first_reviewer_back(ctx.executor_family, ctx.p['review_route'], availability())}")
    if ctx.skipped_not_offered:
        lines.append("- skipped not offered: " + ", ".join(
            f"{entry['profile']} ({entry['pattern']} not in agy models)"
            for entry in ctx.skipped_not_offered))
    if ctx.skipped_no_sandbox:
        lines.append("- skipped without sandbox: " + ", ".join(
            f"{entry['profile']} ({entry['sandbox']}"
            + (f"; install: {entry['fix']})" if entry.get("fix") else ")")
            for entry in ctx.skipped_no_sandbox))
    if ctx.error:
        lines.append(f"- stopped at review: {ctx.error}")
    if ctx.reviewer_profile in CLAUDE_REVIEWS:
        lines.append(f"- reviewed by the fallback reviewer {ctx.reviewer_profile} "
                     f"({MODELS[ctx.reviewer_profile][1]}), allowed by the operator")
    for rec in ctx.attempts:
        paths = " | ".join(f"{key}: {rec[key]}" for key in ("stdout", "stderr", "last_message")
                           if rec.get(key) and Path(rec[key]).is_file())
        lines.append(f"- {rec['role']}: {rec['profile']} | {rec['duration_s']}s | "
                     f"{attempt_failure(rec)} | {paths}")
        if rec is ctx.review_rec:
            ran = reviewer_ran_line(rec)
            if ran:
                lines.append(ran)
    lines.append(f"- gate (before the {'fix' if ctx.resumed_from == 'fix_needed' else 'wait'}): `{ctx.p['gate']}` | exit {ctx.p['gate_exit']}")
    lines += pending_gate_lines(ctx.p.get("gate_fields") or {})
    lines += fix_step_lines(ctx.fix, ctx.p["gate"])
    lines = [" ".join(str(line).splitlines()) for line in lines]
    fix_gate = (ctx.fix or {}).get("gate") or {}
    if observed_gate(fix_gate) == "fail" and Path(fix_gate["log"]).is_file():
        lines += ["Gate log tail (after the fix):"] + Path(fix_gate["log"]).read_text(
            errors="replace").splitlines()[-15:]
    reviews_summary(ctx.review, ctx.review_file, ctx.fix, c, lines)
    summary_text = "\n".join(lines) + "\n"
    summary_file = ctx.out / f"{ctx.task_id}.summary.md"
    summary_file.write_text(summary_text)
    print(summary_text, end="")
    return summary_file


def pending_gate_lines(fields):
    """The summary lines of how the pipeline's gate ran, from its saved fields."""
    lines = []
    first = fields.get("gate_first_run") or {}
    if fields.get("gate_flaky"):
        lines.append(f"- gate flaky: failed with exit {first.get('exit')} (log: {first.get('log')}) and passed "
                     f"on run {fields.get('gate_runs', 2)} on the same HEAD")
    if fields.get("gate_script_changed"):
        lines.append("- warning: a file the gate command names changed while it ran: "
                     + ", ".join(fields["gate_script_changed"]))
    return lines


def pending_record(ctx, c, summary_file):
    """The pipeline record of a finished pending review."""
    outcome, findings = c["outcome"], c["counts"]
    if ctx.fix:
        failed_step = None if ctx.fix.get("state") == "reviewed" else "fix_" + ctx.fix.get("stage", "executor")
    else:
        failed_step = {"reviewed": None, "scope_violation": "scope"}.get(outcome, "review")
    rec = {
        "kind": "pipeline", "id": ctx.task_id, "project": ctx.project, "cwd": ctx.cwd,
        "outcome": outcome, "at": now().isoformat(timespec="seconds"),
        "final": c["final"], "resumed_from": ctx.resumed_from,
        "executor_profile": ctx.p["executor_profile"], "reviewer_profile": ctx.reviewer_profile,
        "gate_exit": ctx.p["gate_exit"], **(ctx.p.get("gate_fields") or {}),
        "auto_committed": ctx.p["auto_committed"], "findings": findings, "findings_left": c["findings_left"],
        "review_rounds": c["rounds"],
        "duration_s": round(time.monotonic() - ctx.t0), "base": ctx.base,
        # An executor's fix moved HEAD; the orchestrator may be on its next work.
        "head": (None if ctx.by_orchestrator else git(ctx.cwd, "rev-parse", "HEAD")) or ctx.head,
        "failed_step": failed_step,
        "error": ctx.error, "attempts": ctx.attempts, "summary": str(summary_file),
        "review_class": ctx.p.get("review_class", "logic"),
        "risk": ctx.p.get("risk"),
    }
    if ctx.review:
        rec.update(review_pipeline_fields(ctx.review))
    if ctx.fix:
        rec.update(first_findings={key: ctx.review["counts"][key] for key in COUNTED},
                   fix_round=fix_record(ctx.fix),
                   open_majors=[{key: m[key] for key in ("id", "location", "status", "said")}
                                for m in c["open_majors"]])
    if c["deviation"]:
        rec["deviation"] = c["deviation"]
    if ctx.p.get("diff_exclude"):
        rec["diff_excluded"] = ctx.p["diff_exclude"]
    if ctx.skipped_not_offered:
        rec["skipped_not_offered"] = ctx.skipped_not_offered
    if ctx.skipped_no_sandbox:
        rec["skipped_no_sandbox"] = ctx.skipped_no_sandbox
    if ctx.p.get("files") or ctx.p.get("forbidden_path"):
        seen = scope_violations(ctx.cwd, ctx.base, ctx.p.get("files") or [],
                                ctx.p.get("forbidden_path") or [])
        rec["scope"] = {"files": list(ctx.p.get("files") or []),
                        "forbidden_paths": list(ctx.p.get("forbidden_path") or []),
                        "outside": seen["outside"], "forbidden": seen["forbidden"]}
    if ctx.fix_file:
        rec["fix_file"] = str(ctx.fix_file)
    if ctx.resumed_from == "review_pending" and ctx.pending_file.exists():
        rec["pending"] = str(ctx.pending_file)
    if ctx.reviewer_profile in CLAUDE_REVIEWS:
        rec["fallback_reviewer"] = True
        if getattr(ctx.a, "cheap_review_grant", None):
            rec["cheap_review_grant"] = ctx.a.cheap_review_grant
    if ctx.p["host"]:
        rec["host"] = ctx.p["host"]
    return rec


def drop_pending_review(a):
    """Remove one pending review and log why, without running anything."""
    if a.id:
        usage_error("--drop and --id do not go together: --id finishes a review, --drop gives it up")
    reason = " ".join((a.reason or "").split())
    if not reason:
        usage_error("--drop needs --reason: the log keeps why the review was given up")
    files = pending_files(a.drop, a.project)
    if not files:
        usage_error(f"no pending review for {a.drop}")
    if len(files) > 1:
        usage_error(f"{a.drop} is pending in several projects; add --project "
                    + " or ".join(path.parent.name for path in files))
    pending_file = files[0]
    try:
        p = json.loads(pending_file.read_text())
    except (ValueError, OSError):
        p = {}
    if not isinstance(p, dict):
        p = {}
    rec = {"kind": "pending_dropped", "id": p.get("id") or a.drop,
           "project": p.get("project") or pending_file.parent.name,
           "at": now().isoformat(timespec="seconds"), "reason": reason,
           "pending_since": p.get("created"), "executor_profile": p.get("executor_profile"),
           "review_route": p.get("review_route"), "base": p.get("base"), "head": p.get("head"),
           "file": str(pending_file)}
    append({key: value for key, value in rec.items() if value is not None})
    pending_file.unlink()
    print(f"dropped the pending review of {rec['id']} ({rec['project']}): {reason}")


def cmd_review_pending(a):
    if getattr(a, "drop", None):
        drop_pending_review(a)
        return
    if a.reason is not None:
        usage_error("--reason goes with --drop")
    if not a.id:
        list_pending_reviews(a)
        return
    pending_file, p = load_pending_review(a)
    ctx = pending_context(a, pending_file, p)
    ctx.route = pending_route(a, ctx)
    c = None
    if ctx.ws:
        _start_run(ctx)
    try:
        c = _finish_pending(ctx, p)
        _write_outcome(ctx, c, ctx.head)
    finally:
        _end_run(ctx, c)
    sys.exit(0 if c["outcome"] in ("reviewed", "fixed") else 3 if c["outcome"] == "paused" else 1)


def _finish_pending(ctx, p):
    """Run the pending review to its end and record it."""
    if p.get("review_class", "logic") == "fidelity" and not ctx.route:
        ctx.outcome, ctx.error = "no_reviewer", fidelity_no_reviewer_error()
    else:
        run_pending_route(ctx)
    if p.get("files"):
        ctx.scope = scope_violations(ctx.cwd, ctx.base, p["files"], p.get("forbidden_path") or [])
    pending_fix(ctx)
    c = with_scope(conclude(ctx.outcome, ctx.review, ctx.fix), ctx.scope, ctx.review)
    # The file stays while the review can still be finished from it.
    if ctx.error.startswith("review_wrote"):
        ctx.pending_file.unlink(missing_ok=True)
    finish_review(ctx, c)
    return c


def finish_review(ctx, c):
    """Write the summary, the verdict of a finished card and the pipeline record."""
    p = ctx.p
    rec = pending_record(ctx, c, pending_summary(ctx, c))
    if c["outcome"] not in UNFINISHED:
        fix_gate = (ctx.fix or {}).get("gate") or {}
        seen = fix_gate or {"ran": True, "exit": p["gate_exit"], "timed_out": False}
        gate_flaky = bool((p.get("gate_fields") or {}).get("gate_flaky") or fix_gate.get("flaky"))
        append(pipeline_verdict(VerdictInput(ctx.task_id, c, observed_gate(seen), ctx.reviewer_profile,
                                             ctx.fix, p["host"], gate_flaky=gate_flaky)))
    append(rec)

from pathlib import Path
import dataclasses
import json
import sys
import tempfile
import time

from delegate_lib.availability import (
    availability, no_reviewer_reason, no_sandbox, offered, order_route, run_output_paths, usable,
)
from delegate_lib.claude_sandbox import claude_sandbox, sandbox_help
from delegate_lib.config import (
    AGY_MODEL_PATTERNS, ATTRIBUTION, CLAUDE_REVIEWS, HOME, MODELS, MUSE_PROFILES, MUSE_WARNING, ORCHESTRATOR, PENDING,
)
from delegate_lib.core import (
    find_optional, git, local_machine, now, set_attribution, tree_snapshot, usage_error,
)
from delegate_lib.failures import (
    attempt_failure, check_claude_login,
)
from delegate_lib.fix_round import (
    StepRequest, runner_commit,
)
from delegate_lib.gate_base import judge_on_base
from delegate_lib.gate_host import (
    DEFAULT_GATE_RETRIES, GateSpec, gate_record_fields, run_host_gate,
)
from delegate_lib.local_run import (
    execute_run,
)
from delegate_lib.model_policy import (
    check_agy_claude, check_claude_review, check_executor_route, check_model_allowed,
    check_one_cheap_reviewer, claude_last,
)
from delegate_lib.fix_cards import refuse_repeated_fix
from delegate_lib.fix_state import refuse_open_fix
from delegate_lib.orchestrator import (
    committed_work, moved_head, profile_family, require_review_route,
)
from delegate_lib.prompts import (
    read_attachment, read_severity_rubric,
)
from delegate_lib.remote_protocol import (
    safe_remote_name,
)
from delegate_lib import route_config
from delegate_lib.review_routes import (
    canonical_review_route, canonical_route, review_profiles,
)
from delegate_lib.slots import (
    SlotTimeoutError, check_paused, exception_reason,
)
from delegate_lib.review_coverage import short_review_routes
from delegate_lib.scope import (
    scope_error, scope_violations,
)


@dataclasses.dataclass
class VerdictInput:
    """The facts a pipeline verdict records, grouped to keep the call short."""
    task_id: str
    c: dict
    gate_host: str
    reviewer: object
    fix: object
    host: object
    gate_flaky: bool = False


def pipeline_verdict(v):
    """The verdict record a pipeline writes when it ends: what `record` writes,
    with the gate as the runner observed it and the counts it computed."""
    task_id, c, gate_host, reviewer, fix, host = v.task_id, v.c, v.gate_host, v.reviewer, v.fix, v.host
    final = c["final"]
    delivered = ("yes" if final == "clean" or (final == "delivered_with_findings" and not c["open_majors"])
                 else "partial" if final in ("delivered_with_findings", "reviewed_without_execution",
                                             "not_reviewed") else "no")
    rec = {"kind": "verdict", "id": task_id, "at": now().isoformat(timespec="seconds"),
           "written_by": "pipeline", "gate_host": gate_host, "delivered": delivered,
           "review_by": reviewer, "review_rounds": c["rounds"],
           "findings_major": c["counts"]["major"], "findings_medium": c["counts"]["medium"],
           "findings_minor": c["counts"]["minor"], "orchestrator_rework": "none",
           "deviation": c["deviation"], "note": f"{final} ({c['outcome']})", "final": final}
    if fix and fix.get("reviewer") and fix["reviewer"] != reviewer:
        rec["followup_review_by"] = fix["reviewer"]
    if v.gate_flaky:
        rec["gate_flaky"] = True
    rec = {key: value for key, value in rec.items() if value is not None}
    rec["machine"] = host or local_machine()
    fixed = {key: "fixed" for key, (word, _) in ((fix or {}).get("verdicts") or {}).items()
             if word == "fixed"}
    if fixed:
        rec["finding_results"] = fixed
    rec.update(ATTRIBUTION)
    return rec


@dataclasses.dataclass
class PipelineState:
    """The state of one `pipeline` invocation, as its steps fill it in."""
    a: object
    task_id: str
    task: str
    role: str
    cwd: str
    project: str
    out: Path
    attempt_root: Path
    base_commit: str
    route: list
    review_route: list
    given: list
    reordered: list
    t0: float
    gate_log: Path
    commit_log: Path
    attempts: list = dataclasses.field(default_factory=list)
    skipped_cooling: list = dataclasses.field(default_factory=list)
    skipped_cooling_review: list = dataclasses.field(default_factory=list)
    skipped_not_offered: list = dataclasses.field(default_factory=list)
    # The not-offered reviewers alone: the executor skips above never belong in
    # the reason a review is pending.
    skipped_not_offered_review: list = dataclasses.field(default_factory=list)
    skipped_review_class: list = dataclasses.field(default_factory=list)
    # Claude reviewers skipped because Claude Code's sandbox cannot start here.
    skipped_no_sandbox: list = dataclasses.field(default_factory=list)
    route_warnings: list = dataclasses.field(default_factory=list)
    outcome: object = None
    error: str = ""
    step: str = "executor"
    executor_profile: object = None
    reviewer_profile: object = None
    executor_rec: object = None
    review_rec: object = None
    auto_committed: bool = False
    pending_file: object = None
    executor_error_after_commit: bool = False
    # `timeout` or `stalled` when the run was stopped with commits of its own.
    executor_stopped_after_commit: object = None
    gate_exit: object = None
    gate_duration_s: int = 0
    gate_timed_out: bool = False
    gate_ran: bool = False
    # Everything the runner saw of the host gate (gate_host.run_host_gate).
    gate_result: dict = dataclasses.field(default_factory=dict)
    commit_result: str = "not_run"
    commit_duration_s: int = 0
    review: object = None
    review_file: object = None
    review_merged: object = None
    second_review_rec: object = None
    review_passes: object = None
    review_second_line: str = ""
    fix: object = None
    # What the card's file rules saw, when `--files` or `--forbidden-path` was given.
    scope: object = None
    # The workstream card this run comes from, when `--workstream` named one.
    ws: object = None
    run_token: object = None
    # The family of the session's model, the author when the route is `orchestrator`.
    orchestrator_family: object = None
    # The folder the reviewers read: the worktree, or a copy of its commit.
    review_cwd: object = None
    review_card: object = None
    # What the base said about a gate that failed (gate_base.judge_on_base).
    gate_base: object = None
    # The commit the gate and the review judged.
    gated_head: object = None
    # The fix the orchestrator still has to make, when its review found a major.
    fix_file: object = None

    @property
    def by_orchestrator(self):
        return self.route == [ORCHESTRATOR]

    @property
    def author_family(self):
        return profile_family(self.executor_profile, self.orchestrator_family)


def _canonical_or_exit(canonical, raw):
    """Run one route normalizer; a refusal keeps the command's exit shape."""
    try:
        return canonical(raw)
    except ValueError as exc:
        message = str(exc)
        sys.exit(message if message.startswith("delegate:") else f"delegate: {message}")


def pipeline_route_pair(a):
    """The route, the review route and the orchestrator's family: the flags, else the config."""
    # The config is loaded even when both flags are given: an invalid layer
    # stops the pipeline before anything runs, whichever route it would use.
    try:
        cfg = route_config.load(getattr(a, "cwd", None))
    except route_config.ConfigError as exc:
        usage_error(str(exc))
    route_flag = a.route
    if route_flag is None:
        route_flag = cfg.executor_route(a.role, open_design=(a.risk == "high"))
    route = _canonical_or_exit(canonical_route, route_flag)
    review_flag = a.review_route
    family = cfg.orchestrator_family()
    if review_flag is None:
        # The family of the first executor picks the review route, as `route` does.
        review_flag = cfg.review_route(profile_family(route[0], family))
    if route == [ORCHESTRATOR]:
        require_review_route(family, review_profiles(review_flag))
    return route, _canonical_or_exit(canonical_review_route, review_flag), family


def check_pipeline_routes(a, role, route, review_route, orchestrator_family):
    """Refuse a profile in either route before outputs, slots or runs."""
    check_one_cheap_reviewer(review_route)
    muse = [p for p in route + review_route if p in MUSE_PROFILES]
    if muse and not getattr(a, "allow_muse", False):
        usage_error(f"{MUSE_WARNING}. The route names {', '.join(muse)}: run it only when the "
                    "operator asked for Muse by name, after showing them this warning, and pass --allow-muse")
    check_executor_route(route, role, a.allow_claude_review)
    authors = [profile_family(p, orchestrator_family) for p in route]
    for profile in review_route:
        check_model_allowed("review", *MODELS[profile][:2], profile)
        # The author is one of the executors in the route, or the orchestrator itself.
        check_claude_review(MODELS[profile][0], "review", a.allow_claude_review,
                            authors[0], a.host)
        check_agy_claude(*MODELS[profile][:2], "review", authors[0])
    if (any(p in CLAUDE_REVIEWS for p in review_route)
            and claude_sandbox_ready(set(authors), review_route)):
        check_claude_login()


def claude_sandbox_ready(author_families, review_route):
    """Whether the Claude reviewer of the route can start; refuse a route left with no reviewer.

    Claude Code refuses to start a reviewer without its sandbox. When no other
    reviewer of the route can read the work of any of `author_families`, the
    pipeline stops here, before the executor and the gate spend anything.
    Otherwise the Claude reviewer is skipped without an attempt, as a missing
    CLI is.
    """
    named = [p for p in review_route if p in CLAUDE_REVIEWS]
    if not named or not find_optional("claude"):
        return True
    sandbox = claude_sandbox()
    if sandbox["ok"]:
        return True
    others = [p for p in review_route if p not in CLAUDE_REVIEWS]
    if not any(MODELS[r][2] != family for family in author_families for r in others):
        usage_error("the review route has no reviewer that can run, so the pipeline stops before "
                    "the executor: " + sandbox_help(", ".join(named), sandbox))
    print(f"delegate: warning: {sandbox_help(', '.join(named), sandbox)}; "
          "the review route skips it", file=sys.stderr)
    return False


def order_pipeline_routes(route, review_route):
    """The two routes with the profiles that can run now first."""
    # Profiles under a provider limit, or whose CLI is missing, are tried last.
    # Nothing is dropped, so a wrong guess costs one refused run, as before.
    avail = availability()
    given, named = route + review_route, route
    # The orchestrator has no CLI and no quota to order by.
    route = [p for p in route if p != ORCHESTRATOR]
    known = route + review_route
    route, review_route = order_route(route, avail), claude_last(order_route(review_route, avail))
    reordered = ([p for p in known if not usable(p, avail) and p not in CLAUDE_REVIEWS
                  and avail[p].get("offered") is not False]
                 if [p for p in route + review_route if p not in CLAUDE_REVIEWS]
                 != [p for p in known if p not in CLAUDE_REVIEWS] else [])
    # A Claude reviewer whose sandbox cannot start is skipped without an attempt.
    skipped = [{"profile": p, "sandbox": avail[p]["sandbox"]["state"],
                "fix": avail[p]["sandbox"]["fix"]} for p in no_sandbox(review_route, avail)]
    blocked = {entry["profile"] for entry in skipped}
    review_route = [p for p in review_route if p not in blocked]
    return route or named, review_route, given, reordered, skipped


def pipeline_base(a, cwd, route):
    """The commit the pipeline's work starts from: HEAD, before an executor runs."""
    if route == [ORCHESTRATOR]:
        return committed_work(cwd, a.base, getattr(a, "integration_ref", None))
    if getattr(a, "base", None):
        usage_error(f"--base goes with the {ORCHESTRATOR} route; an executor starts at HEAD")
    return git(cwd, "rev-parse", "HEAD")


def build_pipeline_state(a):
    """Validate the pipeline and create the outputs each attempt will own."""
    if not a.confirmed:
        sys.exit("delegate: --confirmed required")
    t0 = time.monotonic()
    task_id, task, role = a.id, a.task, a.role
    cwd = str(Path(a.cwd).resolve())
    set_attribution(cwd, a.milestone)
    top = git(cwd, "rev-parse", "--show-toplevel") or cwd
    project = a.project or Path(top).name
    out = Path(a.out or HOME / "delegate" / "out" / project).resolve()
    out.mkdir(parents=True, exist_ok=True)
    route, review_route, family = pipeline_route_pair(a)
    check_pipeline_routes(a, role, route, review_route, family)
    refuse_open_fix(project, task_id)
    refuse_repeated_fix(task_id, project, getattr(a, "operator_reason", None))
    base_commit = pipeline_base(a, cwd, route)
    # The route as the operator gave it, before the reorder by quota.
    route_warnings = short_review_routes([profile_family(p, family) for p in route], review_route)
    for warning in route_warnings:
        print(f"delegate: warning: {warning}", file=sys.stderr)
    # The review needs the rubric: refuse now rather than after the executor ran.
    read_severity_rubric()
    route, review_route, given, reordered, skipped_no_sandbox = order_pipeline_routes(
        route, review_route)
    for filename in a.review_attach:
        read_attachment(filename)
    # Each invocation and attempt owns its outputs, even when the same ID is reused.
    attempt_root = Path(tempfile.mkdtemp(prefix=f"{task_id}-", dir=out))
    return PipelineState(a=a, task_id=task_id, task=task, role=role, cwd=cwd, project=project,
                         out=out, attempt_root=attempt_root, base_commit=base_commit,
                         route=route, review_route=review_route, given=given, reordered=reordered,
                         t0=t0, gate_log=out / f"{task_id}.gate.log",
                         commit_log=attempt_root / "commit.log", route_warnings=route_warnings,
                         skipped_no_sandbox=skipped_no_sandbox, orchestrator_family=family)


def pipeline_attempt(st, request):
    """Run one step of the pipeline and return its record."""
    profile, run_role, card = request.profile, request.role, request.card
    author_family = request.author_family
    # A step is not an attempt: the number names the step, the run itself starts
    # at attempt 1 and only a resumed or repeated step moves it.
    step_number = len(st.attempts) + 1
    if author_family is None and st.executor_profile:
        author_family = st.author_family
    step_out = st.attempt_root / f"{step_number}-{run_role}-{profile}"
    default_stdout, default_stderr, _, _ = run_output_paths(
        step_out, st.task_id, 1, reserve=False, step=step_number)
    # Include pending attempts as well: a pause/slot exhaustion/exception has paths.
    rec = {"profile": profile, "role": run_role, "pipeline_step": step_number,
           "failure": "interrupted", "duration_s": 0,
           "stdout": str(default_stdout),
           "stderr": str(default_stderr)}
    st.attempts.append(rec)
    started = time.monotonic()
    try:
        rec.update(execute_run(
            task_id=st.task_id, task=st.task, role=run_role, profile=profile,
            cwd=(st.review_cwd or st.cwd) if run_role == "review" else st.cwd,
            card=card, out=str(step_out), project=st.project,
            timeout=(st.a.review_timeout if st.a.review_timeout is not None else st.a.timeout)
            if run_role == "review" else st.a.timeout,
            wait_s=st.a.wait, confirmed=True, attempt=1, pipeline_step=step_number,
            diff_range=request.diff_range, attachments=request.attachments,
            access_mode=st.a.access, host=st.a.host, idle_timeout=st.a.idle_timeout,
            allow_claude_review=st.a.allow_claude_review,
            allow_muse=getattr(st.a, "allow_muse", False), author_family=author_family,
            diff_exclude=st.a.diff_exclude if run_role == "review" else None,
            review_method=request.review_method,
        ))
    except SlotTimeoutError as exc:
        rec.update(exc.record)
    except BaseException as exc:
        rec["failure"] = exception_reason(exc)
        for key in ("stdout", "stderr", "last_message"):
            if key in rec and not Path(rec[key]).is_file():
                rec[key] = None
        rec["duration_s"] = round(time.monotonic() - started)
        raise
    return rec


def first_cooling_back(skipped_cooling):
    """The soonest a skipped profile returns, as (profile, until), or None."""
    if not skipped_cooling:
        return None
    until, profile = min((entry["until"], entry["profile"]) for entry in skipped_cooling)
    return profile, until


def cooling_until(profile):
    """When `profile` is cooling right now, or None when it can run."""
    return availability()[profile]["cooling_until"]


def not_offered(profile, avail=None):
    """The skip entry of a profile `agy models` no longer offers, or None."""
    if offered(profile, avail) is not False:
        return None
    return {"profile": profile, "pattern": AGY_MODEL_PATTERNS.get(profile)}


def not_offered_entries(route, avail=None):
    """The profiles of `route` the catalogue no longer offers, in route order."""
    avail = avail if avail is not None else availability()
    return [entry for entry in (not_offered(profile, avail) for profile in route) if entry]


def executor_exhausted_error(attempts, skipped_cooling=(), skipped_not_offered=()):
    """Why no executor ran, from the attempts and the skipped profiles."""
    if all(rec["failure"] == "provider_limit" for rec in attempts) and attempts:
        if skipped_cooling:
            named = [f"{rec['profile']} (provider_limit)" for rec in attempts]
            named += [f"{entry['profile']} (cooling until {entry['until']})"
                      for entry in skipped_cooling]
            error = ("every executor route hit provider_limit or is cooling down: "
                     + ", ".join(named))
        else:
            error = "every executor route hit provider_limit: " + ", ".join(
                rec["profile"] for rec in attempts)
    elif not attempts:
        if skipped_cooling and skipped_not_offered:
            error = "every executor route is cooling down or not offered"
        elif skipped_not_offered:
            error = "every executor route is not offered"
        else:
            error = "every executor route is cooling down"
    else:
        error = "executor routes exhausted: " + ", ".join(
            f"{rec['profile']} ({attempt_failure(rec)})" for rec in attempts)
    back = first_cooling_back(skipped_cooling)
    if back:
        error += f"; first back: {back[0]} at {back[1]}"
    if skipped_not_offered:
        error += "; not offered: " + ", ".join(
            entry["profile"] for entry in skipped_not_offered)
    return error


def _own_commits(st):
    """How many commits the executor made itself: the checkpoint is the runner's."""
    count = git(st.cwd, "rev-list", "--count", f"{st.base_commit}..HEAD")
    checkpoint = (st.executor_rec.get("checkpoint") or {}).get("commit")
    return int(count or 0) - bool(checkpoint)


def judge_ended_executor(st):
    """Whether the work of an executor that did not end well goes to the gate.

    An executor CLI can exit non-zero after the work is committed (a cancelled
    input request at the very end), and a long run can hit its limit with most
    of it committed. With commits of its own and a clean tree, the gate and the
    reviewer judge them; otherwise the pipeline ends here.
    """
    failure = st.executor_rec["failure"]
    if failure == "none":
        return
    if failure not in ("error", "timeout", "stalled") or tree_snapshot(st.cwd)[1] or _own_commits(st) < 1:
        st.outcome = "executor_failed"
    elif failure == "error":
        st.executor_error_after_commit = True
    else:
        st.executor_stopped_after_commit = failure


def run_pipeline_executor(st):
    """Try the executor route until one runs; record why none did."""
    check_paused()
    if st.by_orchestrator:
        # The work is written and committed already: there is nothing to launch.
        st.executor_profile, st.executor_rec = ORCHESTRATOR, {}
        return
    # A profile the catalogue dropped is skipped whether or not an earlier
    # profile of the route runs: the record says where it went.
    gone = not_offered_entries(st.route)
    st.skipped_not_offered.extend(gone)
    gone_names = {entry["profile"] for entry in gone}
    for profile in st.route:
        check_paused()
        if profile in gone_names:
            continue
        until = cooling_until(profile)
        if until:
            st.skipped_cooling.append({"profile": profile, "until": until})
            continue
        st.executor_rec = pipeline_attempt(st, StepRequest(profile, st.role, st.a.card))
        if st.executor_rec["failure"] in ("provider_limit", "slot_timeout", "input_too_large",
                                          "cli_incompatible"):
            continue
        st.executor_profile = profile
        judge_ended_executor(st)
        break
    else:
        st.outcome = "no_executor"
        st.error = executor_exhausted_error(st.attempts, st.skipped_cooling,
                                            st.skipped_not_offered)


def run_pipeline_commit(st):
    """Commit what the executor left, and refuse a run that changed nothing."""
    st.step = "commit"
    check_paused()
    commit_t0 = time.monotonic()
    st.commit_result = "orchestrator_committed" if st.by_orchestrator else "executor_committed"
    if st.executor_rec.get("dirty_after"):
        st.commit_result = "failed"
        runner_commit(st.cwd, f"{st.task_id}: {st.task} (committed by the delegate runner)", st.commit_log)
        st.auto_committed = True
        st.commit_result = "auto_committed"
    current = tree_snapshot(st.cwd)
    if current[0] == st.base_commit and not current[1]:
        st.commit_result = "no_changes"
        st.outcome = "no_changes"
    st.commit_duration_s = round(time.monotonic() - commit_t0)


def run_pipeline_scope(st):
    """Compare the changed files with the card's file rules.

    A forbidden file ends the run here. A file outside `--files` does not: the
    work is done, so the gate and the review still read it and the run ends
    `scope_violation` with both attached (review_summary.with_scope).
    """
    st.step = "scope"
    if not (st.a.files or st.a.forbidden_path):
        return
    st.scope = scope_violations(st.cwd, st.base_commit, st.a.files, st.a.forbidden_path)
    if st.scope["forbidden"]:
        st.outcome = "scope_violation"
        st.error = scope_error(st.scope)


def run_pipeline_gate(st):
    """Run the host gate and record what it saw."""
    st.step = "gate"
    check_paused()
    gate_state = st.gate_result
    st.gated_head = git(st.cwd, "rev-parse", "HEAD")
    try:
        run_host_gate(GateSpec(st.a.gate, st.cwd, st.a.gate_timeout, st.gate_log,
                               marker=(st.project, st.task_id)), gate_state,
                      retries=gate_retries(st.a))
    finally:
        st.gate_ran, st.gate_exit = gate_state.get("ran", False), gate_state.get("exit")
        st.gate_timed_out = gate_state.get("timed_out", False)
        st.gate_duration_s = gate_state.get("duration_s", 0)
    if st.gate_timed_out:
        st.error = f"gate timed out after {st.a.gate_timeout} s (--gate-timeout); its processes were killed"
    moved = moved_head(st.cwd, st.gated_head) if st.by_orchestrator and not st.gate_timed_out else None
    st.error = moved or st.error
    if gate_state.get("environment") and not st.error:
        st.error = ("the gate stopped on the environment (exit 78), the work was not judged: "
                    + gate_state["environment"])
    if st.gate_exit != 0 or moved:
        st.outcome = "gate_failed"
    judged = not (moved or st.gate_timed_out or gate_state.get("environment"))
    if st.outcome == "gate_failed" and judged:
        st.gate_base = judge_on_base(st)
        if st.gate_base["result"] == "same_failures":
            st.outcome = "gate_failed_on_base"


def gate_retries(a):
    """How many times a failed gate runs again on the same HEAD for this pipeline."""
    value = getattr(a, "gate_retries", None)
    return DEFAULT_GATE_RETRIES if value is None else value


def pipeline_pending_file(st):
    """Write the file `review-pending` reads to finish this review later."""
    pending_file = PENDING / safe_remote_name(st.project) / f"{safe_remote_name(st.task_id)}.json"
    pending_file.parent.mkdir(parents=True, exist_ok=True)
    pending_file.write_text(json.dumps(resume_facts(st), ensure_ascii=False, indent=1))
    return pending_file


def resume_facts(st):
    """What a later command needs to finish this pipeline's review or its fix."""
    return {
        "id": st.task_id, "task": st.task, "project": st.project, "cwd": st.cwd,
        "milestone": st.a.milestone,
        "base": st.base_commit, "head": st.gated_head,
        "executor_profile": st.executor_profile, "executor_family": st.author_family,
        # The review route as given: the route itself is never shortened, while
        # the review route may lose a Claude reviewer without a sandbox.
        "review_route": st.given[len(st.route):],
        "review_class": getattr(st.a, "review_class", "logic"),
        "risk": getattr(st.a, "risk", "normal"),
        "review_card": str(st.review_card),
        "attachments": [st.a.card, *st.a.review_attach],
        "out": str(st.out), "access": st.a.access, "host": st.a.host,
        "timeout": st.a.review_timeout if st.a.review_timeout is not None else st.a.timeout,
        "idle_timeout": st.a.idle_timeout, "attempts": len(st.attempts),
        "gate": st.a.gate, "gate_exit": st.gate_exit, "auto_committed": st.auto_committed,
        "gate_timeout": st.a.gate_timeout, "gate_retries": gate_retries(st.a),
        # How the gate ran (flaky, script hash, wait): the finished review's
        # record and verdict say it too (L4-REV F05).
        "gate_fields": gate_record_fields(st.gate_result),
        # What the one fix round needs when the finished review has a major.
        "card": st.a.card, "route": st.route, "executor_timeout": st.a.timeout,
        "diff_exclude": st.a.diff_exclude,
        # The card's file rules, so the resumed fix round checks them too.
        "files": list(st.a.files), "forbidden_path": list(st.a.forbidden_path),
        "allow_claude_review": bool(st.a.allow_claude_review),
        "allow_muse": bool(getattr(st.a, "allow_muse", False)),
        # The workstream card, so the command that finishes it says so there.
        "ws": st.ws,
        "created": now().isoformat(timespec="seconds"),
    }


def review_exhausted_error(tried, skipped, cooling=(), not_offered=(), no_sandbox_skipped=()):
    """Why no reviewer read the work, from the attempts and the skipped reviewers."""
    named_not_offered = tuple(not_offered)
    if not tried:
        if cooling:
            _, error = no_reviewer_reason(
                (), [entry["profile"] for entry in cooling], availability())
        elif skipped:
            # The same-family skips and the not-offered reviewers together are
            # the review route: a route with only a same-family reviewer and a
            # gone other-family one must say the other family is not offered.
            route = list(dict.fromkeys([*skipped, *not_offered]))
            _, error = no_reviewer_reason(MODELS[skipped[0]][2], route, availability())
            named_not_offered = ()
        else:
            error = "no reviewer of another family usable now"
    elif all(rec["failure"] == "provider_limit" for rec in tried):
        error = "every reviewer route hit provider_limit: " + ", ".join(rec["profile"] for rec in tried)
    else:
        error = "reviewer routes exhausted: " + ", ".join(
            f"{rec['profile']} ({attempt_failure(rec)})" for rec in tried)
    if skipped:
        error += "; skipped executor family: " + ", ".join(skipped)
    back = first_cooling_back(cooling)
    if back:
        error += f"; first back: {back[0]} at {back[1]}"
    if named_not_offered:
        error += "; not offered: " + ", ".join(named_not_offered)
    if no_sandbox_skipped:
        error += "; skipped without sandbox: " + ", ".join(
            f"{entry['profile']} ({entry['sandbox']}"
            + (f"; install: {entry['fix']})" if entry.get("fix") else ")")
            for entry in no_sandbox_skipped)
    return error

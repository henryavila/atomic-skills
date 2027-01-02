from pathlib import Path
import json
import os
import sys
import time

from delegate_lib.availability import (
    availability,
)
from delegate_lib.config import (
    CLAUDE_REVIEWS, MODELS, NO_CAPACITY, OVER_MODEL_CAP, REVIEW_METHODS, REVIEW_RETRY,
    FIDELITY_REVIEWERS,
)
from delegate_lib.core import (
    append, git, local_machine, now, tree_snapshot,
)
from delegate_lib.failures import (
    attempt_failure,
)
from delegate_lib.fix_round import (
    FixRoundRequest, StepRequest, fix_round, observed_gate,
)
from delegate_lib.gate_base import base_line
from delegate_lib.gate_failure import gate_failure
from delegate_lib.gate_host import (
    gate_note_lines, gate_record_fields,
)
from delegate_lib.pipeline import (
    VerdictInput, build_pipeline_state, cooling_until, not_offered_entries, pipeline_attempt,
    pipeline_pending_file, pipeline_verdict, review_exhausted_error, run_pipeline_commit,
    gate_retries, resume_facts, run_pipeline_executor, run_pipeline_gate, run_pipeline_scope,
)
from delegate_lib.review_routes import (
    first_reviewer_back,
)
from delegate_lib.fix_state import open_fix
from delegate_lib.orchestrator import review_folder
from delegate_lib.review_checkout import ISOLATED_NOTE
from delegate_lib.review_walk import (
    TREE_CHANGED_ERROR, exhausted_outcome, walk_review_route,
)
from delegate_lib.review_summary import (
    UNFINISHED, conclude, final_lines, fix_needed_line, fix_record, fix_step_lines, merge_reviews, out_of_scope, review_findings,
    review_pipeline_fields, reviewer_ran_line, reviews_summary, with_scope,
)
from delegate_lib.severity_data import (
    COUNTED,
)
from delegate_lib.scope import (
    scope_violations,
)
from delegate_lib.slots import (
    PausedError, check_paused, exception_reason, process_identity,
)
from delegate_lib.queues import pipeline_marker
from delegate_lib.ws_pipeline import prepare_pipeline
from delegate_lib.ws_render import write_status_file
from delegate_lib.ws_store import append_run, write_event


def fidelity_no_reviewer_error():
    """Why a fidelity review cannot run: its route holds no reviewer that may take it."""
    return ("review class fidelity: no fidelity reviewer in the review route "
            f"({', '.join(FIDELITY_REVIEWERS)})")


def review_class_route(route, review_class):
    """The review route after the filter of the class, in the route's order.

    A fidelity review screens work against an approved design, so only a
    reviewer that can run the checks stays. `logic` and `mechanical` take the
    route as it was given.
    """
    if review_class == "fidelity":
        return [p for p in route if p in FIDELITY_REVIEWERS]
    return list(route)


def run_pipeline_review(st):
    """Review the gated commit; the orchestrator's is read in a copy, as it goes on working."""
    st.step = "review"
    check_paused()
    copied = st.by_orchestrator and not st.a.host
    st.gated_head = git(st.cwd, "rev-parse", "HEAD") if not copied else st.gated_head
    st.review_card = st.attempt_root / "review-card.md"
    st.review_card.write_text(Path(st.a.review_card).read_text().replace(
        "{{DIFF_RANGE}}", f"{st.base_commit}...HEAD") + (ISOLATED_NOTE if copied else ""))
    with review_folder(st.cwd, st.gated_head, copied) as folder:
        st.review_cwd = folder
        _walk_pipeline_review(st)


def _walk_pipeline_review(st):
    """Try the review route until one reviewer reads the work; leave it pending."""
    gated_snapshot = tree_snapshot(st.review_cwd)
    executor_family = st.author_family
    review_class = getattr(st.a, "review_class", "logic")
    # A fidelity review screens work against an approved design, so only a
    # reviewer that can run the checks may take it. With none left after the
    # family filter the review cannot run at all.
    class_route = review_class_route(st.review_route, review_class)
    candidates = [p for p in class_route if MODELS[p][2] != executor_family]
    if review_class == "fidelity" and not candidates:
        st.skipped_review_class = [p for p in st.review_route
                                   if MODELS[p][2] != executor_family and p not in class_route]
        st.error = fidelity_no_reviewer_error()
        st.outcome = "no_reviewer"
        return
    skipped_reviewers = []
    # A reviewer the catalogue dropped is skipped even when an earlier one runs.
    # Only the reviewers the class keeps count: one outside it is skipped for
    # the class, whatever the catalogue says.
    gone = not_offered_entries(candidates)
    st.skipped_not_offered.extend(gone)
    st.skipped_not_offered_review.extend(gone)
    not_offered_reviewers = [entry["profile"] for entry in gone]

    def skip(profile):
        check_paused()
        if MODELS[profile][2] == executor_family:
            skipped_reviewers.append(profile)
            return True
        if profile in not_offered_reviewers:
            return True
        if profile not in class_route:
            st.skipped_review_class.append(profile)
            return True
        until = cooling_until(profile)
        if until:
            entry = {"profile": profile, "until": until}
            st.skipped_cooling.append(entry)
            st.skipped_cooling_review.append(entry)
            return True
        return False

    def run_step(profile):
        st.review_rec = pipeline_attempt(st, StepRequest(
            profile, "review", str(st.review_card),
            diff_range=f"{st.base_commit}...{gated_snapshot[0]}",
            attachments=[st.a.card, *st.a.review_attach]))
        return st.review_rec

    walk = walk_review_route(st.review_route, run_step, st.review_cwd, gated_snapshot, skip)
    if walk.outcome == "reviewed":
        st.reviewer_profile = walk.profile
        st.outcome = "reviewed"
        review_second_pass(st, walk.profile, gated_snapshot)
        return
    if walk.outcome is not None:
        st.error, st.outcome = walk.error, walk.outcome
        return
    tried = [rec for rec in st.attempts if rec["role"] == "review"]
    st.outcome = exhausted_outcome(
        tried, waiting_elsewhere=bool(st.skipped_cooling_review or not_offered_reviewers))
    if st.outcome == "review_pending":
        st.pending_file = pipeline_pending_file(st)
    st.error = review_exhausted_error(tried, skipped_reviewers, st.skipped_cooling_review,
                                      not_offered_reviewers, st.skipped_no_sandbox)


def review_second_pass(st, profile, gated_snapshot):
    """Run the reviewer's other method once more and merge the two answers.

    Only a family with a `second` text runs again. The second pass reads the
    same card, diff range and attachments, and may not change the tree either.
    A second pass that ends with any failure leaves the first answer alone and
    only records `review_passes: 1` and the failure line."""
    family = MODELS[profile][2]
    if "second" not in REVIEW_METHODS.get(family, {}):
        return
    st.second_review_rec = pipeline_attempt(st, StepRequest(
        profile, "review", str(st.review_card),
        diff_range=f"{st.base_commit}...{gated_snapshot[0]}",
        attachments=[st.a.card, *st.a.review_attach],
        review_method="second"))
    if tree_snapshot(st.review_cwd) != gated_snapshot:
        st.error = TREE_CHANGED_ERROR
        st.outcome = "no_reviewer"
        return
    if st.second_review_rec["failure"] != "none":
        st.review_passes = 1
        st.review_second_line = f"- second review pass: {attempt_failure(st.second_review_rec)}"
        return
    st.review_passes = 2
    st.review_merged = st.attempt_root / "review-merged.md"
    added, repeated = merge_reviews(
        st.review_rec.get("last_message") or st.review_rec["stdout"],
        st.second_review_rec.get("last_message") or st.second_review_rec["stdout"],
        st.review_merged)
    st.review_second_line = (f"- second review pass: {added} finding(s) added, "
                             f"{repeated} left out as repeated")


def pipeline_fix_round(st):
    """Read the finished review and run the one fix round when it has a major."""
    if st.outcome != "reviewed":
        return
    # The merged answer of the two passes, when there was a second one, is the
    # review every later step reads.
    st.review_file = (st.review_merged if st.review_merged and Path(st.review_merged).is_file()
                      else st.review_rec.get("last_message") or st.review_rec["stdout"])
    st.review = review_findings(st.review_file)
    # Every decision after the review reads the counts computed from the
    # lines: only a computed major opens the one fix round.
    if not st.review["counts"]["major"] or out_of_scope(st.scope):
        return
    if st.by_orchestrator:
        # The author is this session: it fixes the majors and calls --fix-done.
        st.fix_file = open_fix(resume_facts(st), {
            "review": st.review, "review_file": str(st.review_file),
            "reviewer_profile": st.reviewer_profile})
        st.outcome = "fix_needed"
        return
    st.fix = {}
    try:
        fix_round(st.fix, lambda request: pipeline_attempt(st, request),
                  FixRoundRequest(task_id=st.task_id, task=st.task, cwd=st.cwd, out=st.out,
                                  attempt_root=st.attempt_root, card=st.a.card, route=st.route,
                                  executor_profile=st.executor_profile, gate=st.a.gate,
                                  gate_timeout=st.a.gate_timeout, gate_retries=gate_retries(st.a),
                                  review_route=review_class_route(
                                      st.review_route, getattr(st.a, "review_class", "logic")),
                                  first=st.review, first_reviewer=st.reviewer_profile,
                                  project=st.project, base=st.base_commit,
                                  files=st.a.files, forbidden_path=st.a.forbidden_path))
    except (Exception, SystemExit, KeyboardInterrupt) as exc:
        st.fix.update(state="paused" if isinstance(exc, PausedError) else "stopped",
                      error=exception_reason(exc))


def pipeline_attempt_lines(attempts, ran=None):
    """One summary line per attempt, with the output files it left. `ran` is
    (record, line): that record's line is followed by the line of the checks
    the review says it ran."""
    lines = []
    for rec in attempts:
        paths = " | ".join(f"{key}: {rec[key]}" for key in ("stdout", "stderr", "last_message")
                           if rec.get(key) and Path(rec[key]).is_file())
        lines.append(f"- {rec['role']}: {rec['profile']} | {rec['duration_s']}s | "
                     f"{attempt_failure(rec)} | {paths}")
        if ran and rec is ran[0]:
            lines.append(ran[1])
    return lines


def _reviewer_ran(rec):
    """(record, summary line) of the checks the winning review says it ran, or
    None when it reported nothing to show."""
    line = reviewer_ran_line(rec)
    return (rec, line) if line else None


def pipeline_gate_line(st):
    """The summary line of the host gate."""
    gate_result = (f"timed out (exit {st.gate_exit})" if st.gate_timed_out
                   else f"exit {st.gate_exit}" if st.gate_ran else "not run")
    return (f"- gate: `{st.a.gate}` | {gate_result} | {st.gate_duration_s}s" +
            (f" | log: {st.gate_log}" if st.gate_ran and st.gate_log.is_file() else ""))


def trim_pipeline_lines(st, lines, head_count, fix_lines):
    """Cap a long summary; the complete manifest is in its steps file."""
    # Very long routes still have a complete machine-readable attempt manifest.
    if len(lines) <= 39:
        return lines
    # Preserve both winners, even with a long executor or reviewer quota route.
    decisive = [i for i, rec in enumerate(st.attempts)
                if rec is st.executor_rec or rec is st.review_rec]
    prefix = (head_count + bool(st.error) + bool(st.pending_file or st.fix_file) + bool(st.reordered)
              + bool(st.skipped_cooling) + bool(st.skipped_not_offered)
              + bool(st.skipped_no_sandbox)
              + (st.reviewer_profile in CLAUDE_REVIEWS)
              + bool(st.executor_error_after_commit or st.executor_stopped_after_commit))
    tail = 2 + len(fix_lines)
    keep = set(range(prefix)) | {prefix + i for i in decisive} | set(range(len(lines) - tail, len(lines)))
    for i in reversed(range(prefix, len(lines) - tail)):
        if len(keep) >= 38:
            break
        keep.add(i)
    lines = [line for i, line in enumerate(lines) if i in keep]
    lines.append("- additional steps omitted; full step outputs: "
                 f"{st.attempt_root / 'steps.json'}")
    return lines


def review_pending_reason(st):
    """Why the review is pending, naming each reviewer of the review route.

    Built from the review route alone: a reviewer that hit a provider limit or
    a full slot, then the cooling ones, then the ones the catalogue no longer
    offers, each with its own cause. An executor skipped earlier is not part of
    this reason.
    """
    reasons = [f"{rec['profile']} ({attempt_failure(rec)})" for rec in st.attempts
               if rec["role"] == "review" and rec["failure"] in NO_CAPACITY]
    reasons += [f"{entry['profile']} (cooling until {entry['until']})"
                for entry in st.skipped_cooling_review]
    reasons += [(f"{entry['profile']} (not offered: {entry['pattern']} not in agy models)"
                 if entry.get("pattern") else f"{entry['profile']} (not offered)")
                for entry in st.skipped_not_offered_review]
    return (", ".join(reasons) if reasons
            else "every reviewer was out of quota or had no free slot")


def pipeline_summary(st, c, head):
    """Print and write the pipeline summary; return its path."""
    details = st.attempt_root / "steps.json"
    details.write_text(json.dumps(st.attempts, ensure_ascii=False, indent=2))
    outcome = c["outcome"]
    lines = [f"# Pipeline {st.task_id}: {st.task} — {outcome}", *final_lines(c, st.fix, st.error),
             f"- committed: {st.base_commit}..{head}; dirty: {bool(tree_snapshot(st.cwd)[1])}",
             f"- commit: {st.commit_result} | {st.commit_duration_s}s" +
             (f" | log: {st.commit_log}" if st.commit_log.is_file() else "")]
    head_count = len(lines)
    if st.error:
        lines.append(f"- stopped at {st.step}: {st.error}")
    if st.pending_file:
        lines.append(f"- review pending: {review_pending_reason(st)}; the work passed the gate. "
                     f"Finish with `review-pending --id {st.task_id} --confirmed` "
                     f"({first_reviewer_back(st.author_family, st.review_route, availability())}).")
    if st.fix_file:
        lines.append(fix_needed_line(st.task_id, st.project))
    lines += [f"- warning: {warning}" for warning in st.route_warnings]
    if st.reordered:
        lines.append("- tried last (provider limit or missing CLI): " + ", ".join(st.reordered))
    if st.skipped_cooling:
        lines.append("- skipped cooling: " + ", ".join(
            f"{entry['profile']} until {entry['until']}" for entry in st.skipped_cooling))
    if st.skipped_not_offered:
        lines.append("- skipped not offered: " + ", ".join(
            f"{entry['profile']} ({entry['pattern']} not in agy models)"
            for entry in st.skipped_not_offered))
    if st.skipped_no_sandbox:
        lines.append("- skipped without sandbox: " + ", ".join(
            f"{entry['profile']} ({entry['sandbox']}"
            + (f"; install: {entry['fix']})" if entry.get("fix") else ")")
            for entry in st.skipped_no_sandbox))
    if st.reviewer_profile in CLAUDE_REVIEWS:
        lines.append(f"- reviewed by the fallback reviewer {st.reviewer_profile} "
                     f"({MODELS[st.reviewer_profile][1]}), allowed by the operator")
    if st.executor_error_after_commit:
        lines.append("- executor exited with an error after committing; the tree was clean, "
                     "so the gate and the review ran. Read its stderr before trusting the result.")
    if st.executor_stopped_after_commit:
        lines.append(f"- executor was stopped ({st.executor_stopped_after_commit}) after committing: the gate "
                     "and the review judged its commits. Check that nothing of the card is missing.")
    lines += pipeline_attempt_lines(st.attempts, _reviewer_ran(st.review_rec))
    if st.review_second_line:
        lines.append(st.review_second_line)
    lines.append(pipeline_gate_line(st))
    lines += gate_note_lines(st.gate_result)
    if st.gate_base:
        lines.append(base_line(st.gate_base))
    fix_lines = fix_step_lines(st.fix, st.a.gate)
    lines += fix_lines
    lines.append(f"- full step outputs: {details}")
    lines = [" ".join(str(line).splitlines()) for line in lines]
    lines = trim_pipeline_lines(st, lines, head_count, fix_lines)
    if st.gate_ran and (st.gate_exit != 0 or st.gate_timed_out) and st.gate_log.is_file():
        lines += ["Gate log tail:"] + st.gate_log.read_text(errors="replace").splitlines()[-15:]
    fix_gate = (st.fix or {}).get("gate") or {}
    if observed_gate(fix_gate) == "fail" and Path(fix_gate["log"]).is_file():
        lines += ["Gate log tail (after the fix):"] + Path(fix_gate["log"]).read_text(
            errors="replace").splitlines()[-15:]
    reviews_summary(st.review, st.review_file, st.fix, c, lines)
    summary_text = "\n".join(lines) + "\n"
    summary_file = st.out / f"{st.task_id}.summary.md"
    summary_file.write_text(summary_text)
    print(summary_text, end="")
    return summary_file


ROUTE_SKIP_FIELDS = ("reordered", "skipped_cooling", "skipped_not_offered", "skipped_review_class",
                     "skipped_no_sandbox")


def route_skip_fields(st):
    """The profiles the route moved or skipped, each list only when it is not empty."""
    return {key: getattr(st, key) for key in ROUTE_SKIP_FIELDS if getattr(st, key)}


def pipeline_record(st, c, head, summary_file):
    """The pipeline record of a finished run."""
    outcome, findings = c["outcome"], c["counts"]
    # Chosen by this executor: the card's final check reads the effective routes
    # from this record, which carried only the winning profiles. `given` is the
    # resolved executor route followed by the resolved review route, before the
    # reorder by quota. Only the review route may be shortened (a Claude reviewer
    # without its sandbox), so the split is the length of the executor route.
    route_len = len(st.route)
    if st.fix:
        failed_step = None if st.fix.get("state") == "reviewed" else "fix_" + st.fix.get("stage", "executor")
    else:
        failed_step = {"reviewed": None, "no_changes": None, "scope_violation": "scope"}.get(outcome, st.step)
    rec = {
        "kind": "pipeline", "id": st.task_id, "project": st.project, "cwd": st.cwd, "outcome": outcome,
        "at": now().isoformat(timespec="seconds"),
        "final": c["final"], "executor_profile": st.executor_profile,
        "reviewer_profile": st.reviewer_profile,
        "route": st.given[:route_len], "review_route": st.given[route_len:],
        "gate_exit": st.gate_exit, "gate_timed_out": st.gate_timed_out, "gate_timeout_s": st.a.gate_timeout,
        "gate_duration_s": st.gate_duration_s, **gate_record_fields(st.gate_result),
        "auto_committed": st.auto_committed, "findings": findings,
        "findings_left": c["findings_left"], "review_rounds": c["rounds"],
        **({"review_passes": st.review_passes} if st.review_passes is not None else {}),
        "duration_s": round(time.monotonic() - st.t0), "base": st.base_commit, "head": head,
        "failed_step": failed_step,
        "error": st.error, "attempts": st.attempts, "summary": str(summary_file),
        "review_class": getattr(st.a, "review_class", "logic"),
        "risk": getattr(st.a, "risk", "normal"),
        **({"short_review_route": True} if st.route_warnings else {}),
    }
    if st.a.files or st.a.forbidden_path:
        seen = scope_violations(st.cwd, st.base_commit, st.a.files, st.a.forbidden_path)
        rec["scope"] = {"files": list(st.a.files), "forbidden_paths": list(st.a.forbidden_path),
                        "outside": seen["outside"], "forbidden": seen["forbidden"]}
    if st.review:
        rec.update(review_pipeline_fields(st.review))
    if st.fix:
        rec.update(first_findings={key: st.review["counts"][key] for key in COUNTED},
                   fix_round=fix_record(st.fix),
                   open_majors=[{key: m[key] for key in ("id", "location", "status", "said")}
                                for m in c["open_majors"]])
    if c["deviation"]:
        rec["deviation"] = c["deviation"]
    if st.a.diff_exclude:
        rec["diff_excluded"] = st.a.diff_exclude
    if st.gate_base:
        rec["gate_base"] = st.gate_base
    if st.pending_file:
        rec["pending"] = str(st.pending_file)
    if st.fix_file:
        rec["fix_file"] = str(st.fix_file)
    if st.reviewer_profile in CLAUDE_REVIEWS:
        rec["fallback_reviewer"] = True
        if getattr(st.a, "cheap_review_grant", None):
            rec["cheap_review_grant"] = st.a.cheap_review_grant
    rec.update(route_skip_fields(st))
    if st.executor_error_after_commit:
        rec["executor_error_after_commit"] = True
    rec.update({key: value for key, value in (
        ("executor_stopped_after_commit", st.executor_stopped_after_commit),
        ("operator_reason", getattr(st.a, "operator_reason", None)),
        ("gate_failure", gate_failure(st.gate_result, st.cwd))) if value})
    if st.a.host:
        rec["host"] = st.a.host
    return rec


def _ws_event(st, event, **fields):
    """Append one run event to the workstream's local log."""
    ws = st.ws
    append_run(ws["slug"], ws["ws_id"], event,
               **{"item": ws["item"], "token": st.run_token, **fields})


def _step_done(st, step):
    if st.ws:
        _ws_event(st, "step_done", step=step)


def _start_run(st):
    st.run_token = os.urandom(8).hex()
    _ws_event(st, "run_started", pid=os.getpid(),
              process_start=process_identity(os.getpid()), machine=local_machine(),
              worktree=st.cwd)


def _end_run(st, c):
    if st.ws:
        _ws_event(st, "run_ended", outcome=(c or {}).get("outcome") or st.outcome or "unknown")


def _write_outcome(st, c, head):
    """The one repository event: the workstream sees how the card ended."""
    if st.ws:
        write_event(Path(st.ws["home"]), st.ws["ws_id"], "run_outcome",
                    {"item": st.ws["item"], "outcome": c["outcome"], "head": head,
                     "findings": c["counts"]}, write_status_file)


def run_pipeline_steps(st):
    """Every pipeline step up to the verdict, recording the workstream steps that ran."""
    try:
        run_pipeline_executor(st)
        if st.outcome is None:
            _step_done(st, "executor")
            run_pipeline_commit(st)
            if st.outcome is None:
                _step_done(st, "commit")
                run_pipeline_scope(st)
                if st.outcome is None:
                    run_pipeline_gate(st)
                    # The gate ran even when its exit is the failure this step records.
                    _step_done(st, "gate")
                    if st.outcome is None:
                        run_pipeline_review(st)
                        if st.outcome == "reviewed":
                            _step_done(st, "review")
    except (Exception, SystemExit, KeyboardInterrupt) as exc:
        st.error = exception_reason(exc)
        st.outcome = "paused" if isinstance(exc, PausedError) else (
            "no_reviewer" if st.step == "review" else "gate_failed" if st.step == "gate" else "executor_failed")
    pipeline_fix_round(st)
    if st.fix is not None and st.fix.get("state") == "reviewed":
        _step_done(st, "fix")
    return with_scope(conclude(st.outcome, st.review, st.fix), st.scope, st.review)


def cmd_pipeline(a):
    prepare_pipeline(a)
    st = build_pipeline_state(a)
    st.ws = getattr(a, "ws_context", None)
    c = None
    # The cap is checked before the workstream hears of a run: a refused
    # pipeline launched nothing and leaves no run behind (L4-REV F06).
    with pipeline_marker(st.project, st.task_id, st.cwd):
        if st.ws:
            _start_run(st)
        c = _run_and_record(st)
    if c["outcome"] == "paused":
        print("delegate: paused", file=sys.stderr)
    # An open major after the fix round is never a success.
    sys.exit(0 if c["outcome"] in ("reviewed", "fixed") else 3 if c["outcome"] == "paused" else 1)


def _run_and_record(st):
    """Run the pipeline's steps and write its verdict and record."""
    c = None
    try:
        c = run_pipeline_steps(st)
        # The orchestrator may be committing its next work already.
        head = (st.gated_head if st.by_orchestrator else None) or git(st.cwd, "rev-parse", "HEAD")
        summary_file = pipeline_summary(st, c, head)
        record = pipeline_record(st, c, head, summary_file)
        # The verdict goes first, so the pipeline record stays the last line of the
        # run. A pending review or an open fix has no verdict yet: the command that
        # finishes it writes it.
        if c["outcome"] not in UNFINISHED:
            fix_gate = (st.fix or {}).get("gate") or {}
            seen = fix_gate or {"ran": st.gate_ran, "exit": st.gate_exit, "timed_out": st.gate_timed_out}
            append(pipeline_verdict(VerdictInput(
                st.task_id, c, observed_gate(seen), st.reviewer_profile, st.fix, st.a.host,
                gate_flaky=bool(st.gate_result.get("flaky") or fix_gate.get("flaky")))))
        append(record)
        _write_outcome(st, c, head)
    finally:
        _end_run(st, c)
    return c

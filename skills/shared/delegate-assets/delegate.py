#!/usr/bin/env python3
"""delegate.py — run an external executor on a task card and keep the audit trail.

Requires Python 3.9 or later on macOS or Linux.

Subcommands:
  run       launch one executor (opencode/DeepSeek, codex, or agy) on a card, headless,
            with a hard timeout; capture output; append a `run` record with measured facts.
  pipeline  run executor, auto-commit if uncommitted, run host gate, run review,
            and output summary in one call.
  record    append what only the orchestrator knows (host gate, review, rework) to the
            same task id.
  report    summarise the log (per executor/model: gate pass rate, review findings, time).
  status    print active/paused, running slots, and recent provider limits with reset times.
  pause     pause all runner executions across the machine.
  resume    resume runner executions.
  kill      kill running executor process group for a given task id.
  peak      say whether now is inside the DeepSeek peak window.
  review-pending  list the pipelines whose review could not run for lack of
            quota or a free slot, or finish one (--id).
  route     print the executor route and the review routes for a role, with the
            profiles that can run now first and the limits still in force.
  profiles  list configured profiles and whether each executor CLI is available.
  remote-clean  remove a remote task checkout, its kept copies and run files (with --host).

The log is one JSONL file shared by every project and agent on this machine:
  ${ATOMIC_SKILLS_HOME:-~/.atomic-skills}/delegate/runs.jsonl
Records are append-only. Values are enums, never free text, so the log can be audited.
"""
import argparse, dataclasses, datetime as dt, errno, fcntl, getpass, hashlib, json, os, re, shlex, shutil, signal, socket, subprocess, sys, time, tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Optional, TypedDict

from delegate_lib.access import (
    AccessRequest, AccessContext, _claude_access, _strict_access, _strict_codex_access,
    _strict_opencode_access, _strict_agy_access, _policy_access, _policy_codex_access,
    _policy_opencode_access, _policy_agy_access, flatten_git_global, guard_argv, BuildRequest,
    _access_context, access_policy, build_argv,
)
from delegate_lib.availability import (
    availability, cmd_route, run_output_paths, parse_reset, cooldown_s, run_end, agy_pool,
    limit_key, agy_claude_model, parse_utc, agy_quota, provider_limits, quota_summary, usable,
    order_route, review_warning, executor_route,
)
from delegate_lib.checkpoint import (
    output_tail, CheckpointSpec, write_checkpoint, find_resume,
)
from delegate_lib.config import (
    HOME, LOG, RUNNING, RUNNING_REMOTE, REMOTE_ACTIVE_FALLBACK_S, PAUSED, PENDING, NO_CAPACITY,
    DEFAULT_PEAK_WINDOWS, CODEX_MODEL, FLASH_MODEL, MUSE_MODEL, OPENCODE_MODELS,
    OPENCODE_FAMILIES, TRAINS_ON_REQUESTS, OPENCODE_MODEL, LIMIT_RE, AGY_DENIED_RE,
    CLAUDE_MODEL, CLAUDE_REVIEW, CLAUDE_LIMIT_RE, RESET_ZONE_RE, MODELS, AGY_POOLS,
    AGY_POOL_PREFIXES, AGY_BUCKET_POOLS, AGY_QUOTA_TIMEOUT_S, AGY_OPUS_MAX_INPUT_BYTES,
    OVER_MODEL_CAP, EXECUTOR_FLAGS, MAX_REVIEW_INPUT_BYTES, REMOTE_BASE_DEFAULT,
    REMOTE_POLICY_ROOT, REMOTE_BASE_PLACEHOLDER, REMOTE_RESULT_PREFIX, MAX_ARG_BYTES,
    ARGV_PROMPT_EXECUTORS, FORBIDDEN_ARGV_FLAGS, ORPHAN_GRACE_S, ORPHAN_POLL_S,
    ORPHAN_POLL_WINDOW_S, ORPHAN_POLL_SLOW_S, ORPHAN_PS_TIMEOUT_S, PR_SET_CHILD_SUBREAPER,
    PR_GET_CHILD_SUBREAPER, ORPHAN_SAMPLE, ORPHAN_SAMPLE_CHARS, DEFAULT_TIMEOUT_S,
    DEFAULT_IDLE_TIMEOUT_S, MIN_TIMEOUT_S, RESUME_TAIL_LINES, CHECKPOINT_SUFFIX, STOP_REASONS,
    RUN_OUTPUT_SUFFIXES, ALIASES, REVIEW_PROFILES, FLASH_PROFILES, FAMILIES, FAMILIES_TEXT,
    REMOVED_PROFILES, REMOVED_PROFILE_MESSAGE, EXECUTOR_ROUTES, OPEN_DESIGN_ROUTE,
    PEAK_EXECUTOR, REVIEW_ROUTES, RESET_AT_RE, RESET_AT_DATE_RE, MONTHS, RESET_IN_RE,
    DEFAULT_COOLDOWN_S, LIMIT_CLEARED_BY, ROLES, GATE, DELIVERED, DEFAULT_MAX_SLOTS,
    ATTRIBUTION, MILESTONE_RE, REPO_PART_RE, AGY_GIT_GLOBAL_LIMIT, CLAUDE_LOGIN_RE,
    REMOTE_INTEGRATION_IDS, REMOTE_RUN_MARKER, REMOTE_WORK_MARKER, RESUME_SECTION,
    EXECUTOR_SENTENCE, REVIEWER_SENTENCE, REVIEW_RETRY, MAJOR_VERDICT_RE, NOT_CLOSED,
    PROGRESS_POLL_S,
)
from delegate_lib.core import (
    now, parse_peak_windows, in_peak, local_machine, milestone_arg, repo_from_url,
    common_dir_path, repo_identity, set_attribution, append, git, git_bytes, tree_snapshot,
    find_optional, find, is_within, unique_paths, git_common_dir, usage_error,
)
from delegate_lib.failures import (
    check_claude_login, has_provider_limit, claude_login_help, claude_login,
    claude_login_problem, child_environment, claude_login_missing, agy_denied_permission,
    FailureInput,
)
from delegate_lib.local_run import (
    _publish_slot, _acquire_and_wait, _cleanup_local_run, _checkpoint_stopped_run,
)
from delegate_lib.model_policy import (
    check_model_allowed, check_review_family, check_claude_review, check_agy_claude,
    claude_last,
)
from delegate_lib.process import (
    group_alive, child_exited, ParentGone, Stalled, duration_arg, ProgressWatch, wait_for_exit,
    terminate_process, stop_process, ProcessTracker,
)
from delegate_lib.prompts import (
    fenced, read_attachment, diff_exclude_arg, compose_prompt,
)
from delegate_lib.remote_protocol import (
    RemoteError, remote_runner_cmd, remote_cli, remote_doctor, remote_checks,
    remote_integration_id, remote_ready, remoteify, remote_access_policy, resolve_remote_access,
    safe_remote_name, remote_task_dir, remote_base_rel, remote_delegate_ref, _shell_remote_var,
    remote_exec_script, RemoteDriverScript, _driver_header, _driver_run_id, _driver_checkout,
    _driver_execute, remote_driver_script, remote_run_marker, remote_work_marker, remote_kill,
    remote_stop, _kill_limit, _remote_record_failure, _copy_result, cmd_remote_clean,
)
from delegate_lib.remote_run import (
    RemoteRunRequest, MergeOutcome, RemoteOutcome, RemoteRun, _discover_remote_id,
    _stop_remote_process, _prepare_remote, _stage_remote_payload, _sync_remote_payload,
    _start_remote_process, _send_remote, _read_remote_outcome, _remote_kept_record,
    _remote_early_stop, _read_remote_meta, _pull_remote_result, _merge_remote_result,
    _remote_commit_error, _cleanup_remote_run, _terminate_remote_process, _cleanup_remote_local,
    _cleanup_temp,
)
from delegate_lib.run_setup import (
    RunOptions, RunIdentity, PromptSetup, RunSetup, LocalRun, LocalOutcome,
    _resolve_run_identity, _prepare_run_paths, _record_input_failure, _prepare_local_run,
)
from delegate_lib.severity_data import (
    TOTAL_RE, FINDINGS_RE, FINDING_LINE_RE, FINDING_ID_RE, ANOTHER_FINDING, A_QUOTE,
    SeverityRow, SeverityRubric, SEVERITY_RUBRIC, COUNTED, ANSWER_RE, QUOTE_MARKS,
)
from delegate_lib.slots import (
    get_max_slots, is_pid_alive, process_identity, slot_owned, runner_gone, record_lost_runner,
    remote_active_state, RemoteActiveSpec, new_remote_active, PausedError, SlotTimeoutError,
    exception_reason, check_paused, is_paused, SlotLock, _clean_stale_slots,
    _clean_stale_remote, get_active_remote, publish_remote_active, remove_remote_active,
    _get_active_slots, clean_stale_slots, get_active_slots, RemoteActiveLock,
)


def claude_limit(stdout):
    """Claude Code reports a session limit on stdout with exit code 0, and an
    exhausted balance on stdout with exit code 1."""
    try:
        text = stdout.read_text(errors="replace")
    except OSError:
        return False
    # A finished review that quotes the banner is a review, not a limit.
    return bool(CLAUDE_LIMIT_RE.search(text[:2048])) and not review_complete(text)


def review_complete(text):
    """A review answer is complete when it has its closing line (see parse_review)."""
    return parse_review(text)["complete"]


def review_severity_fields(review_output):
    """What a finished review run records: who chose the severities, the counts
    the runner computed, each finding with its answers, and whether the
    reviewer's own closing number agreed with its lines."""
    review = parse_review(Path(review_output).read_text(errors="replace"))
    fields = {"severity_source": review["severity_source"], "severity_counts": review["counts"],
              "findings": review["findings"], "findings_mismatch": review["findings_mismatch"]}
    if review["findings_mismatch"]:
        fields["findings_claimed"] = review["findings_claimed"]
    return fields


def classify_failure(input):
    if input.timed_out:
        return "timeout"
    if input.code != 0 and has_provider_limit(input.stdout, input.stderr):
        return "provider_limit"
    if input.executor == "claude" and claude_limit(input.stdout):
        return "provider_limit"
    if input.review_wrote:
        return "review_wrote"
    if input.code != 0:
        return "error"
    if input.review_output is not None:
        try:
            review_text = input.review_output.read_text(errors="replace")
        except FileNotFoundError:
            review_text = ""
        if not review_text.strip():
            # Antigravity in print mode denies a tool it cannot ask about and
            # loses the whole answer: that is the cause, not an empty review.
            if input.executor == "agy" and agy_denied_permission(input.stderr):
                return "permission_denied"
            return "empty_output"
        if not review_complete(review_text):
            return "incomplete_review"
    return "none"


def severity_rubric_path():
    """severity-rubric.md beside this file, in the repository and in an install."""
    return Path(__file__).resolve().parent / "severity-rubric.md"


def read_severity_rubric():
    """The rubric every review prompt ends with; a review is refused without it."""
    path = severity_rubric_path()
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        usage_error(f"the severity rubric is missing: {path}; a review needs it beside "
                    "delegate.py (reinstall atomic-skills)")
    except (OSError, UnicodeError) as exc:
        usage_error(f"cannot read the severity rubric {path}: {exc}")
    if not text.strip():
        usage_error(f"the severity rubric is empty: {path}")
    return text if text.endswith("\n") else text + "\n"


# remote-runner's catalogue ids are not the executor binary names: Antigravity
# is installed as `agy` but its integration id (and every check id) is
# `antigravity`.


def execute_remote_run(request):
    """Run remotely and always leave a record, even for an unhandled error.

    The run is listed in RUNNING_REMOTE from here until this function returns
    or raises, whatever the path. It takes no local slot.
    """
    (task_id, task, role, executor, model, family, profile, cwd, project, out_path,
     card_content, input_sizes, pending, timeout, wait_s, attempt, confirmed, allow_peak,
     diff_range, attachments, access_mode, host, prompt, stdout, stderr, last_msg) = (
        request.task_id, request.task, request.role, request.executor, request.model,
        request.family, request.profile, request.cwd, request.project, request.out_path,
        request.card_content, request.input_sizes, request.pending, request.timeout,
        request.wait_s, request.attempt, request.confirmed, request.allow_peak,
        request.diff_range, request.attachments, request.access_mode, request.host,
        request.prompt, request.stdout, request.stderr, request.last_msg)
    # Checks, sync and pull are each bounded by the timeout plus two minutes.
    active_file, active = new_remote_active(RemoteActiveSpec(
        executor, task_id, project, profile, role, host,
        wait_s + 3 * (timeout + 120) + 600))
    pending["active_token"] = active["token"]
    try:
        publish_remote_active(active_file, active)
        try:
            return _execute_remote_run(request)
        except (KeyboardInterrupt, SystemExit):
            raise
        except BaseException as exc:
            if "completed" in pending:
                raise
            return _remote_record_failure(
                pending, "remote_error", f"remote run failed: {exception_reason(exc)}",
                host=host)
    finally:
        remove_remote_active(active_file)


def _execute_remote_run(request):
    """Run the executor on a remote host through the remote-runner CLI.

    Code is shipped as a git bundle inside a dedicated staging repository that
    holds no worktree files and is fetched into a per-task checkout. Results
    return as a git bundle written in the remote staging directory and pulled
    back before a local fast-forward fetch.
    """
    run = _prepare_remote(request)
    if isinstance(run, dict):
        return run
    if not _send_remote(run):
        return run.result
    _read_remote_outcome(run)
    return _remote_result(run)


def _remote_failure(run, meta, merge, review_wrote, commit_failed):
    """Pick the record's failure from the facts of the returned run."""
    request = run.request
    if run.orphan_failure:
        return run.orphan_failure
    if run.timed_out:
        return "timeout"
    if merge.diverged:
        return "diverged"
    if merge.fetch_error:
        return "remote_error"
    if review_wrote:
        return "review_wrote"
    if commit_failed:
        return "remote_error"
    review_output = None
    if request.role == "review":
        review_output = request.last_msg if request.executor == "codex" else request.stdout
    return classify_failure(FailureInput(
        False, int(meta.get("exit") or 0), request.stdout, request.stderr,
        review_wrote, review_output, request.executor))


def _remote_outcome(run, meta):
    """Copy the result files, merge the bundle and classify what the run produced."""
    request = run.request
    received = meta.get("received") or run.sent
    remote_dirty = meta.get("dirty") == "1"
    commit_failed, commit_error = _remote_commit_error(run, meta)
    _copy_result(run.local_res / "stdout", request.stdout)
    _copy_result(run.local_res / "stderr", request.stderr)
    if request.executor == "codex":
        _copy_result(run.local_res / "last.md", request.last_msg)
    review_wrote = request.role == "review" and (remote_dirty or received != run.sent)
    merge = _merge_remote_result(run, meta)
    run.fetch_s = time.monotonic() - run.fetch_t0
    # The pulled result directory lives in the synced staging repository;
    # remove it before snapshotting, or it would look like executor dirt.
    _cleanup_remote_local(run.staging)
    snap1 = tree_snapshot(request.cwd)
    head1 = snap1[0]
    review_output = None
    if request.role == "review":
        review_output = request.last_msg if request.executor == "codex" else request.stdout
    commits = git(request.cwd, "rev-list", "--count", f"{run.sent}..{head1}") if run.sent and head1 else ""
    files = git(request.cwd, "diff", "--name-only", f"{run.sent}..{head1}") if run.sent and head1 else ""
    return RemoteOutcome(
        received, int(meta.get("exit") or 0), remote_dirty, commit_failed, commit_error,
        review_wrote, merge,
        _remote_failure(run, meta, merge, review_wrote, commit_failed),
        head1, bool(snap1[1]), bool(remote_dirty and request.role != "review"),
        commits, files, review_output)


def _remote_run_record(run, meta, outcome):
    """Build the run record of a pulled remote run, in the log's key order."""
    request = run.request
    remote_base = meta.get("remote_base") or run.default_base
    access = resolve_remote_access(run.policy["access"], remote_base)
    access.setdefault("limits", []).append(
        "leftover-process cleanup on the host is only what remote-runner kill guarantees")
    if run.kill_result in ("failed", "no_id"):
        access.setdefault("limits", []).append(
            f"remote-runner kill did not confirm a stop ({run.kill_result}); "
            f"check `remote-runner runs --host {request.host}` on the host")
    rec = {
        "kind": "run", "id": request.task_id, "project": request.project,
        "task": request.task, "role": request.role, "executor": request.executor,
        "model": request.model, "family": request.family,
        "user_confirmed": bool(request.confirmed), "started": run.started,
        "duration_s": round(run.run_s), "exit_code": outcome.remote_exit,
        "timed_out": run.timed_out, "completed": now().isoformat(timespec="microseconds"),
        "wait_s": round(run.run_s if run.remote_code == 74 else 0, 3),
        "failure": outcome.failure, "peak": run.peak, "base": run.sent[:10],
        "head": outcome.head1[:10],
        "commits": int(outcome.commits) if outcome.commits.isdigit() else 0,
        "files_changed": len([f for f in outcome.files.splitlines() if f]),
        "dirty_before": False, "dirty_after": outcome.dirty_after,
        "uncommitted": outcome.uncommitted,
        "card": str(Path(request.pending["card"]).resolve()), "stdout": str(request.stdout),
        "stderr": str(request.stderr), "attempt": request.attempt, "prompt": str(request.prompt),
        "access": access, "host": request.host, "remote_dir": remote_base,
        "sync": {"sent": run.sent, "received": outcome.received},
        "orphans": {"found": 0, "killed": 0, "sample": []},
        "send_s": round(run.send_s, 3), "run_s": round(run.run_s, 3),
        "fetch_s": round(run.fetch_s, 3), **request.input_sizes,
    }
    if request.pending.get("active_token"):
        rec["active_token"] = request.pending["active_token"]
    if outcome.failure == "permission_denied":
        rec["denied_permission"] = agy_denied_permission(request.stderr)
    if outcome.merge.fetch_error:
        rec["remote_error"] = outcome.merge.fetch_error
    elif outcome.commit_error:
        rec["remote_error"] = outcome.commit_error
    elif outcome.merge.diverged_reason:
        rec["remote_error"] = outcome.merge.diverged_reason
    if run.kill_result:
        rec["remote_kill"] = run.kill_result
    if outcome.merge.diverged and outcome.merge.fetched_ref:
        rec["remote_ref"] = outcome.merge.fetched_ref
    if outcome.failure != "none":
        kept = _remote_kept_record(
            run, {"ref": outcome.merge.fetched_ref}
            if outcome.merge.diverged and outcome.merge.fetched_ref else None)
        if kept:
            rec["remote_work_kept"] = kept
    if request.executor == "codex":
        rec["last_message"] = str(request.last_msg)
    if request.role == "review" and outcome.failure == "none":
        rec.update(review_severity_fields(outcome.review_output))
    return rec


def _remote_result(run):
    """Pull the result, merge it and append the record; every exit cleans up."""
    try:
        early = _remote_early_stop(run)
        if early is not None:
            return early
        if not _pull_remote_result(run):
            return run.result
        outcome = _remote_outcome(run, run.meta or {})
        rec = _remote_run_record(run, run.meta or {}, outcome)
        append(rec)
        if run.interrupted_exc is not None:
            raise run.interrupted_exc
        return rec
    finally:
        _cleanup_remote_run(run)


def _prepare_prompt(task_id, role, options, identity):
    """Compose the card prompt, attach the review rubric or resume note, and check its size."""
    cwd = str(Path(options.cwd).resolve())
    if (role == "review" and EXECUTOR_FLAGS.get(identity.executor, {}).get("requires_review_diff")
            and not options.diff_range):
        usage_error(f"{identity.executor} review requires --diff-range; the runner attaches the exact diff")
    card_content, input_sizes, input_failure = compose_prompt(
        options.card, options.attachments, options.diff_range, cwd, options.diff_exclude)
    if role == "review" and not options.diff_range and "{{DIFF_RANGE}}" in Path(options.card).read_text(encoding="utf-8"):
        usage_error("review card contains {{DIFF_RANGE}} but no --diff-range was given; "
                    "pass --diff-range <base>...<head>")
    if role == "review":
        # The reviewer answers the rubric's questions; the runner computes the severity.
        card_content += "\n" + read_severity_rubric()
        input_sizes["prompt_bytes"] = len(card_content.encode("utf-8"))
    top = git(cwd, "rev-parse", "--show-toplevel") or cwd
    project = options.project or Path(top).name
    resumed_from = None
    attempt = options.attempt
    if options.resume:
        previous, problem = find_resume(task_id, project)
        if problem:
            usage_error(problem)
        card_content += RESUME_SECTION + fenced(previous["text"])
        input_sizes["prompt_bytes"] = len(card_content.encode("utf-8"))
        input_sizes["resume_note"] = previous["path"]
        resumed_from = previous["completed"]
        attempt = max(attempt, previous["attempt"] + 1)
    size_failure = "review_input_too_large" if role == "review" else "input_too_large"
    too_large = None
    if input_sizes["prompt_bytes"] > MAX_REVIEW_INPUT_BYTES:
        input_failure, too_large = size_failure, f"the {MAX_REVIEW_INPUT_BYTES} bytes a review input may have"
    elif identity.executor in ARGV_PROMPT_EXECUTORS and input_sizes["prompt_bytes"] >= MAX_ARG_BYTES:
        # OpenCode takes the prompt as one argv element and would fail with
        # E2BIG at or above the kernel limit; it has no stdin prompt.
        input_failure, too_large = size_failure, f"the {MAX_ARG_BYTES} bytes OpenCode takes"
    elif (not input_failure and role == "review" and identity.executor == "agy"
          and str(identity.model).startswith("claude-opus")
          and input_sizes["prompt_bytes"] > AGY_OPUS_MAX_INPUT_BYTES):
        input_failure = OVER_MODEL_CAP
    return PromptSetup(task_id, cwd, project, card_content, input_sizes, input_failure,
                       too_large, resumed_from, attempt)


def _dispatch_remote(task, role, setup):
    """Hand a prepared run to the remote path."""
    options = setup.options
    identity = setup.identity
    return execute_remote_run(RemoteRunRequest(
        setup.task_id, task, role, identity.executor, identity.model, identity.family,
        identity.profile, setup.cwd, setup.project, setup.out_path, setup.card_content,
        setup.input_sizes, setup.pending, options.timeout, options.wait_s, setup.attempt,
        options.confirmed, options.allow_peak, options.diff_range, options.attachments,
        options.access_mode, options.host, setup.prompt, setup.stdout, setup.stderr,
        setup.last_msg))


def _run_local_executor(task, role, setup):
    """Acquire a slot, run the executor locally and turn every stop into a record."""
    run = _prepare_local_run(setup)
    try:
        _acquire_and_wait(run)
    except ParentGone:
        setup.pending.update(failure="orphaned", wait_s=round(time.monotonic() - run.queued_at, 3),
                             completed=now().isoformat(timespec="microseconds"))
        run.pending_return = True
    except SlotTimeoutError as exc:
        setup.pending.update(failure="slot_timeout", wait_s=round(time.monotonic() - run.queued_at, 3),
                             completed=now().isoformat(timespec="microseconds"))
        run.pending_return = True
        run.pending_error = exc
        exc.record = setup.pending
    except (KeyboardInterrupt, SystemExit) as exc:
        if run.p is None:
            raise
        run.orphan_failure = "interrupted"
        run.interrupted_exc = exc
    finally:
        _cleanup_local_run(run)
    if run.pending_return:
        append(setup.pending)
        if run.pending_error is not None:
            raise run.pending_error
        return setup.pending
    return _complete_local_run(task, role, run)


def _local_outcome(run, role, snap1):
    """Classify the finished local run from the tree before and after it."""
    setup = run.setup
    head1 = snap1[0]
    review_wrote = role == "review" and snap1 != run.snap0
    review_output = ((setup.last_msg if setup.identity.executor == "codex" else setup.stdout)
                     if role == "review" else None)
    failure = run.orphan_failure or ("stalled" if run.stalled else classify_failure(
        FailureInput(run.timed_out, run.p.returncode, setup.stdout, setup.stderr, review_wrote,
                     review_output, setup.identity.executor)))
    commits = (git(setup.cwd, "rev-list", "--count", f"{run.head0}..{head1}")
               if run.head0 and head1 else "")
    files = (git(setup.cwd, "diff", "--name-only", f"{run.head0}..{head1}")
             if run.head0 and head1 else "")
    return LocalOutcome(head1, bool(snap1[1]), failure,
                        role != "review" and head1 == run.head0 and snap1 != run.snap0,
                        commits, files)


def _local_run_record(task, role, run, outcome):
    """Build the run record of a finished local run, in the log's key order."""
    setup, identity, options = run.setup, run.setup.identity, run.setup.options
    rec = {
        "kind": "run", "id": setup.task_id, "project": setup.project,
        "task": task, "role": role, "executor": identity.executor, "model": identity.model,
        "family": identity.family, "user_confirmed": bool(options.confirmed),
        "started": run.started, "duration_s": round(time.monotonic() - run.t0),
        "exit_code": run.p.returncode, "timed_out": run.timed_out,
        "completed": now().isoformat(timespec="microseconds"),
        "wait_s": round(run.wait_duration_s, 3), "failure": outcome.failure,
        "peak": run.peak, "base": run.head0[:10], "head": outcome.head1[:10],
        "commits": int(outcome.commits) if outcome.commits.isdigit() else 0,
        "files_changed": len([f for f in outcome.files.splitlines() if f]),
        "dirty_before": run.dirty_before, "dirty_after": outcome.dirty_after,
        "uncommitted": outcome.uncommitted,
        "card": str(Path(options.card).resolve()), "stdout": str(setup.stdout),
        "stderr": str(setup.stderr), "attempt": setup.attempt, "prompt": str(setup.prompt),
        "access": setup.policy["access"], **setup.input_sizes,
        "orphans": setup.pending["orphans"],
    }
    if identity.executor == "codex":
        rec["last_message"] = str(setup.last_msg)
    if role == "review" and outcome.failure == "none":
        review_output = (setup.last_msg if identity.executor == "codex" else setup.stdout)
        rec.update(review_severity_fields(review_output))
    if run.agy_log is not None:
        rec["agy_log"] = str(run.agy_log)
    if outcome.failure == "permission_denied":
        rec["denied_permission"] = agy_denied_permission(setup.stderr)
    if identity.executor == "claude":
        rec["fallback_reviewer"] = True
        rec["author_family"] = options.author_family
        if rec["failure"] == "error" and claude_login_missing(setup.stdout):
            rec["hint"] = claude_login_help("Claude Code refused the local login")
            print(f"delegate: {rec['hint']}", file=sys.stderr)
    if run.stalled:
        rec["idle_s"] = round(run.progress.idle_s())
    if options.resume:
        rec["resumed_from"] = setup.resumed_from
    return rec


def _complete_local_run(task, role, run):
    """Write the record of a finished local run and keep the signal exit semantics."""
    checkpoint = _checkpoint_stopped_run(role, run)
    outcome = _local_outcome(run, role, tree_snapshot(run.setup.cwd))
    rec = _local_run_record(task, role, run, outcome)
    if checkpoint is not None:
        rec["checkpoint"] = checkpoint
    append(rec)
    if run.interrupted_exc is not None:
        # The record and slot cleanup are complete; keep the runner's normal
        # signal exit semantics.
        raise run.interrupted_exc
    return rec


def execute_run(task_id, task, role, options=None, **fields):
    """Run one executor and append its audit record; keyword fields build the options."""
    if options is None:
        options = RunOptions(**fields)
    elif fields:
        raise TypeError("execute_run takes RunOptions or keyword fields, not both")
    check_paused()
    identity = _resolve_run_identity(role, options)
    prompt = _prepare_prompt(task_id, role, options, identity)
    setup = _prepare_run_paths(task, role, options, identity, prompt)
    if setup.input_failure:
        return _record_input_failure(setup)
    if options.host:
        return _dispatch_remote(task, role, setup)
    return _run_local_executor(task, role, setup)


def cmd_run(a):
    if (a.profile == CLAUDE_REVIEW and a.role == "review" and a.allow_claude_review and not a.host
            and a.author_family not in (None, "anthropic")):
        check_claude_login()
    set_attribution(a.cwd, a.milestone)
    rec = execute_run(
        task_id=a.id, task=a.task, role=a.role, profile=a.profile,
        executor=a.executor, model=a.model, cwd=a.cwd, card=a.card,
        out=a.out, project=a.project, timeout=a.timeout,
        wait_s=getattr(a, "wait", 3600), attempt=a.attempt,
        confirmed=a.confirmed, allow_peak=a.allow_peak, diff_range=a.diff_range, attachments=a.attach,
        access_mode=a.access, host=a.host, idle_timeout=a.idle_timeout, resume=a.resume,
        allow_claude_review=a.allow_claude_review, author_family=a.author_family,
        diff_exclude=a.diff_exclude,
    )
    print(json.dumps(rec, ensure_ascii=False, indent=1))
    sys.exit(0 if rec["failure"] == "none" else 1)


def review_findings(review_file):
    """The runner's reading of a reviewer's answer file (see parse_review)."""
    return parse_review(Path(review_file).read_text(errors="replace"))


def review_summary(review, review_file, lines, closing=None, reserve=0):
    """Append a review to the summary `lines`: how the severities were found,
    the unclassified and mismatch notes, the finding lines (at most 59 summary
    lines in all, less `reserve` kept for what follows) and last `closing`, by
    default the TOTAL line the runner computed, which is the one every later
    step reads."""
    if review["severity_source"] == "reviewer":
        lines.append("- severity: chosen by the reviewer (old review format), counted from its finding lines")
    else:
        lines.append("- severity: computed by the runner from the answers to severity-rubric.md")
    unclassified = review["counts"]["unclassified"]
    if unclassified:
        lines.append(f"- unclassified findings: {unclassified}, counted as medium (an answer outside "
                     f"the rubric's words, or missing); full review: {review_file}")
    if review["findings_mismatch"]:
        claimed = review["findings_claimed"]
        said = (f"FINDINGS {claimed}" if isinstance(claimed, int) else
                "major={major} medium={medium} minor={minor}".format(**claimed))
        lines.append(f"- findings mismatch: the reviewer wrote {said}, its {len(review['findings'])} "
                     f"finding lines give the TOTAL below; full review: {review_file}")
    finding_lines = review["summary_lines"]
    budget = max(0, 59 - len(lines) - 2 - reserve)  # TOTAL and explicit overflow link
    lines.extend(finding_lines[:budget])
    if len(finding_lines) > budget:
        lines.append(f"- {len(finding_lines) - budget} findings omitted; full review: {review_file}")
    lines.append(review["total_line"] if closing is None else closing)


def review_pipeline_fields(review):
    """The computed counts a pipeline record carries for a finished review."""
    return {"severity_source": review["severity_source"],
            "findings_unclassified": review["counts"]["unclassified"],
            "findings_mismatch": review["findings_mismatch"]}


def compute_severity(answers, table=None):
    """The class of one finding from its six answers, by the first matching
    row of SEVERITY_RUBRIC["table"]: major, medium, minor, pre-existing or
    merged; None when no row matches. The answers are not checked here
    (answer_problems does that): dup and card match as "another finding" and
    "a quote" for any value other than "none"."""
    table = SEVERITY_RUBRIC["table"] if table is None else table
    seen = dict(answers)
    for key, any_value in (("dup", ANOTHER_FINDING), ("card", A_QUOTE)):
        if key in seen and seen[key] != "none":
            seen[key] = any_value
    for i, row in enumerate(table):
        if all(seen.get(key) in values for key, values in row["when"].items()):
            if "lowers" in row:
                below = compute_severity(answers, table[i + 1:])
                return row["result"] if below == row["lowers"] else below
            return row["result"]
    return None


def answer_problems(answers):
    """Why a finding's answers cannot be classified: a missing answer, a word
    outside the rubric's list (compared exactly, never guessed), a dup that is
    neither "none" nor a finding id, or a reach that does not fit the kind.
    Whether a dup merges is decided over the whole answer (classify_findings)."""
    words = SEVERITY_RUBRIC["answers"]
    problems = []
    for key, allowed in words.items():
        if key not in answers:
            problems.append(f"{key} is missing")
            continue
        value = answers[key]
        if key == "dup":
            ok = value == "none" or bool(FINDING_ID_RE.fullmatch(value))
        elif key == "card":
            ok = value == "none" or (value.lower() != "none" and any(ch.isalnum() for ch in value))
        else:
            ok = value in allowed
        if not ok:
            problems.append(f"{key}={value} is not an allowed answer")
    kind, reach = answers.get("kind"), answers.get("reach")
    if kind in words["kind"] and reach in words["reach"]:
        if kind in SEVERITY_RUBRIC["reach_kinds"] and reach == "-":
            problems.append(f"kind={kind} needs reach " + ", ".join(w for w in words["reach"] if w != "-"))
        elif kind not in SEVERITY_RUBRIC["reach_kinds"] and reach != "-":
            problems.append(f"kind={kind} takes reach=-")
    return problems


def card_answer(value):
    """A card answer without its quote marks; an empty quote is "none"."""
    value = value.strip()
    closer = QUOTE_MARKS.get(value[:1])
    if closer and len(value) > 1 and value.endswith(closer):
        value = value[1:-1].strip()
    return "none" if value in ("", "none") else value


def answers_summary(answers, dup_not_merged=None):
    """The answers of a finding in the summary: the ones that are not the
    default, then kind, reach and proof."""
    bits = []
    for key, default in (("origin", "diff"), ("dup", "none"), ("card", "none")):
        if key in answers and answers[key] != default:
            if key == "card":
                bits.append(f'card="{answers[key]}"')
            elif key == "dup" and dup_not_merged:
                bits.append(f"dup={answers[key]} (not merged: {dup_not_merged})")
            else:
                bits.append(f"{key}={answers[key]}")
    bits += [f"{key}={answers[key]}" for key in ("kind", "reach", "proof") if key in answers]
    return " ".join(bits)


def read_answers(parts):
    """(file:line, answers, what is wrong) of a finding line in the rubric's format:
    `F01 | file:line | origin=… | dup=… | card=… | kind=… | reach=… | proof=… | what | proof`."""
    i, location = 0, ""
    if parts and not ANSWER_RE.match(parts[0]):
        location, i = parts[0], 1
    answers = {}
    while i < len(parts):
        match = ANSWER_RE.match(parts[i])
        if not match or match.group(1) in answers:
            break
        key, value = match.group(1), match.group(2).strip()
        i += 1
        if key == "card":
            # A quote may hold a "|": it runs to its closing mark.
            closer = QUOTE_MARKS.get(value[:1])
            while (closer and not (len(value) > 1 and value.endswith(closer))
                   and i < len(parts) and not ANSWER_RE.match(parts[i])):
                value += " | " + parts[i]
                i += 1
            value = card_answer(value)
        answers[key] = value
    return location, answers, parts[i] if i < len(parts) else ""


def finding_dup_target(findings, i):
    """The finding id this finding's dup points to, or None."""
    dup = findings[i]["answers"].get("dup", "none")
    return dup if dup != "none" and FINDING_ID_RE.fullmatch(dup) else None


def finding_dup_circular(findings, first, i):
    """Whether this finding's dup chain goes round and names it again."""
    seen, dup = set(), finding_dup_target(findings, i)
    while dup in first and dup not in seen:
        if dup == findings[i]["id"]:
            return True
        seen.add(dup)
        dup = finding_dup_target(findings, first[dup])
    return False


def finding_dup_reason(findings, first, i):
    """Why this finding's dup merges nothing, or None when it does merge."""
    dup = finding_dup_target(findings, i)
    if dup is None:
        return None
    if dup == findings[i]["id"]:
        return "names itself"
    if dup not in first:
        return "no such finding"
    if finding_dup_circular(findings, first, i):
        return "circular"
    if classify_finding(findings, first, first[dup]) == "merged":
        return f"{dup} is merged itself"
    return None


def classify_finding(findings, first, i):
    """Set the severity and problems of one finding, and return the severity."""
    finding = findings[i]
    if "severity" in finding:
        return finding["severity"]
    finding["severity"] = "unclassified"  # never merged into while it is being decided
    answers, problems, dup = finding["answers"], answer_problems(finding["answers"]), finding_dup_target(findings, i)
    if not problems and dup is not None:
        reason = finding_dup_reason(findings, first, i)
        if reason:
            answers = dict(answers, dup="none")
            finding["dup_not_merged"] = reason
    severity = None if problems else compute_severity(answers)
    if severity is None and not problems:
        problems = ["no row of the table matches these answers"]
    if problems:
        finding["problems"] = problems
    finding["severity"] = severity or "unclassified"
    return finding["severity"]


def classify_findings(findings):
    """Set "severity" (and "problems", "dup_not_merged") on each finding of a
    rubric-format answer, each a dict with "id" and "answers".

    A dup merges a finding only into another finding of the same answer that
    is not merged itself. A dup that names the finding itself, names no
    finding of the answer, goes round in a circle (F01 -> F02 -> F01) or
    points to a merged finding merges nothing: that finding is classified by
    its other answers, and its answers are kept as given."""
    first: dict = {}
    for i, finding in enumerate(findings):
        first.setdefault(finding["id"], i)
    for i in range(len(findings)):
        classify_finding(findings, first, i)


def computed_summary(finding, what):
    """The summary line of a classified finding: its severity first."""
    fields = [finding["severity"], finding["id"], finding["location"],
              answers_summary(finding["answers"], finding.get("dup_not_merged"))]
    if finding.get("problems"):
        fields.append("; ".join(finding["problems"]))
    return " | ".join(fields + [what])


def reviewer_finding(fid, parts, line):
    """(record, summary line) of an old-format line, `R01 | major | file:line | …`,
    whose severity the reviewer chose. The line is shown as written."""
    label = parts[0] if parts else ""
    severity = label.lower() if label.lower() in COUNTED else "unclassified"
    finding = {"id": fid, "location": parts[1] if len(parts) > 1 else "", "severity": severity}
    if severity == "unclassified":
        finding["problems"] = [f"severity {label or '(empty)'} is not major, medium or minor"]
    return finding, line


def parse_review(text):
    """The runner's reading of a reviewer's answer.

    An answer in the format of severity-rubric.md (a FINDINGS line, or finding
    lines that carry answers) has each severity computed from the answers:
    severity_source "computed". An old-format answer (`R01 | major | …` and a
    TOTAL line) keeps the reviewer's labels: severity_source "reviewer". Either
    way the counts come from the finding lines, never from a number the
    reviewer wrote: FINDINGS <n> or TOTAL only says the answer is complete
    (FINDINGS above 0 needs at least one finding line), and findings_mismatch
    says when it disagrees with the lines. A finding
    that cannot be classified is "unclassified" and counted as medium.
    """
    lines = text.splitlines()
    rows = []
    for line in lines:
        match = FINDING_LINE_RE.match(line)
        if match:
            parts = [part.strip() for part in match.group(2).split("|")]
            while parts and not parts[-1]:
                parts.pop()
            rows.append((match.group(1), parts, line))
    marks = [int(m.group(1)) for m in map(FINDINGS_RE.match, lines) if m]
    totals = [dict(zip(COUNTED, map(int, m.groups()))) for m in map(TOTAL_RE.match, lines) if m]
    computed = bool(marks) or any(ANSWER_RE.match(part) for _, parts, _ in rows for part in parts)
    findings, summary = [], []
    if computed:
        texts = []
        for fid, parts, _ in rows:
            location, answers, what = read_answers(parts)
            findings.append({"id": fid, "location": location, "answers": answers})
            texts.append(what)
        classify_findings(findings)
        summary = [computed_summary(finding, what) for finding, what in zip(findings, texts)]
    else:
        for fid, parts, line in rows:
            finding, summary_line = reviewer_finding(fid, parts, line)
            findings.append(finding)
            summary.append(summary_line)
    counts = dict.fromkeys(("major", "medium", "minor", "pre_existing", "merged", "unclassified"), 0)
    for finding in findings:
        counts[finding["severity"].replace("-", "_")] += 1
        if finding["severity"] == "unclassified":
            counts["medium"] += 1
    claimed: object = None
    if marks:
        claimed = marks[-1]
        mismatch = claimed != len(findings)
    elif totals:
        claimed = totals[-1]
        mismatch = claimed != {key: counts[key] for key in COUNTED}
    else:
        claimed, mismatch = None, False
    # The last FINDINGS line decides, a TOTAL line only for the old format.
    # FINDINGS above 0 with no finding line the runner can read is not a clean
    # review: it is incomplete, like an answer without its closing line.
    complete = (marks[-1] == 0 or bool(rows)) if marks else bool(totals)
    review: dict[str, object] = {
        "severity_source": "computed" if computed else "reviewer",
        "complete": complete,
        "findings": findings, "counts": counts, "findings_mismatch": mismatch,
        "summary_lines": summary,
        "total_line": "TOTAL major={major} medium={medium} minor={minor}".format(**counts),
    }
    if mismatch:
        review["findings_claimed"] = claimed
    return review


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
    return f"first back: {back[0][1]} at {back[0][0]}" if back else "no reviewer CLI was found"


def canonical_route(raw):
    route = [ALIASES.get(p.strip(), p.strip()) for p in raw.split(",") if p.strip()]
    for p in route:
        if p in REMOVED_PROFILES:
            raise ValueError(REMOVED_PROFILE_MESSAGE.format(name=p))
    if not route or any(p not in MODELS for p in route):
        raise ValueError(f"invalid route: {raw}")
    return route


# The first sentence of every card (card-template.md, review-card-template.md),
# and of the cards the runner writes itself for the fix round.
# A review attempt that ended this way never gave a usable answer: the next
# reviewer of the route takes the review.
# A follow-up review answers each major of the first review on one line:
# `MAJOR F01 fixed | what shows it` or `MAJOR F01 open | what is still wrong`.
# Why a major of the first review is still open when the follow-up review gave
# no answer for it, by how the fix round ended.


def run_gate(command, cwd, timeout, log, result):
    """Run the host gate in cwd with bash and no startup files, its output in
    `log`. `result` (ran, exit, timed_out, duration_s, log) is filled in as it
    goes, so a stop signal still leaves what happened."""
    t0 = time.monotonic()
    result.update(ran=False, exit=None, timed_out=False, duration_s=0, log=str(log))
    with open(log, "w") as gf:
        result["ran"] = True
        process = subprocess.Popen(["bash", "--noprofile", "--norc", "-p", "-c", command], cwd=cwd,
                                   stdout=gf, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            wait_for_exit(process, timeout)
        except subprocess.TimeoutExpired:
            result["timed_out"] = True
        finally:
            try:
                stop_process(process)
                result["exit"] = process.returncode
            finally:
                result["duration_s"] = round(time.monotonic() - t0)
    return result


def observed_gate(gate):
    """The gate result the runner saw: pass, fail or not_run."""
    if not gate or not gate.get("ran"):
        return "not_run"
    return "pass" if gate.get("exit") == 0 and not gate.get("timed_out") else "fail"


def runner_commit(cwd, message, log):
    """Commit everything an executor left uncommitted; raise unless the result
    is a new commit and a clean tree."""
    before = git(cwd, "rev-parse", "HEAD")
    with open(log, "w") as cf:
        for args in (("add", "-A"), ("commit", "-m", message)):
            result = subprocess.run(["git", "-C", cwd, *args], stdout=cf, stderr=subprocess.STDOUT)
            if result.returncode != 0:
                raise RuntimeError(f"commit {args[0]} failed (exit {result.returncode})")
    if git(cwd, "rev-parse", "HEAD") == before or tree_snapshot(cwd)[1]:
        raise RuntimeError("commit failed to produce a clean committed tree")


def fix_card_text(task_id, task, majors):
    """The card of the one fix round: the majors of the review and nothing else."""
    lines = [EXECUTOR_SENTENCE, "", f"# Fix {task_id}: {task}", "",
             "The review of your work found the major findings below. Fix each of them and nothing else: "
             "the review's mediums and minors are recorded for later, not for this card. The task card is "
             "attached for context and its rules still hold: work only inside this worktree, commit as you "
             "go, never push, never change remotes, never touch another worktree, and do not run "
             "`git stash`, `reset --hard`, `checkout --` or `clean`.",
             "", "## Major findings", ""]
    lines += [f"- {line}" for line in majors]
    lines += ["", "## How to work", "",
              "For a change of behaviour, write the failing test first, then the code. Run the tests of the "
              "area you touch while you work and the project's full suite once at the end.",
              "",
              "This is the only fix round. The runner runs the host gate again and one follow-up review of "
              "your fix commits; whatever is still open after that is recorded for the operator, and no "
              "other round follows.",
              "", "## Delivery", "",
              "Small commits in the repository's commit style, no co-author line. End with a report: commits "
              "(short hash and subject), what you checked and its output, and any finding you did not fix "
              "and why."]
    return "\n".join(lines) + "\n"


def followup_card_text(task_id, task, majors, next_id):
    """The card of the follow-up review: the majors of the first review, judged
    on the fix commits alone."""
    lines = [REVIEWER_SENTENCE, "", f"# Follow-up review {task_id}: {task}", "",
             "You are a reviewer in a clean context. **Do not change any file.** Stay inside the working "
             "directory you were given: do not list or read other worktrees or parent folders.",
             "",
             "The first review of this task found the major findings below. The author made one fix round, "
             "and the diff below holds only its commits. This is the last review of the task: no other fix "
             "round follows, so judge these findings and this diff only.",
             "", "## Major findings of the first review", ""]
    lines += [f"- {line}" for line in majors]
    lines += ["", "## Your answer", "",
              "1. For each finding above, one line: `MAJOR <id> fixed | <what shows it is fixed>` or "
              "`MAJOR <id> open | <what is still wrong>`. A finding the diff does not address is open.",
              f"2. Then each new problem that the fix diff itself introduces, answered with the severity "
              f"rubric at the end of this prompt and numbered from {next_id}, and the rubric's `FINDINGS <n>` "
              "line, which counts only these new findings (`FINDINGS 0` when the fix adds none). Do not "
              "repeat the findings above, and do not report what lies outside the fix diff.",
              "",
              "Prove what you can by running a command, and say which; for a change of behaviour, run the "
              "tests the fix touches before you answer."]
    return "\n".join(lines) + "\n"


def major_verdicts(text, ids):
    """Each first-review major the follow-up review answered: id -> (fixed or
    open, the reviewer's reason). An id answered both ways is open."""
    found: dict = {}
    for line in text.splitlines():
        match = MAJOR_VERDICT_RE.match(line)
        if match and match.group(1) in ids and found.get(match.group(1), ("fixed",))[0] == "fixed":
            found[match.group(1)] = (match.group(2), match.group(3).strip())
    return found


@dataclasses.dataclass
class StepRequest:
    """One run a pipeline step asks for: the arguments `run_step` receives."""
    profile: str
    role: str
    card: str
    diff_range: object = None
    attachments: object = None
    author_family: object = None


@dataclasses.dataclass
class FixRoundRequest:
    """Everything the one fix round reads besides the run record and the launcher."""

    task_id: str
    task: str
    cwd: str
    out: object
    attempt_root: object
    card: object
    route: list
    executor_profile: str
    gate: str
    gate_timeout: object
    review_route: list
    first: dict
    first_reviewer: str


@dataclasses.dataclass
class FixReview:
    """The facts of the follow-up review: what it reads and who may run it."""

    gated: tuple
    card: object
    family: str
    reviewers: list


def fix_round(fix, run_step, request):
    """The one fix round of a pipeline, opened by a computed major and never
    repeated: the majors alone go to the executor that wrote the code (then the
    rest of the approved route, on a capacity failure only), the runner commits
    what it left, the host gate runs again, and one follow-up review reads only
    the fix commits. Nothing follows it, whatever that review says. `fix` is
    filled in as the round goes, so a stop signal still leaves what was done.
    `run_step(StepRequest(profile, role, card, diff_range, attachments, author_family))`
    launches one run of the pipeline."""
    fix_card = _fix_round_start(fix, request)
    rec = _fix_route(fix, request, run_step, fix_card)
    if rec is None:
        return fix
    if _fix_commit(fix, request, rec):
        return fix
    if _fix_gate(fix, request):
        return fix
    review = _fix_review_setup(fix, request)
    _run_fix_review(fix, request, run_step, review)
    return fix


def _fix_round_start(fix, request):
    """Write the fix card and open the round on the record."""
    majors = [{"id": f["id"], "location": f["location"], "line": line}
              for f, line in zip(request.first["findings"], request.first["summary_lines"])
              if f["severity"] == "major"]
    fix.update(state="started", stage="executor", majors=majors,
               base=git(request.cwd, "rev-parse", "HEAD"))
    fix_card = request.attempt_root / "fix-card.md"
    fix_card.write_text(fix_card_text(request.task_id, request.task,
                                      [m["line"] for m in majors]), encoding="utf-8")
    fix["card"] = str(fix_card)
    return fix_card


def _fix_route(fix, request, run_step, fix_card):
    """Run the fixer route; return the record that stopped the route, or None."""
    tried = []
    for profile in dict.fromkeys([request.executor_profile, *request.route]):
        check_paused()
        rec = run_step(StepRequest(profile, "fix", str(fix_card),
                                   attachments=[request.card] if request.card else []))
        tried.append(rec)
        if rec["failure"] in ("provider_limit", "slot_timeout", "input_too_large"):
            continue
        fix.update(profile=profile, failure=rec["failure"])
        break
    else:
        fix.update(state="no_fixer", error="fix route exhausted: " + ", ".join(
            f"{r['profile']} ({r['failure']})" for r in tried))
        return None
    return rec


def _fix_commit(fix, request, rec):
    """Commit what the fix left; return True when the round stops here."""
    fix["stage"] = "commit"
    check_paused()
    snapshot = tree_snapshot(request.cwd)
    if snapshot[1] and rec["failure"] == "none":
        runner_commit(request.cwd,
                      f"{request.task_id}: fix the majors of the review "
                      "(committed by the delegate runner)",
                      request.attempt_root / "fix-commit.log")
        fix["auto_committed"] = True
        snapshot = tree_snapshot(request.cwd)
    if snapshot[1]:
        fix.update(state="fix_failed",
                   error=f"the fix run ended {rec['failure']} and left uncommitted changes")
        return True
    if snapshot[0] == fix["base"]:
        fix["state"] = "no_changes"
        if rec["failure"] != "none":
            fix["error"] = f"the fix run ended {rec['failure']}"
        return True
    fix["head"] = snapshot[0]
    if rec["failure"] != "none":
        fix["note"] = (f"the fix run ended {rec['failure']} after committing; "
                       "the gate and the follow-up review judge its commits")
    return False


def _fix_gate(fix, request):
    """Run the host gate over the fix commits; return True when the round stops."""
    fix["stage"] = "gate"
    check_paused()
    fix["gate"] = {}
    run_gate(request.gate, request.cwd, request.gate_timeout,
             request.out / f"{request.task_id}.fix-gate.log", fix["gate"])
    if fix["gate"]["exit"] != 0 or fix["gate"]["timed_out"]:
        fix.update(state="gate_failed",
                   error="gate timed out after the fix" if fix["gate"]["timed_out"]
                   else f"gate exit {fix['gate']['exit']} after the fix")
        return True
    return False


def _fix_review_setup(fix, request):
    """Write the follow-up card and choose the reviewers of the fix commits."""
    fix["stage"] = "review"
    check_paused()
    gated = tree_snapshot(request.cwd)
    numbers = [int(f["id"][1:]) for f in request.first["findings"]]
    followup = request.attempt_root / "follow-up-review-card.md"
    followup.write_text(followup_card_text(
        request.task_id, request.task, [m["line"] for m in fix["majors"]],
        f"F{max(numbers, default=0) + 1:02d}"), encoding="utf-8")
    fix["review_card"] = str(followup)
    fix_family = MODELS[fix["profile"]][2]
    # The reviewer is never of the family of either author.
    authors = {MODELS[request.executor_profile][2], fix_family}
    reviewers = [p for p in claude_last(list(dict.fromkeys(
        [request.first_reviewer, *request.review_route])))
        if MODELS[p][2] not in authors]
    return FixReview(gated, followup, fix_family, reviewers)


def _run_fix_review(fix, request, run_step, review):
    """Run the follow-up review route and fill the round's last state."""
    tried = []
    for profile in review.reviewers:
        check_paused()
        rec = run_step(StepRequest(
            profile, "review", str(review.card),
            diff_range=f"{fix['base']}...{review.gated[0]}",
            attachments=[], author_family=review.family))
        tried.append(rec)
        if tree_snapshot(request.cwd) != review.gated:
            fix.update(state="not_reviewed", error="review_wrote: tree changed after the fix gate")
            return
        if rec["failure"] in REVIEW_RETRY:
            continue
        if rec["failure"] == "none":
            review_file = rec.get("last_message") or rec["stdout"]
            text = Path(review_file).read_text(errors="replace")
            fix.update(state="reviewed", reviewer=profile, review_file=review_file,
                       review=parse_review(text),
                       verdicts=major_verdicts(text, [m["id"] for m in fix["majors"]]))
        else:
            fix.update(state="not_reviewed", error=rec["failure"])
        return
    fix.update(state="not_reviewed", error="follow-up review route exhausted: " + ", ".join(
        f"{r['profile']} ({r['failure']})" for r in tried) if tried
        else "no reviewer outside the families of the authors")


def conclude(outcome, first, fix):
    """What a pipeline leaves for the operator: its outcome after the fix round,
    the final state (clean, delivered_with_findings, gate_failed,
    review_pending, not_reviewed or not_delivered), the counts every later step
    reads, the majors still open and the mediums and minors left."""
    counts = dict.fromkeys(COUNTED, 0)
    open_majors, reviews = [], []
    if first is not None:
        counts = {key: first["counts"][key] for key in COUNTED}
        reviews.append(first)
    if fix:
        state = fix.get("state")
        verdicts = fix.get("verdicts") or {}
        for m in fix.get("majors", []):
            word, reason = verdicts.get(m["id"], (None, ""))
            if word == "fixed":
                continue
            if word == "open":
                status, said = "open", "open" + (f": {reason}" if reason else "")
            else:
                status, said = NOT_CLOSED.get(state, ("not verified", "the fix round stopped"))
                said = f"{status}: {said}" + (f" ({fix['error']})" if fix.get("error") else "")
            open_majors.append({"id": m["id"], "location": m["location"], "status": status,
                                "said": said, "line": m["line"]})
        followup = fix.get("review")
        if followup:
            reviews.append(followup)
            for f, line in zip(followup["findings"], followup["summary_lines"]):
                if f["severity"] == "major":
                    open_majors.append({"id": f["id"], "location": f["location"], "status": "new",
                                        "said": "new in the fix diff", "line": line})
            counts["medium"] += followup["counts"]["medium"]
            counts["minor"] += followup["counts"]["minor"]
        counts["major"] = len(open_majors)
        if outcome == "reviewed":
            outcome = {"gate_failed": "gate_failed", "fix_failed": "fix_failed", "paused": "paused",
                       "stopped": "fix_failed"}.get(state) or ("open_majors" if open_majors else "fixed")
    left = [f"{f['severity']} {f['id']} {f['location']}".strip() for review in reviews
            for f in review["findings"] if f["severity"] in ("medium", "minor", "unclassified")]
    if outcome in ("reviewed", "fixed", "open_majors"):
        final = "delivered_with_findings" if open_majors or counts["medium"] or counts["minor"] else "clean"
    else:
        final = {"gate_failed": "gate_failed", "review_pending": "review_pending",
                 "no_reviewer": "not_reviewed"}.get(outcome, "not_delivered")
    deviation = None
    if open_majors:
        deviation = "open majors after the fix round, for the operator: " + "; ".join(
            f"{m['id']} {m['location']} ({m['said']})" for m in open_majors)
        deviation = deviation if len(deviation) <= 600 else deviation[:599] + "…"
    return {"outcome": outcome, "final": final, "counts": counts, "open_majors": open_majors,
            "left": left, "rounds": len(reviews), "deviation": deviation}


def final_lines(c, fix):
    """The first lines of a summary: the final state, the majors still open,
    and the mediums and minors left for the batch's cleanup card."""
    final, counts = c["final"], c["counts"]
    if final == "delivered_with_findings":
        n = len(c["open_majors"])
        text = (f"delivered with findings recorded: {n} open major{'' if n == 1 else 's'}"
                + (" (for you to decide)" if n else "") + f", {counts['medium']} medium, {counts['minor']} minor")
        if fix:
            text += "; the one fix round ran and no other follows"
    elif final == "clean":
        text = ("clean: the fix round closed every major and nothing else was found" if fix
                else "clean: the review found nothing")
    elif final == "gate_failed":
        text = "gate failed after the fix round" if fix and fix.get("state") == "gate_failed" else "gate failed"
    elif final == "review_pending":
        text = "review pending: no reviewer had quota or a free slot"
    elif final == "not_reviewed":
        text = "not reviewed: no reviewer could read the work"
    else:
        text = f"not delivered ({c['outcome']})"
    lines = [f"- final: {text}"]
    for m in c["open_majors"][:10]:
        said = m["line"]
        repeated = f"major | {m['id']} | {m['location']} | "
        if said.startswith(repeated):
            said = said[len(repeated):]
        lines.append(f"- open major {m['id']} | {m['location']} | {m['said']} | {said}")
    if len(c["open_majors"]) > 10:
        lines.append(f"- {len(c['open_majors']) - 10} more open majors: see open_majors in the pipeline record")
    if c["left"]:
        left = "; ".join(c["left"])
        lines.append("- mediums and minors recorded (one cleanup card at the end of the batch): "
                     + (left if len(left) <= 300 else left[:299] + "…"))
    return lines


def fix_step_lines(fix, gate):
    """The summary lines of the fix round's steps."""
    if not fix:
        return []
    line = f"- fix round: {fix.get('profile') or 'no executor'} | {fix.get('state')}"
    for key in ("error", "note"):
        if fix.get(key):
            line += f" | {fix[key]}"
    if fix.get("card"):
        line += f" | card: {fix['card']}"
    lines = [line]
    result = fix.get("gate")
    if result and result.get("ran"):
        said = f"timed out (exit {result['exit']})" if result["timed_out"] else f"exit {result['exit']}"
        lines.append(f"- gate after the fix: `{gate}` | {said} | {result['duration_s']}s | log: {result['log']}")
    return lines


def reviews_summary(first, first_file, fix, c, lines):
    """Append the reviews to the summary: the first review's finding lines and,
    after a fix round, the follow-up review's answers and new findings. The last
    line is always the TOTAL the runner computed for what is left."""
    total = "TOTAL major={major} medium={medium} minor={minor}".format(**c["counts"])
    followup = fix.get("review") if fix else None
    if not followup:
        if first:
            review_summary(first, first_file, lines, closing=total)
        return
    majors = fix.get("majors", [])
    review_summary(first, first_file, lines, closing="- first review: " + first["total_line"],
                   reserve=5 + len(majors) + min(len(followup["findings"]), 10))
    lines.append("Follow-up review of the fix commits:")
    verdicts = fix.get("verdicts") or {}
    for m in majors:
        word, reason = verdicts.get(m["id"], ("not answered", ""))
        lines.append(f"- {m['id']}: {word}" + (f" | {reason}" if reason else ""))
    review_summary(followup, fix["review_file"], lines, closing=total)


def fix_record(fix):
    """The fix round as the pipeline record carries it."""
    gate = fix.get("gate") or {}
    review = fix.get("review")
    rec = {"profile": fix.get("profile"), "state": fix.get("state"), "failure": fix.get("failure"),
           "base": fix.get("base"), "head": fix.get("head"), "auto_committed": fix.get("auto_committed", False),
           "card": fix.get("card"), "gate_exit": gate.get("exit"), "gate_timed_out": gate.get("timed_out", False),
           "gate_duration_s": gate.get("duration_s", 0), "reviewer_profile": fix.get("reviewer"),
           "verdicts": {key: word for key, (word, _) in (fix.get("verdicts") or {}).items()},
           "new_findings": {key: review["counts"][key] for key in COUNTED} if review else None,
           "error": fix.get("error")}
    return {key: value for key, value in rec.items() if value is not None}


@dataclasses.dataclass
class VerdictInput:
    """The facts a pipeline verdict records, grouped to keep the call short."""
    task_id: str
    c: dict
    gate_host: str
    reviewer: object
    fix: object
    host: object


def pipeline_verdict(v):
    """The verdict record a pipeline writes when it ends: what `record` writes,
    with the gate as the runner observed it and the counts it computed."""
    task_id, c, gate_host, reviewer, fix, host = v.task_id, v.c, v.gate_host, v.reviewer, v.fix, v.host
    final = c["final"]
    delivered = ("yes" if final == "clean" or (final == "delivered_with_findings" and not c["open_majors"])
                 else "partial" if final in ("delivered_with_findings", "not_reviewed") else "no")
    rec = {"kind": "verdict", "id": task_id, "at": now().isoformat(timespec="seconds"),
           "written_by": "pipeline", "gate_host": gate_host, "delivered": delivered,
           "review_by": reviewer, "review_rounds": c["rounds"],
           "findings_major": c["counts"]["major"], "findings_medium": c["counts"]["medium"],
           "findings_minor": c["counts"]["minor"], "orchestrator_rework": "none",
           "deviation": c["deviation"], "note": f"{final} ({c['outcome']})", "final": final}
    if fix and fix.get("reviewer") and fix["reviewer"] != reviewer:
        rec["followup_review_by"] = fix["reviewer"]
    rec = {key: value for key, value in rec.items() if value is not None}
    rec["machine"] = host or local_machine()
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
    gate_exit: object = None
    gate_duration_s: int = 0
    gate_timed_out: bool = False
    gate_ran: bool = False
    commit_result: str = "not_run"
    commit_duration_s: int = 0
    review: object = None
    review_file: object = None
    fix: object = None


def pipeline_route_pair(a):
    """The route and the review route as the operator wrote them."""
    try:
        route, review_route = canonical_route(a.route), canonical_route(a.review_route)
        review_route = [REVIEW_PROFILES.get(p, p) for p in review_route]
    except ValueError as exc:
        message = str(exc)
        sys.exit(message if message.startswith("delegate:") else f"delegate: {message}")
    return route, review_route


def check_pipeline_routes(a, role, route, review_route):
    """Refuse a profile in either route before outputs, slots or runs."""
    for profile in route:
        check_model_allowed(role, *MODELS[profile][:2], profile)
        check_claude_review(MODELS[profile][0], role, a.allow_claude_review, None)
        check_agy_claude(*MODELS[profile][:2], role, None)
    for profile in review_route:
        check_model_allowed("review", *MODELS[profile][:2], profile)
        # The author is one of the executors in the route; none of them is Claude.
        check_claude_review(MODELS[profile][0], "review", a.allow_claude_review,
                            MODELS[route[0]][2], a.host)
        check_agy_claude(*MODELS[profile][:2], "review", MODELS[route[0]][2])
    if CLAUDE_REVIEW in review_route:
        check_claude_login()


def order_pipeline_routes(route, review_route):
    """The two routes with the profiles that can run now first."""
    # Profiles under a provider limit, or whose CLI is missing, are tried last.
    # Nothing is dropped, so a wrong guess costs one refused run, as before.
    avail = availability()
    given = route + review_route
    route, review_route = order_route(route, avail), claude_last(order_route(review_route, avail))
    reordered = ([p for p in given if not usable(p, avail) and p != CLAUDE_REVIEW]
                 if [p for p in route + review_route if p != CLAUDE_REVIEW]
                 != [p for p in given if p != CLAUDE_REVIEW] else [])
    return route, review_route, given, reordered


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
    route, review_route = pipeline_route_pair(a)
    check_pipeline_routes(a, role, route, review_route)
    # The review needs the rubric: refuse now rather than after the executor ran.
    read_severity_rubric()
    route, review_route, given, reordered = order_pipeline_routes(route, review_route)
    for filename in a.review_attach:
        read_attachment(filename)
    # Each invocation and attempt owns its outputs, even when the same ID is reused.
    attempt_root = Path(tempfile.mkdtemp(prefix=f"{task_id}-", dir=out))
    base_commit = git(cwd, "rev-parse", "HEAD")
    return PipelineState(a=a, task_id=task_id, task=task, role=role, cwd=cwd, project=project,
                         out=out, attempt_root=attempt_root, base_commit=base_commit,
                         route=route, review_route=review_route, given=given, reordered=reordered,
                         t0=t0, gate_log=out / f"{task_id}.gate.log",
                         commit_log=attempt_root / "commit.log")


def pipeline_attempt(st, request):
    """Run one attempt of the pipeline and return its record."""
    profile, run_role, card = request.profile, request.role, request.card
    author_family = request.author_family
    attempt_number = len(st.attempts) + 1
    if author_family is None and st.executor_profile:
        author_family = MODELS[st.executor_profile][2]
    step_out = st.attempt_root / f"{attempt_number}-{run_role}-{profile}"
    default_stdout, default_stderr, _, _ = run_output_paths(
        step_out, st.task_id, attempt_number, reserve=False)
    # Include pending attempts as well: a pause/slot exhaustion/exception has paths.
    rec = {"profile": profile, "role": run_role, "failure": "interrupted", "duration_s": 0,
           "stdout": str(default_stdout),
           "stderr": str(default_stderr)}
    st.attempts.append(rec)
    started = time.monotonic()
    try:
        rec.update(execute_run(
            task_id=st.task_id, task=st.task, role=run_role, profile=profile,
            cwd=st.cwd, card=card, out=str(step_out), project=st.project,
            timeout=(st.a.review_timeout if st.a.review_timeout is not None else st.a.timeout)
            if run_role == "review" else st.a.timeout,
            wait_s=st.a.wait, confirmed=True, attempt=len(st.attempts),
            diff_range=request.diff_range, attachments=request.attachments,
            access_mode=st.a.access, host=st.a.host, idle_timeout=st.a.idle_timeout,
            allow_claude_review=st.a.allow_claude_review, author_family=author_family,
            diff_exclude=st.a.diff_exclude if run_role == "review" else None,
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


def executor_exhausted_error(attempts, route):
    """Why no executor ran, from the attempts of the executor route."""
    if all(rec["failure"] == "provider_limit" for rec in attempts):
        return "every executor route hit provider_limit: " + ", ".join(route)
    return "executor routes exhausted: " + ", ".join(
        f"{rec['profile']} ({rec['failure']})" for rec in attempts)


def run_pipeline_executor(st):
    """Try the executor route until one runs; record why none did."""
    check_paused()
    for profile in st.route:
        check_paused()
        st.executor_rec = pipeline_attempt(st, StepRequest(profile, st.role, st.a.card))
        if st.executor_rec["failure"] in ("provider_limit", "slot_timeout", "input_too_large"):
            continue
        st.executor_profile = profile
        if st.executor_rec["failure"] == "error":
            # An executor CLI can exit non-zero after the work is committed
            # (a cancelled input request at the very end, for one). With new
            # commits and a clean tree the gate and the reviewer judge it.
            snapshot = tree_snapshot(st.cwd)
            if snapshot[0] != st.base_commit and not snapshot[1]:
                st.executor_error_after_commit = True
            else:
                st.outcome = "executor_failed"
        elif st.executor_rec["failure"] != "none":
            st.outcome = "executor_failed"
        break
    else:
        st.outcome = "no_executor"
        st.error = executor_exhausted_error(st.attempts, st.route)


def run_pipeline_commit(st):
    """Commit what the executor left, and refuse a run that changed nothing."""
    st.step = "commit"
    check_paused()
    commit_t0 = time.monotonic()
    st.commit_result = "executor_committed"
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


def run_pipeline_gate(st):
    """Run the host gate and record what it saw."""
    st.step = "gate"
    check_paused()
    gate_state: dict = {}
    try:
        run_gate(st.a.gate, st.cwd, st.a.timeout, st.gate_log, gate_state)
    finally:
        st.gate_ran, st.gate_exit = gate_state.get("ran", False), gate_state.get("exit")
        st.gate_timed_out = gate_state.get("timed_out", False)
        st.gate_duration_s = gate_state.get("duration_s", 0)
    if st.gate_timed_out:
        st.error = "gate timed out"
    if st.gate_exit != 0:
        st.outcome = "gate_failed"


def pipeline_pending_file(st, review_card_copy, gated_head, executor_family):
    """Write the file `review-pending` reads to finish this review later."""
    pending_file = PENDING / safe_remote_name(st.project) / f"{safe_remote_name(st.task_id)}.json"
    pending_file.parent.mkdir(parents=True, exist_ok=True)
    pending_file.write_text(json.dumps({
        "id": st.task_id, "task": st.task, "project": st.project, "cwd": st.cwd,
        "milestone": st.a.milestone,
        "base": st.base_commit, "head": gated_head,
        "executor_profile": st.executor_profile, "executor_family": executor_family,
        "review_route": st.given[len(st.given) - len(st.review_route):],
        "review_card": str(review_card_copy),
        "attachments": [st.a.card, *st.a.review_attach],
        "out": str(st.out), "access": st.a.access, "host": st.a.host,
        "timeout": st.a.review_timeout if st.a.review_timeout is not None else st.a.timeout,
        "idle_timeout": st.a.idle_timeout, "attempts": len(st.attempts),
        "gate": st.a.gate, "gate_exit": st.gate_exit, "auto_committed": st.auto_committed,
        # What the one fix round needs when the finished review has a major.
        "card": st.a.card, "route": st.route, "executor_timeout": st.a.timeout,
        "diff_exclude": st.a.diff_exclude,
        "created": now().isoformat(timespec="seconds"),
    }, ensure_ascii=False, indent=1))
    return pending_file


def review_exhausted_error(tried, skipped):
    """Why no reviewer read the work, from the attempts of the review route."""
    if not tried:
        error = "no reviewer outside the executor family"
    elif all(rec["failure"] == "provider_limit" for rec in tried):
        error = "every reviewer route hit provider_limit: " + ", ".join(rec["profile"] for rec in tried)
    else:
        error = "reviewer routes exhausted: " + ", ".join(
            f"{rec['profile']} ({rec['failure']})" for rec in tried)
    if skipped:
        error += "; skipped executor family: " + ", ".join(skipped)
    return error


def run_pipeline_review(st):
    """Try the review route until one reviewer reads the work; leave it pending."""
    st.step = "review"
    check_paused()
    gated_snapshot = tree_snapshot(st.cwd)
    review_card_copy = st.attempt_root / "review-card.md"
    review_card_copy.write_text(Path(st.a.review_card).read_text().replace(
        "{{DIFF_RANGE}}", f"{st.base_commit}...HEAD"))
    executor_family = MODELS[st.executor_profile][2]
    skipped_reviewers = []
    for profile in st.review_route:
        check_paused()
        if MODELS[profile][2] == executor_family:
            skipped_reviewers.append(profile)
            continue
        st.review_rec = pipeline_attempt(st, StepRequest(
            profile, "review", str(review_card_copy),
            diff_range=f"{st.base_commit}...{gated_snapshot[0]}",
            attachments=[st.a.card, *st.a.review_attach]))
        # Quota classification retains its precedence, but writes are never safe to retry.
        if tree_snapshot(st.cwd) != gated_snapshot:
            st.error = "review_wrote: tree changed after gate"
            st.outcome = "no_reviewer"
            break
        if st.review_rec["failure"] in REVIEW_RETRY:
            continue
        if st.review_rec["failure"] == "none":
            st.reviewer_profile = profile
            st.outcome = "reviewed"
        else:
            st.error = st.review_rec["failure"] + (
                f": {st.review_rec['hint']}" if st.review_rec.get("hint") else "")
            st.outcome = "no_reviewer"
        break
    if st.outcome is not None:
        return
    st.outcome = "no_reviewer"
    tried = [rec for rec in st.attempts if rec["role"] == "review"]
    # A reviewer refused for size will refuse again: it does not decide this.
    waiting = [rec for rec in tried if rec["failure"] != OVER_MODEL_CAP]
    if waiting and all(rec["failure"] in NO_CAPACITY for rec in waiting):
        st.outcome = "review_pending"
        st.pending_file = pipeline_pending_file(st, review_card_copy, gated_snapshot[0], executor_family)
    st.error = review_exhausted_error(tried, skipped_reviewers)


def pipeline_fix_round(st):
    """Read the finished review and run the one fix round when it has a major."""
    if st.outcome != "reviewed":
        return
    st.review_file = st.review_rec.get("last_message") or st.review_rec["stdout"]
    st.review = review_findings(st.review_file)
    # Every decision after the review reads the counts computed from the
    # lines: only a computed major opens the one fix round.
    if not st.review["counts"]["major"]:
        return
    st.fix = {}
    try:
        fix_round(st.fix, lambda request: pipeline_attempt(st, request),
                  FixRoundRequest(task_id=st.task_id, task=st.task, cwd=st.cwd, out=st.out,
                                  attempt_root=st.attempt_root, card=st.a.card, route=st.route,
                                  executor_profile=st.executor_profile, gate=st.a.gate,
                                  gate_timeout=st.a.timeout, review_route=st.review_route,
                                  first=st.review, first_reviewer=st.reviewer_profile))
    except (Exception, SystemExit, KeyboardInterrupt) as exc:
        st.fix.update(state="paused" if isinstance(exc, PausedError) else "stopped",
                      error=exception_reason(exc))


def pipeline_attempt_lines(attempts):
    """One summary line per attempt, with the output files it left."""
    lines = []
    for rec in attempts:
        paths = " | ".join(f"{key}: {rec[key]}" for key in ("stdout", "stderr", "last_message")
                           if rec.get(key) and Path(rec[key]).is_file())
        lines.append(f"- {rec['role']}: {rec['profile']} | {rec['duration_s']}s | {rec['failure']} | {paths}")
    return lines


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
    prefix = (head_count + bool(st.error) + bool(st.pending_file) + bool(st.reordered)
              + (st.reviewer_profile == CLAUDE_REVIEW) + bool(st.executor_error_after_commit))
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


def pipeline_summary(st, c, head):
    """Print and write the pipeline summary; return its path."""
    details = st.attempt_root / "steps.json"
    details.write_text(json.dumps(st.attempts, ensure_ascii=False, indent=2))
    outcome = c["outcome"]
    lines = [f"# Pipeline {st.task_id}: {st.task} — {outcome}", *final_lines(c, st.fix),
             f"- committed: {st.base_commit}..{head}; dirty: {bool(tree_snapshot(st.cwd)[1])}",
             f"- commit: {st.commit_result} | {st.commit_duration_s}s" +
             (f" | log: {st.commit_log}" if st.commit_log.is_file() else "")]
    head_count = len(lines)
    if st.error:
        lines.append(f"- stopped at {st.step}: {st.error}")
    if st.pending_file:
        lines.append("- review pending: every reviewer was out of quota or had no free slot; the work "
                     f"passed the gate. Finish with `review-pending --id {st.task_id} --confirmed` "
                     f"({first_reviewer_back(MODELS[st.executor_profile][2], st.review_route, availability())}).")
    if st.reordered:
        lines.append("- tried last (provider limit or missing CLI): " + ", ".join(st.reordered))
    if st.reviewer_profile == CLAUDE_REVIEW:
        lines.append(f"- reviewed by the fallback reviewer {CLAUDE_REVIEW} "
                     f"({MODELS[CLAUDE_REVIEW][1]}), allowed by the operator")
    if st.executor_error_after_commit:
        lines.append("- executor exited with an error after committing; the tree was clean, "
                     "so the gate and the review ran. Read its stderr before trusting the result.")
    lines += pipeline_attempt_lines(st.attempts)
    lines.append(pipeline_gate_line(st))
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


def pipeline_record(st, c, head, summary_file):
    """The pipeline record of a finished run."""
    outcome, findings = c["outcome"], c["counts"]
    if st.fix:
        failed_step = None if st.fix.get("state") == "reviewed" else "fix_" + st.fix.get("stage", "executor")
    else:
        failed_step = st.step if outcome not in ("reviewed", "no_changes") else None
    rec = {
        "kind": "pipeline", "id": st.task_id, "project": st.project, "outcome": outcome,
        "final": c["final"], "executor_profile": st.executor_profile,
        "reviewer_profile": st.reviewer_profile,
        "gate_exit": st.gate_exit, "gate_timed_out": st.gate_timed_out,
        "gate_duration_s": st.gate_duration_s,
        "auto_committed": st.auto_committed, "findings": findings, "review_rounds": c["rounds"],
        "duration_s": round(time.monotonic() - st.t0), "base": st.base_commit, "head": head,
        "failed_step": failed_step,
        "error": st.error, "attempts": st.attempts, "summary": str(summary_file),
    }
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
    if st.pending_file:
        rec["pending"] = str(st.pending_file)
    if st.reviewer_profile == CLAUDE_REVIEW:
        rec["fallback_reviewer"] = True
    if st.reordered:
        rec["reordered"] = st.reordered
    if st.executor_error_after_commit:
        rec["executor_error_after_commit"] = True
    if st.a.host:
        rec["host"] = st.a.host
    return rec


def cmd_pipeline(a):
    st = build_pipeline_state(a)
    try:
        run_pipeline_executor(st)
        if st.outcome is None:
            run_pipeline_commit(st)
        if st.outcome is None:
            run_pipeline_gate(st)
        if st.outcome is None:
            run_pipeline_review(st)
    except (Exception, SystemExit, KeyboardInterrupt) as exc:
        st.error = exception_reason(exc)
        st.outcome = "paused" if isinstance(exc, PausedError) else (
            "no_reviewer" if st.step == "review" else "gate_failed" if st.step == "gate" else "executor_failed")
    pipeline_fix_round(st)
    c = conclude(st.outcome, st.review, st.fix)
    head = git(st.cwd, "rev-parse", "HEAD")
    summary_file = pipeline_summary(st, c, head)
    record = pipeline_record(st, c, head, summary_file)
    # The verdict goes first, so the pipeline record stays the last line of the
    # run. A pending review has no verdict yet: review-pending writes it.
    if c["outcome"] != "review_pending":
        fix_gate = (st.fix or {}).get("gate") or {}
        seen = fix_gate or {"ran": st.gate_ran, "exit": st.gate_exit, "timed_out": st.gate_timed_out}
        append(pipeline_verdict(VerdictInput(st.task_id, c, observed_gate(seen), st.reviewer_profile,
                                             st.fix, st.a.host)))
    append(record)
    if c["outcome"] == "paused":
        print("delegate: paused", file=sys.stderr)
    # An open major after the fix round is never a success.
    sys.exit(0 if c["outcome"] in ("reviewed", "fixed") else 3 if c["outcome"] == "paused" else 1)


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
    attempts: list = dataclasses.field(default_factory=list)
    reviewer_profile: object = None
    review_rec: object = None
    outcome: object = None
    error: str = ""
    review: object = None
    review_file: object = None
    fix: object = None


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
                         executor_timeout=p.get("executor_timeout", DEFAULT_TIMEOUT_S), t0=t0)


def pending_route(a, ctx):
    """The reviewers of this pending review, checked and ordered by availability."""
    wanted = [*ctx.p["review_route"], *([a.reviewer] if a.reviewer else [])]
    for profile in wanted:
        check_claude_review(MODELS[profile][0], "review", a.allow_claude_review,
                            ctx.executor_family, ctx.p["host"])
    if CLAUDE_REVIEW in wanted:
        check_claude_login()
    return claude_last(order_route(
        list(dict.fromkeys(r for r in wanted if MODELS[r][2] != ctx.executor_family)), availability()))


def pending_run_step(ctx, request):
    """Run one step of a pending review and return its record."""
    profile, role, card = request.profile, request.role, request.card
    number = ctx.p["attempts"] + len(ctx.attempts) + 1
    rec = {"profile": profile, "role": role, "failure": "interrupted", "duration_s": 0}
    ctx.attempts.append(rec)
    try:
        rec.update(execute_run(
            task_id=ctx.task_id, task=ctx.task, role=role, profile=profile, cwd=ctx.cwd,
            card=card, out=str(ctx.attempt_root / f"{number}-{role}-{profile}"), project=ctx.project,
            timeout=(ctx.a.review_timeout or ctx.p["timeout"]) if role == "review" else ctx.executor_timeout,
            wait_s=ctx.a.wait, confirmed=True, attempt=number, diff_range=request.diff_range,
            attachments=request.attachments, access_mode=ctx.p["access"], host=ctx.p["host"],
            idle_timeout=ctx.p["idle_timeout"], allow_claude_review=ctx.a.allow_claude_review,
            author_family=request.author_family or ctx.executor_family,
            diff_exclude=ctx.p.get("diff_exclude") if role == "review" else None))
    except SlotTimeoutError as exc:
        rec.update(exc.record)
    return rec


def run_pending_route(ctx):
    """Try the ordered reviewers until one reads the work or the route ends."""
    try:
        for profile in ctx.route:
            rec = pending_run_step(ctx, StepRequest(profile, "review", ctx.p["review_card"],
                                                    f"{ctx.base}...{ctx.head}", ctx.p["attachments"]))
            if tree_snapshot(ctx.cwd) != ctx.snapshot:
                ctx.error, ctx.outcome = "review_wrote: tree changed after gate", "no_reviewer"
                break
            if rec["failure"] in REVIEW_RETRY:
                continue
            if rec["failure"] == "none":
                ctx.reviewer_profile, ctx.review_rec, ctx.outcome = profile, rec, "reviewed"
            else:
                ctx.error = rec["failure"] + (f": {rec['hint']}" if rec.get("hint") else "")
                ctx.outcome = "no_reviewer"
            break
    except PausedError:
        ctx.error, ctx.outcome = "paused", "paused"
    if ctx.outcome is None:
        waiting = [rec for rec in ctx.attempts if rec["failure"] != OVER_MODEL_CAP]
        if waiting and all(rec["failure"] in NO_CAPACITY for rec in waiting):
            ctx.outcome = "review_pending"
        else:
            ctx.outcome = "no_reviewer"
        ctx.error = "reviewer routes exhausted: " + (", ".join(
            f"{rec['profile']} ({rec['failure']})" for rec in ctx.attempts)
            or "no reviewer outside the executor family")


def pending_fix(ctx):
    """Read the finished review, then run the one fix round if it has a major."""
    if ctx.outcome != "reviewed":
        return
    # The review is done: the file goes before a fix round starts.
    ctx.pending_file.unlink()
    ctx.review_file = ctx.review_rec.get("last_message") or ctx.review_rec["stdout"]
    ctx.review = review_findings(ctx.review_file)
    if not ctx.review["counts"]["major"]:
        return
    card = ctx.p.get("card") or next(iter(ctx.p["attachments"]), None)
    ctx.fix = {}
    try:
        fix_round(ctx.fix, lambda request: pending_run_step(ctx, request),
                  FixRoundRequest(task_id=ctx.task_id, task=ctx.task, cwd=ctx.cwd, out=ctx.out,
                                  attempt_root=ctx.attempt_root, card=card,
                                  route=ctx.p.get("route") or [ctx.p["executor_profile"]],
                                  executor_profile=ctx.p["executor_profile"], gate=ctx.p["gate"],
                                  gate_timeout=ctx.executor_timeout, review_route=ctx.route,
                                  first=ctx.review, first_reviewer=ctx.reviewer_profile))
    except (Exception, SystemExit, KeyboardInterrupt) as exc:
        ctx.fix.update(state="paused" if isinstance(exc, PausedError) else "stopped",
                       error=exception_reason(exc))


def pending_summary(ctx, c):
    """Print and write the summary of a finished pending review; return its path."""
    outcome = c["outcome"]
    lines = [f"# Pipeline {ctx.task_id}: {ctx.task} — {outcome}", *final_lines(c, ctx.fix),
             f"- committed: {ctx.base}..{ctx.head}; review finished after a pending review"]
    if outcome == "review_pending":
        lines.append(f"- still pending: {first_reviewer_back(ctx.executor_family, ctx.p['review_route'], availability())}")
    if ctx.error:
        lines.append(f"- stopped at review: {ctx.error}")
    if ctx.reviewer_profile == CLAUDE_REVIEW:
        lines.append(f"- reviewed by the fallback reviewer {CLAUDE_REVIEW} "
                     f"({MODELS[CLAUDE_REVIEW][1]}), allowed by the operator")
    for rec in ctx.attempts:
        paths = " | ".join(f"{key}: {rec[key]}" for key in ("stdout", "stderr", "last_message")
                           if rec.get(key) and Path(rec[key]).is_file())
        lines.append(f"- {rec['role']}: {rec['profile']} | {rec['duration_s']}s | {rec['failure']} | {paths}")
    lines.append(f"- gate (before the wait): `{ctx.p['gate']}` | exit {ctx.p['gate_exit']}")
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


def pending_record(ctx, c, summary_file):
    """The pipeline record of a finished pending review."""
    outcome, findings = c["outcome"], c["counts"]
    if ctx.fix:
        failed_step = None if ctx.fix.get("state") == "reviewed" else "fix_" + ctx.fix.get("stage", "executor")
    else:
        failed_step = None if outcome == "reviewed" else "review"
    rec = {
        "kind": "pipeline", "id": ctx.task_id, "project": ctx.project, "outcome": outcome,
        "final": c["final"], "resumed_from": "review_pending",
        "executor_profile": ctx.p["executor_profile"], "reviewer_profile": ctx.reviewer_profile,
        "gate_exit": ctx.p["gate_exit"], "auto_committed": ctx.p["auto_committed"], "findings": findings,
        "review_rounds": c["rounds"],
        "duration_s": round(time.monotonic() - ctx.t0), "base": ctx.base,
        "head": git(ctx.cwd, "rev-parse", "HEAD") or ctx.head,
        "failed_step": failed_step,
        "error": ctx.error, "attempts": ctx.attempts, "summary": str(summary_file),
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
    if ctx.pending_file.exists():
        rec["pending"] = str(ctx.pending_file)
    if ctx.reviewer_profile == CLAUDE_REVIEW:
        rec["fallback_reviewer"] = True
    if ctx.p["host"]:
        rec["host"] = ctx.p["host"]
    return rec


def cmd_review_pending(a):
    if not a.id:
        list_pending_reviews(a)
        return
    pending_file, p = load_pending_review(a)
    ctx = pending_context(a, pending_file, p)
    ctx.route = pending_route(a, ctx)
    run_pending_route(ctx)
    pending_fix(ctx)
    c = conclude(ctx.outcome, ctx.review, ctx.fix)
    summary_file = pending_summary(ctx, c)
    # The file stays while the review can still be finished from it.
    if ctx.error.startswith("review_wrote"):
        pending_file.unlink(missing_ok=True)
    rec = pending_record(ctx, c, summary_file)
    if c["outcome"] != "review_pending":
        fix_gate = (ctx.fix or {}).get("gate") or {}
        seen = fix_gate or {"ran": True, "exit": p["gate_exit"], "timed_out": False}
        append(pipeline_verdict(VerdictInput(ctx.task_id, c, observed_gate(seen), ctx.reviewer_profile,
                                             ctx.fix, p["host"])))
    append(rec)
    sys.exit(0 if c["outcome"] in ("reviewed", "fixed") else 3 if c["outcome"] == "paused" else 1)


def cmd_pause(a):
    PAUSED.parent.mkdir(parents=True, exist_ok=True)
    PAUSED.write_text(a.reason or "")


def cmd_resume(a):
    PAUSED.unlink(missing_ok=True)


def active_runs():
    """Every active run this machine knows, local slots first, for `status`."""
    now_dt = now()

    def seconds_since(text):
        try:
            return max(0, int((now_dt - dt.datetime.fromisoformat(text)).total_seconds()))
        except (TypeError, ValueError):
            return None

    runs = []
    for remote, found in ((False, get_active_slots()), (True, get_active_remote())):
        for _, slot in sorted(found, key=lambda item: str(item[1].get("started", ""))):
            started = slot.get("started", "")
            runs.append({
                "id": slot.get("id", ""), "project": slot.get("project", ""),
                "profile": slot.get("profile", ""), "role": slot.get("role", ""),
                # A slot from a runner that wrote no machine is a local one.
                "machine": slot.get("machine") or local_machine(),
                "repo": slot.get("repo"), "milestone": slot.get("milestone"), "remote": remote,
                "started": started, "age_s": seconds_since(started) or 0,
                # Progress is watched on this machine only.
                "idle_s": None if remote else seconds_since(slot.get("last_progress") or started),
                "runner_gone": not remote and runner_gone(slot),
            })
    return runs


def print_run_status(run):
    """One active run as `status` prints it, with a warning if its runner died."""
    sid = run["id"]
    idle = "" if run["idle_s"] is None else f" | idle {run['idle_s'] // 60}m"
    where = " | remote" if run["remote"] else ""
    lost = " | runner gone" if run["runner_gone"] else ""
    print(f"{sid} | {run['project']} | {run['profile']} | {run['role']} | {run['machine']} | "
          f"{run['age_s'] // 60}m{idle}{where}{lost}")
    if lost:
        print(f"warning: the runner of {sid} died; its executor is still working and "
              f"will leave no result. Stop it with `kill {sid}`, then check the worktree.")


def read_run_records():
    """Every `run` record of the log, oldest first; unreadable lines are skipped."""
    records: list = []
    if not LOG.exists():
        return records
    for line in LOG.read_text().splitlines():
        try:
            r = json.loads(line)
        except (TypeError, ValueError):
            continue
        if r.get("kind") == "run":
            records.append(r)
    return records


def provider_limit_state(record, now_dt):
    """(executor, reset time, stderr path) of a recent provider_limit run, or None."""
    if record.get("failure") != "provider_limit":
        return None
    ex = record.get("executor")
    started_str = record.get("completed") or record.get("started")
    if not ex or not started_str:
        return None
    try:
        s_dt = dt.datetime.fromisoformat(started_str)
        if s_dt.tzinfo is None:
            s_dt = s_dt.replace(tzinfo=dt.timezone.utc)
        if not record.get("completed"):
            s_dt += dt.timedelta(seconds=record.get("duration_s", 0))
        age = (now_dt - s_dt).total_seconds()
    except (OverflowError, TypeError, ValueError):
        return None
    if not 0 <= age <= 6 * 3600:
        return None
    return ex, s_dt, record.get("stderr")


def collect_provider_limits(records, now_dt):
    """The latest recent provider_limit of each executor, as `status` shows it."""
    limits: dict = {}
    for record in records:
        state = provider_limit_state(record, now_dt)
        if state and (state[0] not in limits or state[1] > limits[state[0]][0]):
            limits[state[0]] = (state[1], state[2])
    return limits


def print_provider_limits(limits):
    """The provider limits still in force and their reset time, when known."""
    for ex in sorted(limits.keys()):
        s_dt, stderr_path = limits[ex]
        reset_text = ""
        if stderr_path:
            try:
                stderr_content = Path(stderr_path).read_text(errors="replace")
                m = re.search(r"(try again at [^\n\r.]+)", stderr_content, re.IGNORECASE)
                if m:
                    reset_text = m.group(1).strip()
            except (OSError, TypeError, ValueError):
                pass
        if reset_text:
            print(f"{ex}: provider_limit ({reset_text})")
        else:
            print(f"{ex}: provider_limit at {s_dt.strftime('%H:%M:%S UTC')}")


def print_orphan_warning(records):
    """Warn when the last runs left orphan processes behind."""
    recent = records[-10:]
    found = sum((r.get("orphans") or {}).get("found") or 0 for r in recent)
    if found:
        killed = sum((r.get("orphans") or {}).get("killed") or 0 for r in recent)
        print(f"warning: recent runs left {found} orphan process(es) ({killed} killed); "
              "see the `orphans` field of the run records")


def cmd_status(a):
    runs = active_runs()
    if getattr(a, "json", False):
        print(json.dumps({"paused": PAUSED.exists(), "active": runs}, ensure_ascii=False, indent=1))
        return
    if PAUSED.exists():
        print("paused")
    else:
        print("active")

    now_dt = now()
    for run in runs:
        print_run_status(run)

    pending = len(pending_files())
    if pending:
        print(f"pending reviews: {pending} (list them with review-pending)")

    if LOG.exists():
        records = read_run_records()
        print_provider_limits(collect_provider_limits(records, now_dt))
        print_orphan_warning(records)


def cmd_kill(a):
    target_id = a.id
    matching = [(path, slot) for path, slot in get_active_slots() if slot.get("id") == target_id]
    if not matching:
        print(f"delegate: no running slot for {target_id}", file=sys.stderr)
        sys.exit(1)

    for _, slot in matching:
        if not slot.get("process_start"):
            print(f"delegate: slot predates identity checks; refusing to signal pid {slot['pid']}", file=sys.stderr)

    matching = [(path, slot) for path, slot in matching if slot.get("process_start")]
    if not matching:
        sys.exit(1)
    killed = False

    def still_owned(path, slot):
        try:
            return json.loads(path.read_text()) == slot and slot_owned(slot)
        except (OSError, ValueError):
            return False

    def signal_owned(sig):
        nonlocal killed
        with SlotLock():
            for path, slot in matching:
                if still_owned(path, slot):
                    try:
                        os.killpg(slot["pgid"], sig)
                        killed = True
                    except (ProcessLookupError, PermissionError):
                        pass

    signal_owned(signal.SIGTERM)
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        with SlotLock():
            if not any(still_owned(path, slot) for path, slot in matching):
                break
        time.sleep(0.05)
    signal_owned(signal.SIGKILL)
    clean_stale_slots()
    if not killed:
        sys.exit(1)


def format_access(access):
    reads = ",".join(access.get("extra_read") or []) or "none"
    limits = "; ".join(access.get("limits") or []) or "none"
    return (f"network={'yes' if access.get('network') else 'no'} | "
            f"git_write={'yes' if access.get('git_write') else 'no'} | "
            f"extra_read={reads} | limits={limits}")


def cmd_profiles(a):
    host = getattr(a, "host", None)
    checks, host_error = ({}, None)
    if host:
        try:
            checks = remote_checks(host)
        except RemoteError as exc:
            host_error = exc.detail
    for name, (executor, model, family) in MODELS.items():
        if name in FLASH_PROFILES and model != FLASH_MODEL:
            # `run` refuses the same override; show Flash and mark the entries
            # refused instead of advertising a model that will never launch.
            model, status = FLASH_MODEL, "refused"
        else:
            status = "found" if find_optional(executor) else "missing"
        remote_state = ""
        if executor == "claude" and status == "found":
            state, detail = claude_login()
            status += f" | login={detail if state == 'ok' else state}"
            reason = claude_login_problem(state, detail)
            if reason:
                print(f"delegate: {claude_login_help(reason)}", file=sys.stderr)
        if host and executor == "claude":
            remote_state = f" | host={host} local only"
        elif host:
            if host_error:
                remote_state = f" | host={host} not-ready ({host_error})"
            else:
                fix = remote_ready(checks, host, executor)
                ready = "ready" if fix is None else f"not-ready ({fix})"
                remote_state = f" | host={host} {ready}"
        trains = (f" | WARNING: trains on request data ({TRAINS_ON_REQUESTS[model]})"
                  if model in TRAINS_ON_REQUESTS else "")
        print(f"{name} | {executor} | {model} | {family} | {status}{trains}{remote_state}")
        cwd = str(Path.cwd())
        for label, role in (("implement, fix, mechanical, test", "implement"), ("review", "review")):
            if (executor == "claude" or agy_claude_model(executor, model)) and role != "review":
                continue
            policy = access_policy(AccessRequest(executor, role, cwd))
            print(f"  {label} | {format_access(policy['access'])}")


def cmd_record(a):
    rec = {"kind": "verdict", "id": a.id, "at": now().isoformat(timespec="seconds"),
           "gate_host": a.gate_host, "gate_executor_claim": a.gate_claim,
           "delivered": a.delivered, "review_by": a.review_by,
           "review_rounds": a.review_rounds, "findings_major": a.findings_major,
           "findings_medium": a.findings_medium, "findings_minor": a.findings_minor,
           "orchestrator_rework": a.rework, "deviation": a.deviation, "note": a.note}
    append({k: v for k, v in rec.items() if v is not None})
    print("recorded", a.id)


def cmd_report(a):
    if not LOG.exists():
        sys.exit("delegate: no log yet")
    runs: dict[str, list] = {}
    verdicts: dict[str, list] = {}
    pipelines: dict[tuple, list] = {}
    for line in LOG.read_text().splitlines():
        try:
            r = json.loads(line)
        except ValueError:
            continue
        kind = r.get("kind")
        if kind == "run":
            runs.setdefault(r.get("id", ""), []).append(r)
        elif kind == "verdict":
            verdicts.setdefault(r.get("id", ""), []).append(r)
        elif kind == "pipeline":
            pair = (r.get("executor_profile"), r.get("reviewer_profile"))
            pipelines.setdefault(pair, []).append(r)

    groups: dict[tuple, list] = {}
    for task_id, rs in runs.items():
        # Old log lines may name profiles, models and families that no longer exist;
        # report them verbatim instead of looking them up. A task id can hold runs of
        # several roles/models, so group every run by its own role, executor and model.
        verdict = (verdicts.get(task_id) or [{}])[-1]
        by_route: dict[tuple, list] = {}
        for r in rs:
            by_route.setdefault((r.get("role", ""), r.get("executor", ""), r.get("model", "")), []).append(r)
        for key, route_runs in by_route.items():
            groups.setdefault(key, []).append((task_id, route_runs, verdict))
    print(f"{len(runs)} tasks, {sum(len(v) for v in runs.values())} runs, log: {LOG}")
    for (role, ex, model), items in sorted(groups.items()):
        n = len(items)
        gated = [v for _, _, v in items if v.get("gate_host") in ("pass", "fail")]
        ok = sum(1 for v in gated if v["gate_host"] == "pass")
        rounds = [v.get("review_rounds") for _, _, v in items if v.get("review_rounds") is not None]
        major = sum(v.get("findings_major") or 0 for _, _, v in items)
        secs = sorted(r.get("duration_s") or 0 for _, route_runs, _ in items for r in route_runs)
        med = secs[len(secs) // 2] if secs else 0
        fails = sum(1 for _, route_runs, _ in items for r in route_runs
                    if r.get("exit_code", 0) != 0 or r.get("timed_out") or r.get("failure", "none") != "none")
        unconfirmed = sum(1 for _, route_runs, _ in items if not route_runs[0].get("user_confirmed"))
        rr = f"{sum(rounds) / len(rounds):.1f}" if rounds else "n/a"
        print(f"- {role} | {ex} | {model}: n={n}; host gate {ok}/{len(gated)} (no verdict: {n - len(gated)}); "
              f"review rounds avg {rr}; major findings {major}; median {med}s; failed runs {fails}; "
              f"unconfirmed {unconfirmed}")

    for (ex_prof, rev_prof), items in sorted(pipelines.items(), key=lambda item: tuple(p or "" for p in item[0])):
        n = len(items)
        outcomes: dict[str, int] = {}
        for p in items:
            o = p.get("outcome", "unknown")
            outcomes[o] = outcomes.get(o, 0) + 1
        outcomes_str = ", ".join(f"{k} {v}" for k, v in sorted(outcomes.items()))
        print(f"- pipeline | {ex_prof} -> {rev_prof}: n={n}; {outcomes_str}")


def removed_profile_asked(argv):
    """Return the first removed profile named by --profile/--route/--review-route."""
    for i, arg in enumerate(argv):
        if arg in ("--profile", "--route", "--review-route"):
            value = argv[i + 1] if i + 1 < len(argv) else ""
        elif arg.startswith(("--profile=", "--route=", "--review-route=")):
            value = arg.split("=", 1)[1]
        else:
            continue
        for part in value.split(","):
            name = part.strip()
            if name in REMOVED_PROFILES:
                return name
    return None


def reject_removed_profile():
    """Refuse a profile that was removed from the runner before argparse runs."""
    removed = removed_profile_asked(sys.argv[1:])
    if removed:
        print(REMOVED_PROFILE_MESSAGE.format(name=removed), file=sys.stderr)
        sys.exit(2)
    if len(sys.argv) >= 2 and sys.argv[1] == "run":
        pre = argparse.ArgumentParser(add_help=False)
        pre.add_argument("--profile")
        known, _ = pre.parse_known_args(sys.argv[2:])
        if known.profile == "deepseek-pro":
            print("delegate: profile deepseek-pro was removed (poor cost/benefit); use --profile flash",
                  file=sys.stderr)
            sys.exit(2)


def add_run_parser(sub):
    r = sub.add_parser("run")
    r.add_argument("--id", required=True); r.add_argument("--task", required=True)
    r.add_argument("--role", required=True, choices=ROLES)
    r.add_argument("--profile", choices=sorted([*MODELS, *ALIASES])); r.add_argument("--executor"); r.add_argument("--model")
    r.add_argument("--cwd", required=True); r.add_argument("--card", required=True)
    r.add_argument("--diff-range")
    r.add_argument("--diff-exclude", action="append", default=[], type=diff_exclude_arg, metavar="PATHSPEC",
                   help="leave this git pathspec out of the review diff (repeatable), "
                        "e.g. package-lock.json or 'dist/*'")
    r.add_argument("--attach", action="append", default=[])
    r.add_argument("--out"); r.add_argument("--project"); r.add_argument("--timeout", type=duration_arg, default=DEFAULT_TIMEOUT_S,
                   help="cap on the whole run, default 240m (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    r.add_argument("--idle-timeout", type=duration_arg, default=DEFAULT_IDLE_TIMEOUT_S,
                   help="stop a local run that shows no progress for this long, default 20m; "
                        "0 turns the idle limit off (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    r.add_argument("--allow-short-timeout", action="store_true",
                   help="accept a --timeout below 60 seconds")
    r.add_argument("--wait", type=duration_arg, default=3600,
                   help="how long to wait for a free slot, default 60m (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    r.add_argument("--attempt", type=int, default=1)
    r.add_argument("--resume", action="store_true",
                   help="continue the last run of this --id from its resume note")
    r.add_argument("--confirmed", action="store_true", help="the user approved task/role/model/executor for this batch")
    r.add_argument("--allow-peak", action="store_true")
    r.add_argument("--access", choices=["policy", "strict"], default="policy",
                   help="policy (default) or strict (no network, nothing outside the worktree)")
    r.add_argument("--host", help="run the executor on this remote-runner host")
    r.add_argument("--milestone", type=milestone_arg,
                   help="id of the project milestone this run works for, recorded as `milestone`")
    r.add_argument("--allow-claude-review", action="store_true",
                   help="the operator said yes to a Claude review for this task (the fallback reviewer)")
    r.add_argument("--author-family", choices=FAMILIES,
                   help="family of the model that wrote the code; required for claude-review")
    r.set_defaults(f=cmd_run)


def add_pipeline_parser(sub):
    pipe = sub.add_parser("pipeline")
    pipe.add_argument("--id", required=True)
    pipe.add_argument("--task", required=True)
    pipe.add_argument("--role", required=True, choices=["implement", "fix", "mechanical", "test"])
    pipe.add_argument("--cwd", required=True)
    pipe.add_argument("--card", required=True)
    pipe.add_argument("--route", required=True)
    pipe.add_argument("--gate", required=True)
    pipe.add_argument("--review-card", required=True)
    pipe.add_argument("--review-route", required=True)
    pipe.add_argument("--review-attach", action="append", default=[])
    pipe.add_argument("--diff-exclude", action="append", default=[], type=diff_exclude_arg, metavar="PATHSPEC",
                      help="leave this git pathspec out of every review diff of the pipeline (repeatable)")
    pipe.add_argument("--timeout", type=duration_arg, default=DEFAULT_TIMEOUT_S,
                      help="cap on each executor run and on the gate, default 240m (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    pipe.add_argument("--review-timeout", type=duration_arg,
                      help="cap on each review run, default: --timeout (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    pipe.add_argument("--idle-timeout", type=duration_arg, default=DEFAULT_IDLE_TIMEOUT_S,
                      help="stop a local run that shows no progress for this long, default 20m; "
                           "0 turns the idle limit off (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    pipe.add_argument("--allow-short-timeout", action="store_true",
                      help="accept a --timeout or --review-timeout below 60 seconds")
    pipe.add_argument("--wait", type=duration_arg, default=3600,
                      help="how long to wait for a free slot, default 60m (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    pipe.add_argument("--out")
    pipe.add_argument("--project")
    pipe.add_argument("--confirmed", action="store_true", required=True)
    pipe.add_argument("--access", choices=["policy", "strict"], default="policy",
                      help="policy (default) or strict (no network, nothing outside the worktree)")
    pipe.add_argument("--host", help="run every executor and reviewer on this remote-runner host")
    pipe.add_argument("--milestone", type=milestone_arg,
                      help="id of the project milestone this pipeline works for, recorded as "
                           "`milestone` on its record and on every run it launches")
    pipe.add_argument("--allow-claude-review", action="store_true",
                      help="the operator said yes to a Claude review for this task (the fallback reviewer)")
    pipe.set_defaults(f=cmd_pipeline)


def add_pause_parser(sub):
    p_pause = sub.add_parser("pause")
    p_pause.add_argument("--reason")
    p_pause.set_defaults(f=cmd_pause)


def add_resume_parser(sub):
    p_resume = sub.add_parser("resume")
    p_resume.set_defaults(f=cmd_resume)


def add_status_parser(sub):
    p_status = sub.add_parser("status")
    p_status.add_argument("--json", action="store_true",
                          help="print the active runs, local and --host, as JSON and nothing else")
    p_status.set_defaults(f=cmd_status)


def add_kill_parser(sub):
    p_kill = sub.add_parser("kill")
    p_kill.add_argument("id")
    p_kill.set_defaults(f=cmd_kill)


def add_record_parser(sub):
    v = sub.add_parser("record")
    v.add_argument("--id", required=True)
    v.add_argument("--gate-host", required=True, choices=GATE)
    v.add_argument("--gate-claim", choices=GATE); v.add_argument("--delivered", required=True, choices=DELIVERED)
    v.add_argument("--review-by"); v.add_argument("--review-rounds", type=int)
    v.add_argument("--findings-major", type=int); v.add_argument("--findings-medium", type=int)
    v.add_argument("--findings-minor", type=int)
    v.add_argument("--rework", choices=["none", "small", "large"], default="none")
    v.add_argument("--deviation"); v.add_argument("--note")
    v.set_defaults(f=cmd_record)


def add_report_parser(sub):
    sub.add_parser("report").set_defaults(f=cmd_report)


def add_peak_parser(sub):
    sub.add_parser("peak").set_defaults(f=lambda a: print("peak" if in_peak() else "off-peak"))


def add_review_pending_parser(sub):
    p_pending = sub.add_parser("review-pending")
    p_pending.add_argument("--id", help="finish the review of this task; without it, list what is pending")
    p_pending.add_argument("--project")
    p_pending.add_argument("--confirmed", action="store_true",
                           help="the review route was approved with the pipeline that left it pending")
    p_pending.add_argument("--wait", type=duration_arg, default=3600,
                           help="how long to wait for a free slot, default 60m")
    p_pending.add_argument("--review-timeout", type=duration_arg, default=None,
                           help="cap on each review run; default: the pipeline's own")
    p_pending.add_argument("--reviewer", choices=[CLAUDE_REVIEW],
                           help="add the fallback reviewer to the pending review route")
    p_pending.add_argument("--allow-claude-review", action="store_true",
                   help="the operator said yes to a Claude review for this task (the fallback reviewer)")
    p_pending.set_defaults(f=cmd_review_pending)


def add_route_parser(sub):
    p_route = sub.add_parser("route")
    p_route.add_argument("--role", required=True, choices=sorted(EXECUTOR_ROUTES))
    p_route.add_argument("--open-design", action="store_true",
                         help="the card leaves a design decision open, or touches concurrency, "
                              "security or a migration")
    p_route.add_argument("--json", action="store_true")
    p_route.set_defaults(f=cmd_route)


def add_profiles_parser(sub):
    p_profiles = sub.add_parser("profiles")
    p_profiles.add_argument("--host", help="also show which executors are ready on this host")
    p_profiles.set_defaults(f=cmd_profiles)


def add_remote_clean_parser(sub):
    p_clean = sub.add_parser("remote-clean")
    p_clean.add_argument("--host", required=True)
    p_clean.add_argument("--id")
    p_clean.add_argument("--cwd", default=".")
    p_clean.add_argument("--project")
    p_clean.add_argument("--wait", type=duration_arg, default=3600, help="seconds, or a number with a unit: 300, 300s, 90m, 2h")
    p_clean.add_argument("--timeout", type=duration_arg, default=600, help="seconds, or a number with a unit: 300, 300s, 90m, 2h")
    p_clean.set_defaults(f=cmd_remote_clean)


def install_signal_handlers():
    def interrupted(signum, frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    signal.signal(signal.SIGHUP, interrupted)


def normalize_timeout_args(a):
    """Round the caps to whole seconds and refuse one below the minimum."""
    if a.cmd not in ("run", "pipeline"):
        return
    # Whole seconds for the caps (the remote path passes them on a command line).
    for name in ("timeout", "review_timeout", "wait"):
        value = getattr(a, name, None)
        if value is not None:
            setattr(a, name, int(-(-value // 1)))
    for name in ("timeout", "review_timeout"):
        value = getattr(a, name, None)
        if value is not None and value < MIN_TIMEOUT_S and not a.allow_short_timeout:
            usage_error(
                f"--{name.replace('_', '-')} {value} is {value} seconds: a time without a unit is in "
                "seconds (write 90m or 2h for longer); pass --allow-short-timeout if you mean it")


def main():
    reject_removed_profile()
    ap = argparse.ArgumentParser(prog="delegate.py")
    sub = ap.add_subparsers(dest="cmd", required=True)
    add_run_parser(sub)
    add_pipeline_parser(sub)
    add_pause_parser(sub)
    add_resume_parser(sub)
    add_status_parser(sub)
    add_kill_parser(sub)
    add_record_parser(sub)
    add_report_parser(sub)
    add_peak_parser(sub)
    add_review_pending_parser(sub)
    add_route_parser(sub)
    add_profiles_parser(sub)
    add_remote_clean_parser(sub)
    install_signal_handlers()
    a = ap.parse_args()
    normalize_timeout_args(a)
    try:
        a.f(a)
    except (PausedError, SlotTimeoutError) as exc:
        message = f"no free {exc.executor} slot (slot wait timed out)" if isinstance(exc, SlotTimeoutError) else str(exc)
        print(f"delegate: {message}", file=sys.stderr)
        sys.exit(3 if isinstance(exc, PausedError) else 4)


if __name__ == "__main__":
    main()

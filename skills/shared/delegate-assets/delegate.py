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
  config    show, read, check or write the layered route config (user, project,
            project-local, each overriding the one before).
  profiles  list configured profiles and whether each executor CLI is available.
  remote-gc     free what old remote checkouts hold on a host (with --host).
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
    _strict_opencode_access, _strict_agy_access, _policy_access, _policy_codex_access, _policy_opencode_access,
    _policy_agy_access, flatten_git_global, guard_argv, BuildRequest, _access_context,
    access_policy, build_argv,
)
from delegate_lib.availability import (
    run_output_paths, parse_reset, cooldown_s, run_end, agy_pool,
    limit_key, agy_claude_model, parse_utc, agy_quota, provider_limits,
    quota_summary, usable, order_route, review_warning, executor_route,
    availability, cmd_route, cheap_reviewer,
)
from delegate_lib.watch import (
    add_watch_parser,
)
from delegate_lib.cheap_grant import (
    add_cheap_review_parser, apply_cheap_review_grant,
)
from delegate_lib.checkpoint import (
    output_tail, CheckpointSpec, write_checkpoint, find_resume,
)
from delegate_lib.config import (
    REMOTE_GC_DEFAULT_AGE_S,
    HOME, LOG, RUNNING, RUNNING_REMOTE, REMOTE_ACTIVE_FALLBACK_S,
    PAUSED, PENDING, NO_CAPACITY, DEFAULT_PEAK_WINDOWS, CODEX_MODEL,
    FLASH_MODEL, MUSE_MODEL, OPENCODE_MODELS, OPENCODE_FAMILIES, TRAINS_ON_REQUESTS,
    OPENCODE_MODEL, LIMIT_RE, AGY_DENIED_RE, CLAUDE_MODEL, CLAUDE_REVIEW, CLAUDE_REVIEWS, RISKS,
    REVIEW_CLASSES,
    CLAUDE_LIMIT_RE, RESET_ZONE_RE, MODELS, AGY_POOLS, AGY_POOL_PATTERNS,
    AGY_BUCKET_POOLS, AGY_QUOTA_TIMEOUT_S, AGY_OPUS_MAX_INPUT_BYTES, OVER_MODEL_CAP, EXECUTOR_FLAGS,
    MAX_REVIEW_INPUT_BYTES, REMOTE_BASE_DEFAULT, REMOTE_POLICY_ROOT, REMOTE_BASE_PLACEHOLDER, REMOTE_RESULT_PREFIX,
    MAX_ARG_BYTES, ARGV_PROMPT_EXECUTORS, FORBIDDEN_ARGV_FLAGS, ORPHAN_GRACE_S, ORPHAN_POLL_S,
    ORPHAN_POLL_WINDOW_S, ORPHAN_POLL_SLOW_S, ORPHAN_PS_TIMEOUT_S, PR_SET_CHILD_SUBREAPER, PR_GET_CHILD_SUBREAPER,
    ORPHAN_SAMPLE, ORPHAN_SAMPLE_CHARS, DEFAULT_TIMEOUT_S, DEFAULT_IDLE_TIMEOUT_S, DEFAULT_GATE_TIMEOUT_S, MIN_TIMEOUT_S,
    PROGRESS_POLL_S, RESUME_TAIL_LINES, CHECKPOINT_SUFFIX, STOP_REASONS, RUN_OUTPUT_SUFFIXES,
    ALIASES, REVIEW_PROFILES, FLASH_PROFILES, FAMILIES, FAMILIES_TEXT,
    REMOVED_PROFILES, REMOVED_PROFILE_MESSAGE, EXECUTOR_ROUTES, OPEN_DESIGN_ROUTE,
    REVIEW_ROUTES, RESET_AT_RE, RESET_AT_DATE_RE, MONTHS, RESET_IN_RE,
    DEFAULT_COOLDOWN_S, LIMIT_CLEARED_BY, ROLES, GATE, DELIVERED,
    DEFAULT_MAX_SLOTS, ATTRIBUTION, MILESTONE_RE, REPO_PART_RE, AGY_GIT_GLOBAL_LIMIT,
    CLAUDE_LOGIN_RE, REMOTE_INTEGRATION_IDS, REMOTE_RUN_MARKER, REMOTE_WORK_MARKER, RESUME_SECTION,
    EXECUTOR_SENTENCE, REVIEWER_SENTENCE, REVIEW_RETRY, MAJOR_VERDICT_RE, NOT_CLOSED,
)
from delegate_lib.core import (
    now, parse_peak_windows, in_peak, local_machine, milestone_arg,
    repo_from_url, common_dir_path, repo_identity, set_attribution, append,
    git, git_bytes, tree_snapshot, find_optional, find,
    is_within, unique_paths, git_common_dir, usage_error,
)
from delegate_lib.failures import (
    claude_limit, review_complete, review_severity_fields, classify_failure, has_provider_limit,
    claude_login_help, claude_login, claude_login_problem, child_environment, claude_login_missing,
    agy_denied_permission, FailureInput, check_claude_login,
)
from delegate_lib.findings import (
    compute_severity, answer_problems, card_answer, answers_summary, read_answers,
    finding_dup_target, finding_dup_circular, finding_dup_reason, classify_finding, classify_findings,
    computed_summary, reviewer_finding, parse_review,
)
from delegate_lib.runner_version import unreleased_warning
from delegate_lib.gate_host import (
    GateSpec, run_gate,
)
from delegate_lib.fix_round import (
    observed_gate, runner_commit, fix_card_text, followup_card_text,
    major_verdicts, StepRequest, FixRoundRequest, FixReview, fix_round,
    _fix_round_start, _fix_route, _fix_commit, _fix_gate, _fix_review_setup,
    _run_fix_review,
)
from delegate_lib.skill_review import add_review_parser
from delegate_lib.local_run import (
    _run_local_executor, _local_outcome, _local_run_record, _complete_local_run, execute_run,
    cmd_run, _publish_slot, _acquire_and_wait, _cleanup_local_run, _checkpoint_stopped_run,
)
from delegate_lib.model_policy import (
    check_model_allowed, check_review_family, check_claude_review, check_agy_claude, claude_last,
)
from delegate_lib.orchestrator_fix import (
    cmd_pipeline_entry,
)
from delegate_lib.pending_review import (
    PendingReview, list_pending_reviews, load_pending_review, pending_context, pending_route,
    pending_run_step, run_pending_route, pending_fix, pending_summary, pending_record,
    cmd_review_pending,
)
from delegate_lib.pipeline import (
    VerdictInput, pipeline_verdict, PipelineState, pipeline_route_pair, check_pipeline_routes,
    order_pipeline_routes, build_pipeline_state, pipeline_attempt, executor_exhausted_error, run_pipeline_executor,
    run_pipeline_commit, run_pipeline_gate, pipeline_pending_file, review_exhausted_error,
)
from delegate_lib.pipeline_review import (
    run_pipeline_review, pipeline_fix_round, pipeline_attempt_lines, pipeline_gate_line, trim_pipeline_lines,
    pipeline_summary, pipeline_record, cmd_pipeline,
)
from delegate_lib.process import (
    group_alive, child_exited, ParentGone, Stalled, duration_arg,
    ProgressWatch, wait_for_exit, terminate_process, stop_process, ProcessTracker,
)
from delegate_lib.prompts import (
    read_severity_rubric, fenced, read_attachment, diff_exclude_arg, compose_prompt,
)
from delegate_lib.records import (
    EXCEPTION_KINDS, cmd_exception, cmd_record, cmd_report, cmd_usage, finding_result_arg,
)
from delegate_lib.remote_protocol import (
    RemoteError, remote_runner_cmd, remote_cli, remote_doctor, remote_checks,
    remote_integration_id, remote_ready, remoteify, remote_access_policy, resolve_remote_access,
    safe_remote_name, remote_task_dir, remote_base_rel, remote_delegate_ref, _shell_remote_var,
    remote_exec_script, RemoteDriverScript, _driver_header, _driver_run_id, _driver_checkout,
    _driver_execute, remote_driver_script, remote_run_marker, remote_work_marker, remote_kill,
    remote_stop, _kill_limit, _remote_record_failure, _copy_result,
)
from delegate_lib.remote_clean import cmd_remote_clean
from delegate_lib.remote_gc import cmd_remote_gc
from delegate_lib.process import age_arg
from delegate_lib.remote_run import (
    execute_remote_run, _execute_remote_run, _remote_failure, _remote_outcome, _remote_run_record,
    _remote_result, RemoteRunRequest, MergeOutcome, RemoteOutcome, RemoteRun,
    _discover_remote_id, _stop_remote_process, _prepare_remote, _stage_remote_payload, _sync_remote_payload,
    _start_remote_process, _send_remote, _read_remote_outcome, _remote_kept_record, _remote_early_stop,
    _read_remote_meta, _pull_remote_result, _merge_remote_result, _remote_commit_error, _cleanup_remote_run,
    _terminate_remote_process, _cleanup_remote_local, _cleanup_temp,
)
from delegate_lib.review_routes import (
    pending_files, first_reviewer_back, canonical_route,
)
from delegate_lib.route_review import cmd_any_route
from delegate_lib.route_config import (
    add_config_parser,
)
from delegate_lib.review_summary import (
    review_findings, review_summary, review_pipeline_fields, conclude, final_lines,
    fix_step_lines, reviews_summary, fix_record,
)
from delegate_lib.run_setup import (
    _prepare_prompt, _dispatch_remote, RunOptions, RunIdentity, PromptSetup,
    RunSetup, LocalRun, LocalOutcome, _resolve_run_identity, _prepare_run_paths,
    _record_input_failure, _prepare_local_run,
)
from delegate_lib.scope import split_patterns
from delegate_lib.severity_data import (
    TOTAL_RE, FINDINGS_RE, FINDING_LINE_RE, FINDING_ID_RE, ANOTHER_FINDING,
    A_QUOTE, SeverityRow, SeverityRubric, SEVERITY_RUBRIC, COUNTED,
    ANSWER_RE, QUOTE_MARKS,
)
from delegate_lib.slots import (
    get_max_slots, is_pid_alive, process_identity, slot_owned, runner_gone,
    record_lost_runner, remote_active_state, RemoteActiveSpec, new_remote_active, PausedError,
    SlotTimeoutError, exception_reason, check_paused, is_paused, SlotLock,
    _clean_stale_slots, _clean_stale_remote, get_active_remote, publish_remote_active, remove_remote_active,
    _get_active_slots, clean_stale_slots, get_active_slots, RemoteActiveLock,
)
from delegate_lib.status import (
    cmd_pause, cmd_resume, active_runs, print_run_status, read_run_records,
    provider_limit_state, collect_provider_limits, print_provider_limits, print_orphan_warning, cmd_status,
    cmd_kill, format_access, cmd_profiles,
)
from delegate_lib.ws_cli import (
    add_workstream_parser,
)
from delegate_lib import prompts


def severity_rubric_path():
    """severity-rubric.md beside this file, in the repository and in an install."""
    return Path(__file__).resolve().parent / "severity-rubric.md"


# Bind the entry point locator without importing the entry point from the package.
prompts.severity_rubric_path = severity_rubric_path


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
                   help="stop a run that shows no progress for this long, default 20m; "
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
                   help="the operator said yes to the cheap reviewer (claude-review or claude-haiku-review) for this task")
    r.add_argument("--cheap-review-grant", metavar="SCOPE", help="the operator's yes to the cheap reviewer, recorded once for this session or batch "
                        "with `cheap-review allow --scope <name>`; stands for --allow-claude-review")
    r.add_argument("--allow-muse", action="store_true", help="the operator asked for Muse by name after seeing its warning (low measured "
                        "quality; Meta trains on the data); without it a Muse run is refused")
    r.add_argument("--author-family", choices=FAMILIES,
                   help="family of the model that wrote the code; required for a review")
    add_operator_reason(r)
    r.set_defaults(f=cmd_run)


def add_operator_reason(parser):
    parser.add_argument("--operator-reason", metavar="WHY",
                        help="why the operator wants another correction of a card that already had one; "
                             "required when --id is a -FIX of a card already corrected")


def add_pipeline_consent(pipe):
    """The flags that carry something the operator said yes to."""
    pipe.add_argument("--allow-claude-review", action="store_true",
                      help="the operator said yes to the cheap reviewer for this task")
    pipe.add_argument("--cheap-review-grant", metavar="SCOPE", help="the operator's yes to the cheap reviewer, recorded once for this session or batch "
                        "with `cheap-review allow --scope <name>`; stands for --allow-claude-review")
    pipe.add_argument("--allow-muse", action="store_true", help="the operator asked for Muse by name after seeing its warning (low measured "
                        "quality; Meta trains on the data); without it a Muse run is refused")
    add_operator_reason(pipe)


def add_pipeline_parser(sub):
    pipe = sub.add_parser("pipeline")
    # The explicit form still needs these; a workstream card fills them instead.
    # They are validated after parsing, so the usage error keeps its shape.
    pipe.add_argument("--id")
    pipe.add_argument("--task")
    pipe.add_argument("--role", choices=["implement", "fix", "mechanical", "test"])
    pipe.add_argument("--cwd")
    pipe.add_argument("--card")
    pipe.add_argument("--route",
                      help="executor route; default: the layered route config (`config show`)")
    pipe.add_argument("--base", metavar="COMMIT",
                      help="route orchestrator only: the commit your work starts from; default with "
                           "--workstream: the merge base with the integration branch")
    pipe.add_argument("--fix-done", action="store_true",
                      help="route orchestrator only: the majors of the review of --id are fixed and "
                           "committed; run the gate and the one follow-up review of the fix")
    pipe.add_argument("--gate")
    pipe.add_argument("--review-card")
    pipe.add_argument("--review-route",
                      help="review route; default: the layered route config (`config show`)")
    pipe.add_argument("--review-class", choices=REVIEW_CLASSES, default="logic",
                      help="what kind of review the card needs: fidelity (a screen against an "
                           "approved design or a document against its source: only a reviewer with "
                           "a shell reviews it), logic (default), mechanical (a logic review whose "
                           "route puts the cheap reviewer first)")
    pipe.add_argument("--risk", choices=RISKS, default="normal",
                      help="high: open design, concurrency, security, a migration, data, or a "
                           "diff above 300 lines; recorded on the pipeline record (the review "
                           "route does not change)")
    pipe.add_argument("--workstream", help="run a card of this workstream: the item fills "
                                           "--id, --task, --role, --cwd, --card, --route, "
                                           "--gate, --review-card and --review-route")
    pipe.add_argument("--item", help="id of the workstream card to run")
    pipe.add_argument("--resume-interrupted", action="store_true",
                      help="continue a card whose last run started and never ended")
    pipe.add_argument("--review-attach", action="append", default=[])
    pipe.add_argument("--diff-exclude", action="append", default=[], type=diff_exclude_arg, metavar="PATHSPEC",
                      help="leave this git pathspec out of every review diff of the pipeline (repeatable)")
    pipe.add_argument("--files", action="extend", type=split_patterns, default=[], metavar="PATTERN",
                      help="a file the card may change (repeatable, or several with commas); with a changed "
                           "file that matches none of them the gate and the review still run and the pipeline "
                           "ends scope_violation")
    pipe.add_argument("--forbidden-path", action="extend", type=split_patterns, default=[], metavar="PATTERN",
                      help="a file the card must not change (repeatable, or several with commas); a changed "
                           "file that matches one ends the pipeline scope_violation before the gate, even when "
                           "it also matches --files")
    pipe.add_argument("--timeout", type=duration_arg, default=DEFAULT_TIMEOUT_S,
                      help="cap on each executor run, default 240m; the gate has --gate-timeout (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    pipe.add_argument("--gate-timeout", type=duration_arg, default=DEFAULT_GATE_TIMEOUT_S,
                      help="cap on each host gate, default 90m; at the cap the gate and every process "
                           "it started are killed and the record says gate_timed_out "
                           "(seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    pipe.add_argument("--gate-retries", type=int, choices=range(0, 4), metavar="N",
                      help="how many times a failed gate (not a timed-out one) runs again on the same "
                           "HEAD after the machine is quiet, default 1; a gate that passes on a repeat "
                           "is recorded gate_flaky; 0 turns the repeat off")
    pipe.add_argument("--review-timeout", type=duration_arg,
                      help="cap on each review run, default: --timeout (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    pipe.add_argument("--idle-timeout", type=duration_arg, default=DEFAULT_IDLE_TIMEOUT_S,
                      help="stop a run that shows no progress for this long, default 20m; "
                           "0 turns the idle limit off (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    pipe.add_argument("--allow-short-timeout", action="store_true",
                      help="accept a --timeout or --review-timeout below 60 seconds")
    pipe.add_argument("--wait", type=duration_arg, default=3600,
                      help="how long to wait for a free slot, default 60m (seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    pipe.add_argument("--out")
    pipe.add_argument("--project")
    pipe.add_argument("--confirmed", action="store_true")
    pipe.add_argument("--access", choices=["policy", "strict"], default="policy",
                      help="policy (default) or strict (no network, nothing outside the worktree)")
    pipe.add_argument("--host", help="run every executor and reviewer on this remote-runner host")
    pipe.add_argument("--milestone", type=milestone_arg,
                      help="id of the project milestone this pipeline works for, recorded as "
                           "`milestone` on its record and on every run it launches")
    add_pipeline_consent(pipe)
    pipe.set_defaults(f=cmd_pipeline_entry)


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
    v.add_argument("--cwd", help="the repository the verdict belongs to; default: the current directory")
    v.add_argument("--gate-host", required=True, choices=GATE)
    v.add_argument("--gate-claim", choices=GATE); v.add_argument("--delivered", required=True, choices=DELIVERED)
    v.add_argument("--review-by"); v.add_argument("--review-rounds", type=int)
    v.add_argument("--findings-major", type=int); v.add_argument("--findings-medium", type=int)
    v.add_argument("--findings-minor", type=int)
    v.add_argument("--majors-confirmed", type=int,
                   help="how many major findings of --review-by the orchestrator confirmed in the code")
    v.add_argument("--majors-false", type=int,
                   help="how many major findings of --review-by were false positives; "
                        "`report` gives the hit rate per reviewer")
    v.add_argument("--finding", action="append", default=[], type=finding_result_arg, metavar="ID=RESULT",
                   help="what became of one finding of --review-by: F01=confirmed, F02=false or "
                        "F03=fixed (repeatable)")
    v.add_argument("--rework", choices=["none", "small", "large"], default="none")
    v.add_argument("--deviation"); v.add_argument("--note")
    v.set_defaults(f=cmd_record)


def add_exception_parser(sub):
    e = sub.add_parser("exception", help="record work done without the runner, or with an unreleased runner")
    e.add_argument("--id", required=True, help="the task the exception covers")
    e.add_argument("--reason", required=True, help="why the work did not go through the runner")
    e.add_argument("--kind", choices=EXCEPTION_KINDS, default="no_runner",
                   help="no_runner (default): the session implemented it itself; unreleased_runner: "
                        "a runner that is not a published release ran it; other")
    e.add_argument("--task", help="what the work was")
    e.add_argument("--implemented-by", help="who did the work: a model or a person")
    e.add_argument("--cwd", help="the repository the exception belongs to; default: the current directory")
    e.set_defaults(f=cmd_exception)


def add_usage_parser(sub):
    u = sub.add_parser("usage", help="record the plan's usage at the start or the end of a batch")
    u.add_argument("--batch", required=True, help="the batch (leva) the point belongs to")
    u.add_argument("--point", required=True, choices=["start", "end"])
    u.add_argument("--weekly-pct", type=float, required=True,
                   help="the weekly limit used, in percent, as the host's meter shows it (get_usage)")
    u.add_argument("--context-pct", type=float, help="the session's context window used, in percent")
    u.add_argument("--context-tokens", type=int, help="the session's context window used, in tokens")
    u.add_argument("--source", default="get_usage", help="where the numbers come from, default get_usage")
    u.add_argument("--note")
    u.add_argument("--cwd", help="the repository the batch works in; default: the current directory")
    u.set_defaults(f=cmd_usage)


def add_report_parser(sub):
    sub.add_parser("report").set_defaults(f=cmd_report)


def add_peak_parser(sub):
    sub.add_parser("peak").set_defaults(f=lambda a: print("peak" if in_peak() else "off-peak"))


def add_review_pending_parser(sub):
    p_pending = sub.add_parser("review-pending")
    p_pending.add_argument("--id", help="finish the review of this task; without it, list what is pending")
    p_pending.add_argument("--drop", metavar="ID",
                           help="give up the pending review of this task: the file goes and the log "
                                "keeps a pending_dropped record with --reason")
    p_pending.add_argument("--reason", help="why the pending review is dropped (required with --drop)")
    p_pending.add_argument("--project")
    p_pending.add_argument("--confirmed", action="store_true",
                           help="the review route was approved with the pipeline that left it pending")
    p_pending.add_argument("--wait", type=duration_arg, default=3600,
                           help="how long to wait for a free slot, default 60m")
    p_pending.add_argument("--review-timeout", type=duration_arg, default=None,
                           help="cap on each review run; default: the pipeline's own")
    p_pending.add_argument("--reviewer", choices=list(CLAUDE_REVIEWS),
                           help="add the cheap reviewer to the pending review route")
    p_pending.add_argument("--allow-claude-review", action="store_true",
                   help="the operator said yes to the cheap reviewer for this task")
    p_pending.add_argument("--cheap-review-grant", metavar="SCOPE", help="the operator's yes to the cheap reviewer, recorded once for this session or batch "
                        "with `cheap-review allow --scope <name>`; stands for --allow-claude-review")
    p_pending.add_argument("--allow-muse", action="store_true", help="the operator asked for Muse by name after seeing its warning (low measured "
                        "quality; Meta trains on the data); without it a Muse run is refused")
    p_pending.set_defaults(f=cmd_review_pending)


def launches(a):
    """True for the commands that launch an executor or a reviewer: `run`,
    `pipeline` and `review-pending --id`. Listing or dropping pending reviews,
    `status` (which has its own `runner:` line) and the other reads do not
    print the unreleased-runner warning."""
    if a.cmd in ("run", "pipeline", "review"):
        return True
    return a.cmd == "review-pending" and bool(a.id) and not a.drop


def add_route_parser(sub):
    p_route = sub.add_parser("route")
    p_route.add_argument("--role", required=True, choices=sorted([*EXECUTOR_ROUTES, "review"]),
                         help="the role of the card; review prints only who reviews each family's work")
    p_route.add_argument("--author-family", choices=FAMILIES,
                         help="with --role review: only the route for the work of this family")
    p_route.add_argument("--open-design", action="store_true",
                         help="the card leaves a design decision open, or touches concurrency, "
                              "security or a migration (implies --risk high)")
    p_route.add_argument("--risk", choices=RISKS, default="normal",
                         help="high: open design, concurrency, security, a migration, data, or a "
                              "diff above 300 lines; picks the stronger cheap reviewer")
    p_route.add_argument("--review-class", choices=REVIEW_CLASSES, default="logic",
                         help="what kind of review the card needs: fidelity (a screen against an "
                              "approved design or a document against its source: only a reviewer "
                              "with a shell reviews it), logic (default), mechanical (a logic review "
                              "whose route puts the cheap reviewer first)")
    p_route.add_argument("--cwd", default=".",
                         help="the repository to resolve the project layers for")
    p_route.add_argument("--orchestrator-family", choices=FAMILIES, default=None,
                         help="family of the model orchestrating this session; the config's "
                              "orchestrator_family fills it when the flag is absent, else anthropic; "
                              "it decides the cheap reviewer")
    p_route.add_argument("--json", action="store_true")
    p_route.set_defaults(f=cmd_any_route)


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


def add_remote_gc_parser(sub):
    p_gc = sub.add_parser("remote-gc")
    p_gc.add_argument("--host", required=True)
    p_gc.add_argument("--project")
    p_gc.add_argument("--older-than", type=age_arg, default=REMOTE_GC_DEFAULT_AGE_S,
                      help="remove a checkout untouched for this long, default 7d "
                           "(seconds, or a number with a unit: 7d, 300, 90m, 2h)")
    p_gc.add_argument("--include-dirty", action="store_true",
                      help="also remove an old checkout that still has uncommitted changes")
    p_gc.add_argument("--dry-run", action="store_true",
                      help="report the action each checkout would get; change nothing")
    p_gc.add_argument("--cwd", default=".")
    p_gc.add_argument("--wait", type=duration_arg, default=3600,
                      help="how long to wait for capacity, default 60m "
                           "(seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    p_gc.add_argument("--timeout", type=duration_arg, default=2 * 3600,
                      help="cap on the host run, default 2h "
                           "(seconds, or a number with a unit: 300, 300s, 90m, 2h)")
    p_gc.set_defaults(f=cmd_remote_gc)



def install_signal_handlers():
    def interrupted(signum, frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    signal.signal(signal.SIGHUP, interrupted)


def normalize_timeout_args(a):
    """Round the caps to whole seconds and refuse one below the minimum."""
    if a.cmd not in ("run", "pipeline", "review"):
        return
    # Whole seconds for the caps (the remote path passes them on a command line).
    for name in ("timeout", "review_timeout", "gate_timeout", "wait"):
        value = getattr(a, name, None)
        if value is not None:
            setattr(a, name, int(-(-value // 1)))
    for name in ("timeout", "review_timeout", "gate_timeout"):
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
    add_exception_parser(sub)
    add_usage_parser(sub)
    add_peak_parser(sub)
    add_review_pending_parser(sub)
    add_route_parser(sub)
    add_config_parser(sub)
    add_profiles_parser(sub)
    add_remote_clean_parser(sub)
    add_remote_gc_parser(sub)
    add_workstream_parser(sub)
    add_cheap_review_parser(sub)
    add_review_parser(sub, duration_arg, DEFAULT_TIMEOUT_S)
    add_watch_parser(sub)
    install_signal_handlers()
    a = ap.parse_args()
    if launches(a):
        warning = unreleased_warning()
        if warning:
            print(warning, file=sys.stderr)
    normalize_timeout_args(a)
    apply_cheap_review_grant(a)
    try:
        a.f(a)
    except (PausedError, SlotTimeoutError) as exc:
        message = f"no free {exc.executor} slot (slot wait timed out)" if isinstance(exc, SlotTimeoutError) else str(exc)
        print(f"delegate: {message}", file=sys.stderr)
        sys.exit(3 if isinstance(exc, PausedError) else 4)


if __name__ == "__main__":
    main()

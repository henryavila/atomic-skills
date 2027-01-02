from pathlib import Path
import json
import os
import shutil
import signal
import subprocess
import sys
import time

from delegate_lib.access import (
    flatten_git_global,
)
from delegate_lib.checkpoint import (
    CheckpointSpec, write_checkpoint,
)
from delegate_lib.config import (
    AGY_GIT_GLOBAL_LIMIT, ATTRIBUTION, CLAUDE_REVIEWS, FAMILIES_TEXT, HOME, RUNNING, model_variant, review_method,
)
from delegate_lib.core import (
    append, git, local_machine, now, set_attribution,
    tree_snapshot, usage_error,
)
from delegate_lib.failures import (
    FailureInput, agy_denied_permission, check_claude_login, check_claude_sandbox, child_environment,
    classify_failure, claude_login_help, claude_login_missing, error_exit_fields, review_severity_fields,
)
from delegate_lib.claude_output import split_claude_output
from delegate_lib.claude_sandbox import claude_sandbox, sandbox_help
from delegate_lib.queues import waiting_marker
from delegate_lib.outside import (
    outside_changes, outside_snapshot,
)
from delegate_lib.process import (
    ParentGone, ProgressWatch, Stalled, stop_process, terminate_process,
    wait_for_exit,
)
from delegate_lib.prompts import check_diff_range
from delegate_lib.review_checkout import ISOLATED_NOTE, checkout_at, resolve_range
from delegate_lib.run_setup import (
    LocalOutcome, RunOptions, _dispatch_remote, _prepare_local_run, _prepare_prompt,
    _prepare_run_paths, _record_input_failure, _refuse_incompatible_cli, _refuse_no_sandbox,
    _resolve_run_identity, review_facts,
)
from delegate_lib.slots import (
    SlotLock, SlotTimeoutError, _get_active_slots, check_paused, process_identity,
)
from delegate_lib.fix_cards import refuse_repeated_fix
from delegate_lib.telemetry import codex_usage
from delegate_lib.ws_limits import refuse_outside_workstream


OUTSIDE_KEYS = ("branches_new", "branches_moved", "worktrees_new")


def _outside_changed(outside):
    return bool(outside) and any(outside.get(key) for key in OUTSIDE_KEYS)


def _publish_slot(run):
    """Write this run's slot file atomically under the caller's slot lock."""
    setup, identity = run.setup, run.setup.identity
    method = review_method(identity.family, setup.role, setup.options.review_method)
    run.slot_file = RUNNING / f"{identity.executor}-{setup.task_id}-{run.p.pid}.json"
    run.slot_data = {
        "id": setup.task_id,
        "project": setup.project,
        "profile": identity.profile,
        "role": setup.role,
        "cwd": str(Path(setup.cwd).resolve()),
        # The id this run launched. The catalogue may resolve another one by the
        # time a lost runner is recorded; the slot keeps the launched model.
        "model": identity.model,
        **({"review_method": method} if method else {}),
        "machine": local_machine(),
        **ATTRIBUTION,
        "pid": run.p.pid,
        "pgid": run.p.pid,
        "started": run.started,
        "process_start": process_identity(run.p.pid) or f"unreaped:{os.getpid()}:{run.p.pid}",
        "runner_pid": os.getpid(),
        "runner_start": process_identity(os.getpid()),
    }
    slot_tmp = run.slot_file.with_suffix(".tmp")
    slot_tmp.write_text(json.dumps(run.slot_data, ensure_ascii=False))
    os.replace(slot_tmp, run.slot_file)


def _acquire_and_wait(run):
    """Poll for a free slot, start the executor under it, and wait for its exit or a stop."""
    setup, options, identity = run.setup, run.setup.options, run.setup.identity
    executor, cwd, task_id = identity.executor, setup.cwd, setup.task_id
    parent_pid = os.getppid()
    if executor == "agy":
        run.git_global = flatten_git_global(cwd, task_id)
        if run.git_global is not None:
            setup.policy["env"]["GIT_CONFIG_GLOBAL"] = str(run.git_global)
            setup.policy["access"]["limits"].append(AGY_GIT_GLOBAL_LIMIT)
    with open(setup.stdout, "w") as so, open(setup.stderr, "w") as se:
        # While it waits, the run shows in its executor's queue (`status`).
        with waiting_marker(identity, setup):
            while True:
                check_paused()
                if os.getppid() != parent_pid:
                    raise ParentGone()
                with SlotLock():
                    active = _get_active_slots(executor)
                    if len(active) < run.max_slots:
                        check_paused()
                        run.snap0 = tree_snapshot(cwd)
                        # SlotLock is held here and flock is not re-entrant.
                        run.outside0 = (outside_snapshot(cwd, slots_locked=True)
                                        if setup.role != "review" else {})
                        run.head0 = run.snap0[0]
                        run.dirty_before = bool(run.snap0[1])
                        run.started = now().isoformat(timespec="microseconds")
                        run.t0 = time.monotonic()
                        run.wait_duration_s = run.t0 - run.queued_at
                        # A policy that names a scratch directory (the Claude
                        # reviewer) runs the child there: the sandbox always lets
                        # a command write its working directory and $TMPDIR, so
                        # the runner makes that directory and lets PWD name it.
                        launch_cwd = setup.policy.get("launch_cwd") or cwd
                        scratch = setup.policy.get("scratch")
                        if scratch:
                            Path(scratch).mkdir(parents=True, exist_ok=True)
                        child_env = child_environment(executor, os.environ, setup.policy["env"],
                                                     launch_cwd)
                        run.p = subprocess.Popen(
                            run.argv, cwd=launch_cwd, stdout=so, stderr=se,
                            stdin=run.si if run.si is not None else subprocess.DEVNULL,
                            start_new_session=True, env=child_env,
                        )
                        setup.tracker.watch(run.p.pid)
                        _publish_slot(run)
                        break

                if time.time() >= run.deadline:
                    raise SlotTimeoutError(executor)
                remaining = run.deadline - time.time()
                time.sleep(min(5.0, max(0.05, remaining)))

        try:
            # Built inside the try: it runs git, and a stop signal that lands
            # there must still end the executor and write the record.
            run.progress = ProgressWatch(cwd, run.progress_files, options.idle_timeout,
                                         run.slot_file, run.slot_data)
            run.progress.track_group(run.p.pid)
            wait_for_exit(run.p, options.timeout, parent_pid=parent_pid,
                          tracker=setup.tracker, progress=run.progress)
            run.exit_seen = True
        except ParentGone:
            # The orchestrator's background task (or the parent shell) went
            # away. Poll before TERM so the last detached child is known.
            run.orphan_failure = "orphaned"
            setup.tracker.poll(force=True)
            terminate_process(run.p)
        except (KeyboardInterrupt, SystemExit) as exc:
            run.orphan_failure = "interrupted"
            run.interrupted_exc = exc
            setup.tracker.poll(force=True)
            terminate_process(run.p)
        except (subprocess.TimeoutExpired, Stalled) as stop:
            run.stalled = isinstance(stop, Stalled)
            run.timed_out = not run.stalled
            setup.tracker.poll(force=True)
            try:
                os.killpg(run.p.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                pass
            try:
                wait_for_exit(run.p, 10, tracker=setup.tracker)
                run.exit_seen = True
            except subprocess.TimeoutExpired:
                pass


def _cleanup_local_run(run):
    """Reap the executor, drop its slot and sweep every descendant it left."""
    setup = run.setup
    # Reap and removal are one locked transition: kill can trust the runner
    # identity while Darwin hides the unreaped zombie's start time.
    try:
        with SlotLock():
            try:
                if run.p is not None:
                    # The normal exit already forced its snapshot in
                    # wait_for_exit; the stalled paths force one here
                    # before the group kill.
                    if not run.exit_seen:
                        setup.tracker.poll(force=True)
                    stop_process(run.p)
            finally:
                if run.slot_file and (run.p is None or run.p.returncode is not None):
                    run.slot_file.unlink(missing_ok=True)
                    run.slot_file.with_suffix(".tmp").unlink(missing_ok=True)
    finally:
        try:
            # Runs on success, failure, timeout, stop and the orphan watcher:
            # whatever the executor left outside its group ends here. The
            # sweep result is part of every record, including pending ones.
            # A normal exit already forced its poll; the other paths need
            # one more snapshot here before the sweep acts.
            setup.pending["orphans"] = setup.tracker.sweep(force_poll=not run.exit_seen)
        finally:
            if run.si is not None:
                run.si.close()
            if run.git_global is not None:
                try:
                    run.git_global.unlink(missing_ok=True)
                except OSError:
                    pass
            scratch = run.setup.policy.get("scratch")
            if scratch:
                # The run's `.claude/` folder and anything the sandbox let it
                # write live here; nothing outside it survives the run.
                shutil.rmtree(scratch, ignore_errors=True)


def _checkpoint_stopped_run(role, run):
    """Commit and note the work of a stopped implement run; a review keeps nothing."""
    stop_failure = run.orphan_failure or (
        "stalled" if run.stalled else "timeout" if run.timed_out else None)
    if not stop_failure or role == "review":
        return None
    spec = CheckpointSpec(run.setup.task_id, run.setup.cwd, run.setup.out_path, run.head0,
                          stop_failure, run.setup.options.timeout,
                          run.setup.options.idle_timeout, (run.setup.stdout, run.setup.stderr))
    try:
        return write_checkpoint(spec)
    except Exception as exc:  # the record must still be written
        return {"commit": None, "resume": None, "error": str(exc)[:300]}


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


# Executors whose answer is a file of its own: Codex writes it with `-o`, and
# the runner splits Claude Code's JSON result into it.
LAST_MESSAGE_EXECUTORS = ("codex", "claude")


def answer_file(setup):
    """The file that holds the executor's answer."""
    return setup.last_msg if setup.identity.executor in LAST_MESSAGE_EXECUTORS else setup.stdout


def _local_outcome(run, role, snap1, outside=None):
    """Classify the finished local run from the tree before and after it."""
    setup = run.setup
    head1 = snap1[0]
    review_wrote = role == "review" and snap1 != run.snap0
    answer = answer_file(setup)
    review_output = answer if role == "review" else None
    failure = run.orphan_failure or ("stalled" if run.stalled else classify_failure(
        FailureInput(run.timed_out, run.p.returncode,
                     answer if setup.identity.executor == "claude" else setup.stdout,
                     setup.stderr, review_wrote, review_output, setup.identity.executor)))
    if failure == "none" and role != "review" and snap1 == run.snap0 and _outside_changed(outside):
        failure = "wrote_outside_cwd"
    commits = (git(setup.cwd, "rev-list", "--count", f"{run.head0}..{head1}")
               if run.head0 and head1 else "")
    files = (git(setup.cwd, "diff", "--name-only", f"{run.head0}..{head1}")
             if run.head0 and head1 else "")
    return LocalOutcome(head1, bool(snap1[1]), failure,
                        role != "review" and head1 == run.head0 and snap1 != run.snap0,
                        commits, files)


def _local_run_record(task, role, run, outcome, outside=None):
    """Build the run record of a finished local run, in the log's key order."""
    setup, identity, options = run.setup, run.setup.identity, run.setup.options
    variant = model_variant(identity.model, role)
    method = review_method(identity.family, role, options.review_method)
    exit_fields = (error_exit_fields(run.p.returncode, setup.stdout, setup.stderr)
                   if outcome.failure == "error" else {})
    rec = {
        "kind": "run", "id": setup.task_id, "project": setup.project,
        "task": task, "role": role, "executor": identity.executor, "model": identity.model,
        **({"variant": variant} if variant else {}),
        **({"review_method": method} if method else {}),
        "family": identity.family, **review_facts(role, options), "user_confirmed": bool(options.confirmed),
        "started": run.started, "duration_s": round(time.monotonic() - run.t0),
        "exit_code": run.p.returncode, "timed_out": run.timed_out,
        "completed": now().isoformat(timespec="microseconds"),
        "wait_s": round(run.wait_duration_s, 3), "failure": outcome.failure,
        **exit_fields,
        "peak": run.peak, "base": run.head0[:10], "head": outcome.head1[:10],
        "commits": int(outcome.commits) if outcome.commits.isdigit() else 0,
        "files_changed": len([f for f in outcome.files.splitlines() if f]),
        "dirty_before": run.dirty_before, "dirty_after": outcome.dirty_after,
        "uncommitted": outcome.uncommitted,
        **({"outside_cwd": outside} if _outside_changed(outside) else {}),
        "card": str(Path(options.card).resolve()), "stdout": str(setup.stdout),
        "stderr": str(setup.stderr), "attempt": setup.attempt,
        **({"pipeline_step": options.pipeline_step} if options.pipeline_step is not None else {}),
        "prompt": str(setup.prompt),
        "access": setup.policy["access"], **setup.input_sizes,
        "orphans": setup.pending["orphans"],
    }
    if identity.executor in LAST_MESSAGE_EXECUTORS:
        rec["last_message"] = str(setup.last_msg)
    if run.claude_usage is not None:
        rec["usage"] = run.claude_usage
    elif identity.executor == "codex" and codex_usage(setup.stderr):
        rec["usage"] = codex_usage(setup.stderr)
    if role == "review" and outcome.failure == "none":
        rec.update(review_severity_fields(answer_file(setup)))
    if run.agy_log is not None:
        rec["agy_log"] = str(run.agy_log)
    if outcome.failure == "permission_denied":
        rec["denied_permission"] = agy_denied_permission(setup.stderr)
    if identity.executor == "claude":
        rec["fallback_reviewer"] = True
        if rec["failure"] == "error" and claude_login_missing(setup.last_msg):
            rec["hint"] = claude_login_help("Claude Code refused the local login")
            print(f"delegate: {rec['hint']}", file=sys.stderr)
        if rec["failure"] == "sandbox_unavailable":
            sandbox = claude_sandbox()
            rec["hint"] = (sandbox_help(identity.profile or "the Claude reviewer", sandbox)
                           if not sandbox["ok"] else
                           "Claude Code refused to start without a working sandbox; its stderr "
                           f"says why ({setup.stderr}). See code.claude.com/docs/en/sandbox-troubleshooting")
            print(f"delegate: {rec['hint']}", file=sys.stderr)
    if run.stalled:
        rec["idle_s"] = round(run.progress.idle_s())
    if options.resume:
        rec["resumed_from"] = setup.resumed_from
    return rec


def _complete_local_run(task, role, run):
    """Write the record of a finished local run and keep the signal exit semantics."""
    checkpoint = _checkpoint_stopped_run(role, run)
    snap1 = tree_snapshot(run.setup.cwd)
    outside = None
    if role != "review":
        outside = outside_changes(run.outside0, outside_snapshot(run.setup.cwd), run.setup.cwd)
    if run.setup.identity.executor == "claude":
        run.claude_usage = split_claude_output(run.setup.stdout, run.setup.last_msg)
    outcome = _local_outcome(run, role, snap1, outside)
    rec = _local_run_record(task, role, run, outcome, outside)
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
    refused = _refuse_incompatible_cli(setup) or _refuse_no_sandbox(setup)
    if refused is not None:
        return refused
    return _run_local_executor(task, role, setup)


def _standalone_review(a, launch):
    """Run a review of a range in a copy of its tip, so the caller's folder is free.

    A range with no tip compares with the working tree, and a remote run reads
    its own checkout: both stay in the folder they were given.
    """
    if a.role != "review" or not a.diff_range or a.host:
        return launch(a.cwd, a.card, a.diff_range, None)
    check_diff_range(a.diff_range)
    cwd = str(Path(a.cwd).resolve())
    diff_range, tip = resolve_range(cwd, a.diff_range)
    a.project = a.project or Path(git(cwd, "rev-parse", "--show-toplevel") or cwd).name
    with checkout_at(cwd, tip, always=True) as checkout:
        if not checkout.isolated:
            return launch(a.cwd, a.card, a.diff_range, None)
        out = Path(a.out or HOME / "delegate" / "out" / a.project).resolve()
        out.mkdir(parents=True, exist_ok=True)
        card = out / f"{a.id}.isolated-card.md"
        card.write_text(Path(a.card).read_text(encoding="utf-8") + ISOLATED_NOTE, encoding="utf-8")
        return launch(checkout.cwd, str(card), diff_range, tip)


def cmd_run(a):
    refuse_outside_workstream(a.role, a.cwd)
    if a.role != "review":
        project = a.project or Path(git(a.cwd, "rev-parse", "--show-toplevel") or a.cwd).name
        refuse_repeated_fix(a.id, project, a.operator_reason)
    if a.role == "review" and not a.author_family:
        usage_error("a standalone review needs --author-family <family of the model that wrote the "
                    f"work> ({FAMILIES_TEXT}): the reviewer is never of that family")
    if (a.profile in CLAUDE_REVIEWS and a.role == "review" and a.allow_claude_review and not a.host
            and a.author_family not in (None, "anthropic")):
        check_claude_sandbox(a.profile)
        check_claude_login()
    set_attribution(a.cwd, a.milestone)
    rec = _standalone_review(a, lambda cwd, card, diff_range, reviewed: execute_run(
        task_id=a.id, task=a.task, role=a.role, profile=a.profile,
        executor=a.executor, model=a.model, cwd=cwd, card=card,
        out=a.out, project=a.project, timeout=a.timeout,
        wait_s=getattr(a, "wait", 3600), attempt=a.attempt,
        confirmed=a.confirmed, allow_peak=a.allow_peak, diff_range=diff_range, attachments=a.attach,
        access_mode=a.access, host=a.host, idle_timeout=a.idle_timeout, resume=a.resume,
        allow_claude_review=a.allow_claude_review, allow_muse=a.allow_muse,
        author_family=a.author_family, reviewed_commit=reviewed,
        diff_exclude=a.diff_exclude,
    ))
    print(json.dumps(rec, ensure_ascii=False, indent=1))
    if rec["failure"] == "cli_incompatible":
        sys.exit(2)
    sys.exit(0 if rec["failure"] == "none" else 1)

import json, os, signal, subprocess, time

from delegate_lib.access import (
    flatten_git_global,
)
from delegate_lib.checkpoint import (
    CheckpointSpec, write_checkpoint,
)
from delegate_lib.config import (
    AGY_GIT_GLOBAL_LIMIT, ATTRIBUTION, RUNNING,
)
from delegate_lib.core import (
    local_machine, now, tree_snapshot,
)
from delegate_lib.failures import (
    child_environment,
)
from delegate_lib.process import (
    ParentGone, ProgressWatch, Stalled, stop_process, terminate_process, wait_for_exit,
)
from delegate_lib.slots import (
    SlotLock, SlotTimeoutError, _get_active_slots, check_paused, process_identity,
)


def _publish_slot(run):
    """Write this run's slot file atomically under the caller's slot lock."""
    setup, identity = run.setup, run.setup.identity
    run.slot_file = RUNNING / f"{identity.executor}-{setup.task_id}-{run.p.pid}.json"
    run.slot_data = {
        "id": setup.task_id,
        "project": setup.project,
        "profile": identity.profile,
        "role": setup.role,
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
        while True:
            check_paused()
            if os.getppid() != parent_pid:
                raise ParentGone()
            with SlotLock():
                active = _get_active_slots(executor)
                if len(active) < run.max_slots:
                    check_paused()
                    run.snap0 = tree_snapshot(cwd)
                    run.head0 = run.snap0[0]
                    run.dirty_before = bool(run.snap0[1])
                    run.started = now().isoformat(timespec="microseconds")
                    run.t0 = time.monotonic()
                    run.wait_duration_s = run.t0 - run.queued_at
                    child_env = child_environment(executor, os.environ, setup.policy["env"])
                    run.p = subprocess.Popen(
                        run.argv, cwd=cwd, stdout=so, stderr=se,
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

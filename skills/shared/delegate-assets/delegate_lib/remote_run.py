from dataclasses import dataclass
from pathlib import Path
from typing import Optional
import hashlib
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time

from delegate_lib.access import prompt_needs_file
from delegate_lib.config import (
    REMOTE_RESULT_PREFIX, REMOTE_RUN_MARKER, REMOTE_WORK_MARKER, model_variant, review_method,
)
from delegate_lib.core import (
    append, git, in_peak, now,
)
from delegate_lib.remote_disk import check_remote_disk, remote_gc_generation
from delegate_lib.failures import (
    FailureInput, agy_denied_permission, classify_failure, error_exit_fields,
    review_severity_fields,
)
from delegate_lib.process import (
    ParentGone, ProgressWatch,
)
from delegate_lib.remote_protocol import (
    RemoteDriverScript, RemoteError, _copy_result, _remote_record_failure, remote_access_policy,
    remote_base_rel, remote_checks, remote_cli, remote_delegate_ref, remote_driver_script,
    remote_exec_script, remote_ready, remote_run_marker, remote_runner_cmd, remote_stop,
    remote_work_marker, resolve_remote_access,
)
from delegate_lib.remote_staging import (
    cleanup_remote_staging, remote_tree_snapshot, remote_staging_path, write_remote_staging_owner,
)
from delegate_lib.slots import (
    RemoteActiveSpec, exception_reason, new_remote_active, publish_remote_active, remove_remote_active,
)
from delegate_lib.telemetry import codex_usage


@dataclass
class RemoteRunRequest:
    """The run a --host dispatch carries from the local command into the remote path."""
    task_id: str
    task: str
    role: str
    executor: str
    model: str
    family: Optional[str]
    profile: Optional[str]
    cwd: str
    project: str
    out_path: Path
    card_content: str
    input_sizes: dict
    pending: dict
    timeout: float
    idle_timeout: float
    wait_s: float
    attempt: int
    confirmed: bool
    allow_peak: bool
    diff_range: Optional[str]
    attachments: Optional[list]
    access_mode: str
    host: str
    prompt: Path
    stdout: Path
    stderr: Path
    last_msg: Path
    pipeline_step: Optional[int] = None
    review_method: str = "first"


@dataclass
class MergeOutcome:
    """What the local side did with the returned bundle."""
    diverged: bool
    diverged_reason: Optional[str]
    fetched_ref: Optional[str]
    fetch_error: Optional[str]


@dataclass
class RemoteOutcome:
    """The pulled result of a remote run, before its record is built."""
    received: str
    remote_exit: int
    remote_dirty: bool
    commit_failed: bool
    commit_error: Optional[str]
    review_wrote: bool
    merge: MergeOutcome
    failure: str
    head1: str
    dirty_after: bool
    uncommitted: bool
    commits: str
    files: str
    review_output: Optional[object]


@dataclass
class RemoteRun:
    """The mutable state of one --host run from staging to the pulled result."""
    request: RemoteRunRequest
    snap0: tuple
    branch: str
    policy: dict
    default_base: str
    peak: bool
    sent: str
    digest: str
    staging: Path
    stage: Path
    local_res: Path
    bundle: Path
    started: str
    remote_out: str
    remote_err: str
    run_token: str
    process: Optional[subprocess.Popen] = None
    progress: Optional[ProgressWatch] = None
    timed_out: bool = False
    stalled: bool = False
    local_slot_timeout: bool = False
    orphan_failure: Optional[str] = None
    interrupted_exc: Optional[BaseException] = None
    remote_id: Optional[str] = None
    kill_result: Optional[str] = None
    run_s: float = 0.0
    send_s: float = 0.0
    fetch_s: float = 0.0
    fetch_t0: float = 0.0
    remote_code: Optional[int] = None
    last_line: str = ""
    work_info: Optional[dict] = None
    meta: Optional[dict] = None
    deadline: Optional[float] = None
    result: Optional[dict] = None


def _discover_remote_id(run):
    """Read this run's id from the marker once; never guess another run's id."""
    if not run.remote_id:
        run.remote_id = remote_run_marker(run.remote_err, run.run_token)
    return run.remote_id


def _stop_remote_process(run):
    """Stop the remote run this process knows, and remember whether the stop was confirmed."""
    _discover_remote_id(run)
    run.kill_result = remote_stop(run.request.host, run.remote_id)
    run.request.pending["_remote_kill"] = run.kill_result
    if run.process is not None:
        _terminate_remote_process(run.process)


def _check_remote_host(request):
    generation = remote_gc_generation(request.host)
    checks = remote_checks(request.host)
    fix = remote_ready(checks, request.host, request.executor)
    if fix:
        raise RemoteError("remote_not_ready", fix)
    check_remote_disk(request.host, request.cwd, checks, request.pending,
                      generation=generation)


def _prepare_remote(request):
    """Check the host and build the staging repository, or return the refusal record."""
    cleanup_remote_staging(request.cwd)
    snap0 = remote_tree_snapshot(request.cwd)
    branch = git(request.cwd, "rev-parse", "--abbrev-ref", "HEAD")
    policy = remote_access_policy(request.executor, request.role,
                                  strict=request.access_mode == "strict")
    default_base = remote_base_rel(request.project, request.task_id)
    request.pending.update(host=request.host, remote_dir=default_base,
                           access=resolve_remote_access(policy["access"], default_base))
    if snap0[1]:
        return _remote_record_failure(request.pending, "dirty_worktree", wait_s=0)
    if not branch or branch == "HEAD":
        return _remote_record_failure(
            request.pending, "remote_error",
            "remote runs need a named branch; check out the task branch first")
    if not remote_runner_cmd():
        return _remote_record_failure(
            request.pending, "remote_not_ready",
            "remote-runner not found; install it or set DELEGATE_REMOTE_RUNNER")
    try:
        _check_remote_host(request)
    except RemoteError as exc:
        return _remote_record_failure(request.pending, exc.failure, exc.detail)

    peak = in_peak() and request.family == "deepseek"
    if peak:
        print("delegate: OpenCode Go peak window (UTC); DeepSeek on OpenCode Go costs double now — proceeding",
              file=sys.stderr)
    if request.executor == "codex":
        request.last_msg.unlink(missing_ok=True)

    sent = snap0[0]
    digest = hashlib.sha256(f"{request.task_id}\0{sent}".encode("utf-8")).hexdigest()[:16]
    # Ship a dedicated repository that holds only the bundle and the run files.
    # Syncing the worktree would also send every untracked and ignored file,
    # including .env* (remote-runner's includeIgnored default).
    run_token = os.urandom(8).hex()
    staging = remote_staging_path(request.cwd, digest, run_token)
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True)
    try:
        subprocess.run(["git", "init", "-q", str(staging)], check=True, capture_output=True)
    except (OSError, subprocess.CalledProcessError) as exc:
        shutil.rmtree(staging, ignore_errors=True)
        return _remote_record_failure(
            request.pending, "remote_error",
            f"cannot prepare the remote staging repository: {exc}")
    write_remote_staging_owner(staging)
    stage = staging / ".git" / "delegate" / digest
    local_res = staging / f"{REMOTE_RESULT_PREFIX}{digest}"
    stage.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(stage, 0o700)
    except OSError:
        pass
    bundle = stage / "code.bundle"
    request.out_path.mkdir(parents=True, exist_ok=True)
    request.stdout.write_text("", encoding="utf-8")
    request.stderr.write_text("", encoding="utf-8")
    started = request.pending.get("started") or now().isoformat(timespec="microseconds")
    remote_out = tempfile.NamedTemporaryFile(prefix="delegate-remote-", suffix=".out", delete=False)
    remote_err = tempfile.NamedTemporaryFile(prefix="delegate-remote-", suffix=".err", delete=False)
    remote_out_name, remote_err_name = remote_out.name, remote_err.name
    remote_out.close()
    remote_err.close()
    return RemoteRun(request=request, snap0=snap0, branch=branch, policy=policy,
                     default_base=default_base, peak=peak, sent=sent, digest=digest,
                     staging=staging, stage=stage, local_res=local_res, bundle=bundle,
                     started=started, remote_out=remote_out_name, remote_err=remote_err_name,
                     run_token=run_token)


def _stage_remote_payload(run):
    """Put the bundle, prompt, executor script and attachments in the staging repository."""
    request = run.request
    try:
        subprocess.run(["git", "-C", request.cwd, "bundle", "create", str(run.bundle), run.branch],
                       check=True, capture_output=True)
    except (OSError, subprocess.CalledProcessError) as exc:
        detail = getattr(exc, "stderr", b"")
        if isinstance(detail, bytes):
            detail = detail.decode("utf-8", errors="replace")
        raise RemoteError("remote_error", f"cannot create git bundle: {detail or exc}")
    (run.stage / "prompt.md").write_text(request.card_content, encoding="utf-8")
    exec_script = remote_exec_script(request.executor, request.model, request.role, run.policy,
                                     prompt_needs_file(request.executor, request.card_content))
    (run.stage / "exec.sh").write_text(exec_script, encoding="utf-8")
    (run.stage / "remote-run.sh").write_text(
        remote_driver_script(RemoteDriverScript(
            request.task_id, request.task, request.role, run.branch, run.sent,
            request.project, run.digest, run.run_token)),
        encoding="utf-8")
    if request.attachments:
        attach_dir = run.stage / "attachments"
        attach_dir.mkdir(exist_ok=True)
        for filename in request.attachments:
            source = Path(filename)
            _copy_result(source, attach_dir / source.name)
    if request.diff_range:
        diff_result = subprocess.run(
            ["git", "-C", request.cwd, "diff", "--no-ext-diff", request.diff_range, "--"],
            capture_output=True)
        if diff_result.returncode == 0:
            (run.stage / "diff.txt").write_bytes(diff_result.stdout)


def _sync_remote_payload(run):
    """Send the staging repository to the host."""
    request = run.request
    send_t0 = time.monotonic()
    sync_result = remote_cli(["sync", "--host", request.host, str(run.staging)],
                             timeout=max(120, request.timeout + 120),
                             timeout_failure="remote_error")
    run.send_s = time.monotonic() - send_t0
    if sync_result.returncode != 0:
        detail = (sync_result.stderr.strip().splitlines() or
                  ["remote-runner sync failed"])[-1]
        raise RemoteError("remote_error", detail)


def _start_progress_watch(run):
    """Watch the output streamed back once the host reports the run active."""
    if run.progress is None and run.request.idle_timeout > 0:
        run.progress = ProgressWatch(
            None, (run.remote_out, run.remote_err), run.request.idle_timeout)
    return run.progress


def _start_remote_process(run):
    """Start the remote-runner child and wait for it, the queue or a stop."""
    request = run.request
    snippet = (f'exec bash "$(git rev-parse --path-format=absolute '
               f'--git-common-dir)/delegate/{run.digest}/remote-run.sh"')
    argv = [remote_runner_cmd(), "run", "-n", "--host", request.host, "-C", str(run.staging),
            "--wait", str(request.wait_s), "--timeout", str(max(1, request.timeout + 30)),
            "--", snippet]
    run_t0 = time.monotonic()
    # The queue is bounded by --wait; the executor timeout starts only when
    # the run reports that it is active (its marker), never while queued.
    queue_deadline = run_t0 + request.wait_s + 2
    with open(run.remote_out, "w") as so, open(run.remote_err, "w") as se:
        run.process = subprocess.Popen(argv, stdout=so, stderr=se, start_new_session=True)
    parent_pid = os.getppid()
    next_probe = time.monotonic()
    while True:
        code_now = run.process.poll()
        if code_now is not None:
            break
        if os.getppid() != parent_pid:
            raise ParentGone()
        now_s = time.monotonic()
        if run.deadline is not None and now_s >= run.deadline:
            run.timed_out = True
            _stop_remote_process(run)
            break
        if run.deadline is None and now_s >= queue_deadline:
            run.local_slot_timeout = True
            _stop_remote_process(run)
            break
        if now_s >= next_probe:
            if _discover_remote_id(run) and run.deadline is None:
                run.deadline = time.monotonic() + request.timeout
                _start_progress_watch(run)
            next_probe = time.monotonic() + 0.25
        if run.progress is not None and run.progress.stalled():
            run.stalled = True
            _stop_remote_process(run)
            break
        time.sleep(0.05)
    run.run_s = time.monotonic() - run_t0


def _send_remote(run):
    """Stage, sync and start the remote run; say whether it reached the result phase."""
    request = run.request
    try:
        _stage_remote_payload(run)
        _sync_remote_payload(run)
        _start_remote_process(run)
    except ParentGone:
        run.orphan_failure = "orphaned"
        _stop_remote_process(run)
    except (KeyboardInterrupt, SystemExit) as exc:
        run.orphan_failure = "interrupted"
        run.interrupted_exc = exc
        _stop_remote_process(run)
    except RemoteError as exc:
        _cleanup_remote_local(run.staging)
        _cleanup_temp(run.remote_out, run.remote_err)
        run.result = _remote_record_failure(
            request.pending, exc.failure, exc.detail,
            send_s=round(run.send_s, 3), run_s=round(run.run_s, 3),
            fetch_s=round(run.fetch_s, 3))
        return False
    finally:
        if run.process is not None and run.process.poll() is None:
            _terminate_remote_process(run.process)
    return True


def _read_remote_outcome(run):
    """Read the child's exit, the last real stderr cause and the work marker."""
    run.remote_code = run.process.returncode if run.process is not None else None
    remote_stderr = ""
    try:
        remote_stderr = Path(run.remote_err).read_text(errors="replace").strip()
    except OSError:
        pass
    causes = [line for line in remote_stderr.splitlines()
              if line.strip() and not line.startswith(("remote-runner: result=", REMOTE_RUN_MARKER,
                                                       REMOTE_WORK_MARKER))]
    run.last_line = (causes or [""])[-1]
    work_info = remote_work_marker(run.remote_err, run.run_token)
    if work_info:
        run.work_info = dict(work_info)
        run.request.pending["_remote_work"] = dict(work_info)


def _remote_kept_record(run, extra=None):
    """The kept-work record this run can report, or None when no marker was found."""
    if not run.work_info:
        return None
    kept = dict(run.work_info)
    if extra:
        kept.update(extra)
    return kept


def _remote_idle_fields(run):
    """The record fields of a run the idle limit stopped, empty otherwise."""
    if not run.stalled or run.progress is None:
        return {}
    return {"idle_s": round(run.progress.idle_s())}


def _remote_duration_s(run):
    """Seconds from the runner taking the run to now, or the executor time as a fallback."""
    started_t0 = run.request.pending.get("_started_monotonic")
    if started_t0 is None:
        return round(run.run_s)
    return max(0, round(time.monotonic() - started_t0))


def _remote_early_stop(run):
    """Record a stopped or unsent run before any pull, or return None to continue."""
    request = run.request
    if run.orphan_failure:
        rec = _remote_record_failure(
            request.pending, run.orphan_failure, wait_s=round(run.run_s, 3),
            send_s=round(run.send_s, 3), run_s=round(run.run_s, 3),
            fetch_s=round(run.fetch_s, 3), exit_code=run.remote_code)
        if run.interrupted_exc is not None:
            raise run.interrupted_exc
        return rec
    if run.local_slot_timeout:
        extra = {"remote_kill": run.kill_result} if run.kill_result else {}
        return _remote_record_failure(
            request.pending, "slot_timeout",
            run.last_line or "no free capacity on the host within --wait", host=request.host,
            wait_s=round(run.run_s, 3), send_s=round(run.send_s, 3),
            run_s=round(run.run_s, 3), fetch_s=round(run.fetch_s, 3),
            exit_code=run.remote_code, **extra)
    if run.remote_code == 74:
        return _remote_record_failure(
            request.pending, "slot_timeout", run.last_line or None, host=request.host,
            wait_s=round(run.run_s, 3), send_s=round(run.send_s, 3),
            run_s=round(run.run_s, 3), fetch_s=round(run.fetch_s, 3))
    return None


def _read_remote_meta(path):
    """Read the key=value meta file the driver wrote for this run."""
    meta = {}
    if path.is_file():
        for line in path.read_text(errors="replace").splitlines():
            key, sep, value = line.partition("=")
            if sep:
                meta[key] = value
    return meta


def _pull_remote_result(run):
    """Pull the result and say whether it belongs to this run; record a refusal otherwise."""
    request = run.request
    run.fetch_t0 = time.monotonic()
    shutil.rmtree(run.local_res, ignore_errors=True)
    pull = remote_cli(["pull", "--host", request.host, str(run.local_res)],
                      timeout=max(120, request.timeout + 120))
    meta = _read_remote_meta(run.local_res / "meta.txt")
    if meta.get("token") != run.run_token:
        run.fetch_s = time.monotonic() - run.fetch_t0
        _cleanup_remote_local(run.staging)
        if run.timed_out or run.stalled:
            failure = "stalled" if run.stalled else "timeout"
            extra = {"remote_work_kept": _remote_kept_record(run)} if _remote_kept_record(run) else {}
            if run.kill_result:
                extra["remote_kill"] = run.kill_result
            extra.update(_remote_idle_fields(run))
            run.result = _remote_record_failure(
                request.pending, failure, wait_s=round(run.run_s, 3),
                timed_out=run.timed_out, send_s=round(run.send_s, 3),
                run_s=round(run.run_s, 3), fetch_s=round(run.fetch_s, 3),
                exit_code=run.remote_code, **extra)
            return False
        detail = run.last_line or (pull.stderr.strip().splitlines() or [""])[-1]
        run.result = _remote_record_failure(
            request.pending, "remote_error", detail or "remote run produced no result",
            send_s=round(run.send_s, 3), run_s=round(run.run_s, 3),
            fetch_s=round(run.fetch_s, 3), exit_code=run.remote_code)
        return False
    run.meta = meta
    return True


def _merge_remote_result(run, meta):
    """Fetch the returned bundle; fast-forward the branch or keep the ref and say why."""
    request = run.request
    received = meta.get("received") or run.sent
    diverged, diverged_reason = False, None
    fetched_ref, fetch_error = None, None
    if request.role != "review" and received != run.sent and not run.timed_out and not run.orphan_failure:
        fetched_ref = remote_delegate_ref(request.task_id)
        current_branch = git(request.cwd, "rev-parse", "--abbrev-ref", "HEAD")
        fetch = subprocess.run(
            ["git", "-C", request.cwd, "fetch", "--no-tags", str(run.local_res / "result.bundle"),
             f"+refs/heads/{run.branch}:{fetched_ref}"], capture_output=True, text=True)
        if fetch.returncode != 0:
            fetch_error = fetch.stderr.strip() or "cannot fetch the result bundle"
        elif current_branch != run.branch:
            diverged = True
            diverged_reason = (f"the worktree moved to {current_branch or 'a detached HEAD'}, "
                               f"not {run.branch}; the result is kept at {fetched_ref}")
        elif subprocess.run(["git", "-C", request.cwd, "merge-base", "--is-ancestor",
                             "HEAD", fetched_ref], capture_output=True).returncode != 0:
            diverged = True
            diverged_reason = ("the local branch and the remote result diverge; "
                               f"the result is kept at {fetched_ref}")
        else:
            merge = subprocess.run(["git", "-C", request.cwd, "merge", "--ff-only", fetched_ref],
                                   capture_output=True, text=True)
            if merge.returncode != 0:
                diverged = True
                detail = (merge.stderr.strip().splitlines() or
                          ["git refused the fast-forward"])[-1]
                diverged_reason = ("a local change overlaps the remote result and the "
                                   f"fast-forward was refused ({detail}); commit or stash "
                                   f"it, then merge {fetched_ref}")
            else:
                subprocess.run(["git", "-C", request.cwd, "update-ref", "-d", fetched_ref],
                               capture_output=True)
    return MergeOutcome(diverged, diverged_reason, fetched_ref, fetch_error)


def _remote_commit_error(run, meta):
    """Turn the driver's commit exit into a reason the record can show."""
    commit_rc = meta.get("commit_rc") or ""
    if commit_rc in ("", "0"):
        return False, None
    commit_error = f"remote auto-commit failed (git exit {commit_rc})"
    try:
        tail = [line for line in (run.local_res / "commit.log").read_text(
            errors="replace").splitlines() if line.strip()]
    except OSError:
        tail = []
    if tail:
        commit_error += ": " + tail[-1]
    return True, commit_error


def _cleanup_remote_run(run):
    """Remove the local staging repository and the child's capture files."""
    _cleanup_remote_local(run.staging)
    _cleanup_temp(run.remote_out, run.remote_err)


def _terminate_remote_process(process):
    """Stop the local remote-runner child; it owns the remote process group."""
    try:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    process.kill()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
    except (OSError, ProcessLookupError):
        pass


def _cleanup_remote_local(staging):
    shutil.rmtree(staging, ignore_errors=True)


def _cleanup_temp(*paths):
    for path in paths:
        try:
            Path(path).unlink(missing_ok=True)
        except OSError:
            pass


def execute_remote_run(request):
    """Run remotely and always leave a record, even for an unhandled error.

    The run is listed in RUNNING_REMOTE from here until this function returns
    or raises, whatever the path. It takes no local slot.
    """
    (task_id, task, role, executor, model, family, profile, cwd, project, out_path,
     card_content, input_sizes, pending, timeout, idle_timeout, wait_s, attempt, confirmed, allow_peak,
     diff_range, attachments, access_mode, host, prompt, stdout, stderr, last_msg) = (
        request.task_id, request.task, request.role, request.executor, request.model,
        request.family, request.profile, request.cwd, request.project, request.out_path,
        request.card_content, request.input_sizes, request.pending, request.timeout,
        request.idle_timeout, request.wait_s, request.attempt, request.confirmed, request.allow_peak,
        request.diff_range, request.attachments, request.access_mode, request.host,
        request.prompt, request.stdout, request.stderr, request.last_msg)
    # The runner starts handling the run here, before any host check or send:
    # every record of this run, including a refusal, names that moment.
    started = now()
    pending["started"] = started.isoformat(timespec="microseconds")
    pending.pop("launched", None)
    pending["_started_monotonic"] = time.monotonic()
    # Checks, sync and pull are each bounded by the timeout plus two minutes.
    active_file, active = new_remote_active(RemoteActiveSpec(
        executor, task_id, project, profile, role, host,
        wait_s + 3 * (timeout + 120) + 600, request.review_method, model=model))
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
    if run.stalled:
        return "stalled"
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
    snap1 = remote_tree_snapshot(request.cwd)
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
    variant = model_variant(request.model, request.role)
    method = review_method(request.family, request.role, request.review_method)
    exit_fields = (error_exit_fields(outcome.remote_exit, request.stdout, request.stderr)
                   if outcome.failure == "error" else {})
    rec = {
        "kind": "run", "id": request.task_id, "project": request.project,
        "task": request.task, "role": request.role, "executor": request.executor,
        "model": request.model, **({"variant": variant} if variant else {}),
        **({"review_method": method} if method else {}),
        "family": request.family,
        **({"author_family": request.pending["author_family"]}
           if request.pending.get("author_family") else {}),
        "user_confirmed": bool(request.confirmed), "started": run.started,
        "duration_s": _remote_duration_s(run), "exit_code": outcome.remote_exit,
        **exit_fields,
        "timed_out": run.timed_out, "completed": now().isoformat(timespec="microseconds"),
        "wait_s": round(run.run_s if run.remote_code == 74 else 0, 3),
        "failure": outcome.failure, "peak": run.peak, "base": run.sent[:10],
        "head": outcome.head1[:10],
        "commits": int(outcome.commits) if outcome.commits.isdigit() else 0,
        "files_changed": len([f for f in outcome.files.splitlines() if f]),
        "dirty_before": False, "dirty_after": outcome.dirty_after,
        "uncommitted": outcome.uncommitted,
        "card": str(Path(request.pending["card"]).resolve()), "stdout": str(request.stdout),
        "stderr": str(request.stderr), "attempt": request.attempt,
        **({"pipeline_step": request.pipeline_step} if request.pipeline_step is not None else {}),
        "prompt": str(request.prompt),
        "access": access, "host": request.host, "remote_dir": remote_base,
        "sync": {"sent": run.sent, "received": outcome.received},
        "orphans": {"found": 0, "killed": 0, "sample": []},
        "send_s": round(run.send_s, 3), "run_s": round(run.run_s, 3),
        "fetch_s": round(run.fetch_s, 3), **request.input_sizes,
    }
    if request.pending.get("remote_gc"):
        rec["remote_gc"] = request.pending["remote_gc"]
    if request.pending.get("remote_free_mb") is not None:
        rec["remote_free_mb"] = request.pending["remote_free_mb"]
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
    rec.update(_remote_idle_fields(run))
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
        usage = codex_usage(request.stderr)
        rec.update({"usage": usage} if usage else {})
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

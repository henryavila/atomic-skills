import dataclasses, datetime as dt, fcntl, json, os, sys, time
from pathlib import Path
from typing import Optional

from delegate_lib.config import (
    ATTRIBUTION, DEFAULT_MAX_SLOTS, LOG, MODELS, PAUSED, REMOTE_ACTIVE_FALLBACK_S, RUNNING,
    RUNNING_REMOTE, model_variant, review_method,
)
from delegate_lib.core import (
    append, now,
)
from delegate_lib.model_catalog import model_for


def get_max_slots(executor):
    env_var = f"DELEGATE_MAX_{executor.upper()}"
    val = os.environ.get(env_var)
    if val is not None:
        try:
            return int(val)
        except ValueError:
            pass
    return DEFAULT_MAX_SLOTS.get(executor, 1)


def is_pid_alive(pid):
    if not isinstance(pid, int) or not 0 < pid <= 2 ** 31 - 1:  # pid_t is a C int
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def process_identity(pid):
    """Kernel start time, independent of the runner's wall clock."""
    if not isinstance(pid, int) or not 0 < pid <= 2 ** 31 - 1:  # pid_t is a C int
        return None
    try:
        if sys.platform == "darwin":
            import ctypes
            import struct
            # Darwin proc_bsdinfo ends with uint64 start_tvsec/start_tvusec.
            info = ctypes.create_string_buffer(136)
            libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
            size = libproc.proc_pidinfo(pid, 3, 0, info, len(info))  # PROC_PIDTBSDINFO
            if size != len(info):
                return None
            return "darwin:%s:%s" % struct.unpack_from("QQ", info.raw, 120)
        stat = Path(f"/proc/{pid}/stat").read_text()
        start = stat[stat.rfind(")") + 2:].split()[19]
        boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        return f"linux:{boot}:{start}"
    except (OSError, ValueError, IndexError):
        return None


def slot_owned(slot):
    pid = slot.get("pid")
    identity = slot.get("process_start")
    if not identity:
        # Legacy slots must still name a live group leader; never signal them.
        if slot.get("pgid") != pid or not is_pid_alive(pid):
            return False
        try:
            return os.getpgid(pid) == pid
        except (ProcessLookupError, PermissionError):
            return False
    if slot.get("pgid") != pid:
        return False
    if identity.startswith("unreaped:"):
        # This marker is not a kernel identity. Require both runner and child;
        # a reaped child must not leave a slot pinned by a long-lived runner.
        runner_start = slot.get("runner_start")
        if not runner_start or process_identity(slot.get("runner_pid")) != runner_start:
            return False
        try:
            return os.getpgid(pid) == pid
        except (ProcessLookupError, PermissionError):
            return False
    current = process_identity(pid)
    if current is None:
        # Darwin hides zombie identities. The live runner reserves its child until
        # it reaps AND removes this slot under SlotLock, so this interval is owned.
        runner = slot.get("runner_pid")
        runner_start = slot.get("runner_start")
        return bool(runner_start and process_identity(runner) == runner_start)
    try:
        return current == identity and os.getpgid(pid) == pid
    except (ProcessLookupError, PermissionError):
        return False


def runner_gone(slot):
    """True when the runner that owns this slot is no longer running."""
    runner_start = slot.get("runner_start")
    return bool(runner_start) and process_identity(slot.get("runner_pid")) != runner_start


def lost_run_model(slot, profile, executor):
    """(model, family) of a lost run: the launched model, also for a raw run with no profile."""
    if profile in MODELS:
        return (slot.get("model") or model_for(profile) or MODELS[profile][1], MODELS[profile][2])
    model = slot.get("model")
    if not model:
        return None, None
    # Imported here: model_policy imports availability, which imports this module.
    from delegate_lib.model_policy import model_family
    return model, model_family(executor, model)


def record_lost_runner(path, slot, remote=False):
    """Log a run whose runner died before it could write its own record.

    A runner that is killed outright (SIGKILL, a crash) cannot end its executor
    or log anything: the executor works on alone and its slot is all that is
    left. When that slot is finally cleared, this record is the only trace of
    the run in the log. For a --host run the trace is its active file, and the
    work is on the host, out of this machine's reach.
    """
    started = slot.get("started")
    if not started:
        return
    token = slot.get("token") if remote else None
    if token:
        # The record of a --host run carries the token of its active file, so
        # this is exact: its `started` is later than the file's and proves nothing.
        def same_run(r):
            return r.get("active_token") == token
    else:
        def same_run(r):
            return r.get("id") == slot.get("id") and r.get("started") == started
    try:
        if LOG.exists() and any(
                r.get("kind") == "run" and same_run(r)
                for r in map(json.loads, filter(None, LOG.read_text().splitlines()))):
            return
    except (OSError, ValueError):
        pass
    completed = now()
    try:
        duration = max(0, round((completed - dt.datetime.fromisoformat(started)).total_seconds()))
    except (TypeError, ValueError):
        duration = 0
    profile = slot.get("profile")
    model, family = lost_run_model(slot, profile, path.name.split("-")[0])
    variant = model_variant(model, slot.get("role"))
    method = review_method(family, slot.get("role"), slot.get("review_method", "first"))
    rec = {
        "kind": "run", "id": slot.get("id"), "project": slot.get("project"),
        "role": slot.get("role"), "profile": profile,
        "executor": path.name.split("-")[0], "model": model, "family": family,
        # The record keeps the bare model name; the level is its own key.
        **({"variant": variant} if variant else {}),
        **({"review_method": method} if method else {}),
        "started": started, "completed": completed.isoformat(timespec="microseconds"),
        "duration_s": duration, "exit_code": None, "timed_out": False,
        "failure": "runner_lost",
        "note": "the runner process died before writing a record; the executor kept "
                "working without it, so check the worktree for commits and changes",
    }
    machine = slot.get("machine")
    if remote:
        host = machine or "the host"
        rec["host"] = machine
        rec["note"] = ("the runner process died before writing a record; the work may still be "
                       f"running on {host}, and nothing was fetched back: check "
                       f"`remote-runner runs --host {host}` and the task's checkout there")
        # `duration_s` is only how long the loss went unnoticed: the executor
        # may still be working on the host, so it is not executor time.
        rec["detected_after_s"] = duration
        rec["executor_ended"] = "unknown"
    if token:
        rec["active_token"] = token
    if machine:
        rec["machine"] = machine
    # The lost run's own, never those of the command that found it.
    rec.update(repo=slot.get("repo"), milestone=slot.get("milestone"))
    append({key: value for key, value in rec.items() if key != "host" or value})


def remote_active_state(path, data):
    """Say whether an active file is `live`, `lost` (its runner is gone) or `invalid`."""
    if not isinstance(data, dict) or not isinstance(data.get("runner_pid"), int):
        return "invalid"  # nothing names a runner; this runner never writes one
    if data.get("runner_start"):
        return "lost" if runner_gone(data) else "live"
    # No kernel identity was recorded, so a live pid may be the runner or a
    # reuse of its number: that proves nothing either way. A dead pid does,
    # and so does the run's own limit, which no runner outlives.
    if not is_pid_alive(data["runner_pid"]):
        return "lost"
    try:
        expires = dt.datetime.fromisoformat(data["expires"])
    except (KeyError, TypeError, ValueError):
        try:
            expires = dt.datetime.fromtimestamp(path.stat().st_mtime + REMOTE_ACTIVE_FALLBACK_S,
                                                dt.timezone.utc)
        except OSError:
            return "live"
    try:
        return "lost" if now() > expires else "live"
    except TypeError:  # a time without a zone
        return "lost"


@dataclasses.dataclass
class RemoteActiveSpec:
    """The fields of one --host run's active file."""

    executor: str
    task_id: str
    project: str
    profile: str
    role: str
    host: str
    limit_s: float
    review_method: str = "first"
    # The model the run launched, kept for a runner_lost record. Absent on files
    # written before the catalogue resolved models.
    model: Optional[str] = None


def new_remote_active(request=None, *legacy, **fields):
    """Path and content of the active file of one --host run; writes nothing.

    `request` is a `RemoteActiveSpec`. The seven fields are also accepted
    positionally or by keyword, because report and cleaning callers use the
    older form.
    The token makes the name this run's alone and is copied into its record
    (`active_token`), which is how a leftover file is matched to a finished run.
    `limit_s` bounds the whole run; it only decides when the file ends if the
    runner's identity could not be read.
    """
    if not isinstance(request, RemoteActiveSpec):
        request = (RemoteActiveSpec(**fields) if request is None
                   else RemoteActiveSpec(request, *legacy, **fields))
    token = os.urandom(8).hex()
    started = now()
    data = {
        "id": request.task_id, "project": request.project, "profile": request.profile,
        "role": request.role, "machine": request.host, **ATTRIBUTION,
        **({"review_method": request.review_method} if request.role == "review" else {}),
        **({"model": request.model} if request.model else {}),
        "started": started.isoformat(timespec="microseconds"),
        "runner_pid": os.getpid(), "runner_start": process_identity(os.getpid()),
        "token": token,
        "expires": (started + dt.timedelta(seconds=request.limit_s)).isoformat(timespec="seconds"),
    }
    return RUNNING_REMOTE / f"{request.executor}-{request.task_id}-{token}.json", data


class PausedError(Exception):
    pass


class SlotTimeoutError(Exception):
    record: dict

    def __init__(self, executor):
        self.executor = executor
        super().__init__(f"slot wait timed out: no free {executor} slot")


def exception_reason(exc):
    if isinstance(exc, KeyboardInterrupt) or (isinstance(exc, SystemExit) and exc.code in (130, 143)):
        return "interrupted"
    return str(exc) or type(exc).__name__


def check_paused():
    if PAUSED.exists():
        raise PausedError("paused")


def is_paused():
    return PAUSED.exists()


class SlotLock:
    def directory(self):
        return RUNNING

    def __enter__(self):
        directory = self.directory()
        directory.mkdir(parents=True, exist_ok=True)
        self.lock_path = directory / ".lock"
        self.f = open(self.lock_path, "w")
        fcntl.flock(self.f, fcntl.LOCK_EX)
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        try:
            fcntl.flock(self.f, fcntl.LOCK_UN)
            self.f.close()
        except (OSError, ValueError):
            pass


def _clean_stale_slots():
    RUNNING.mkdir(parents=True, exist_ok=True)
    for p in RUNNING.glob("*.tmp"):
        if time.time() - p.stat().st_mtime > 60:
            p.unlink(missing_ok=True)
    for p in list(RUNNING.glob("*.json")):
        try:
            data = json.loads(p.read_text())
            if not slot_owned(data):
                p.unlink(missing_ok=True)
                if runner_gone(data):
                    record_lost_runner(p, data)
        except (OSError, ValueError, TypeError, AttributeError, OverflowError):
            p.unlink(missing_ok=True)
    try:
        _clean_stale_remote()
    except (OSError, ValueError, TypeError, AttributeError, OverflowError):
        pass  # the remote list is for display; it never blocks a local slot


def _clean_stale_remote():
    """Drop the active file of a --host run whose runner is gone.

    A runner publishes and removes its own file under the same lock, so what
    is read here cannot change before it is judged and unlinked, and a
    temporary file seen here belongs to no writer still at work.
    """
    if not RUNNING_REMOTE.is_dir():
        return
    with RemoteActiveLock():
        for p in RUNNING_REMOTE.glob("*.tmp"):
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
        for p in list(RUNNING_REMOTE.glob("*.json")):
            try:
                data = json.loads(p.read_text())
            except FileNotFoundError:
                continue
            except (OSError, ValueError):
                data = None
            state = remote_active_state(p, data)
            if state == "live":
                continue
            p.unlink(missing_ok=True)
            if state == "lost":
                record_lost_runner(p, data, remote=True)


def get_active_remote():
    """Active --host runs started from this machine, as (path, data) pairs."""
    active: list[tuple[Path, dict]] = []
    if not RUNNING_REMOTE.is_dir():
        return active
    _clean_stale_remote()
    for p in list(RUNNING_REMOTE.glob("*.json")):
        try:
            data = json.loads(p.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(data, dict):
            active.append((p, data))
    return active


def publish_remote_active(path, data):
    """Write the active file atomically, under the lock every cleaner takes."""
    try:
        with RemoteActiveLock():
            tmp = path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, ensure_ascii=False))
            os.replace(tmp, path)
        return True
    except OSError:
        return False  # the list is for display; the run goes on without it


def remove_remote_active(path):
    def drop():
        for target in (path, path.with_suffix(".tmp")):
            try:
                target.unlink(missing_ok=True)
            except OSError:
                pass

    try:
        # Under the lock a reader never sees this file after its runner exited.
        with RemoteActiveLock():
            drop()
    except OSError:
        drop()
    except BaseException:
        # A stop signal landed here: the file must go all the same.
        drop()
        raise


def _get_active_slots(executor=None):
    _clean_stale_slots()
    active = []
    for p in list(RUNNING.glob("*.json")):
        try:
            data = json.loads(p.read_text())
            ex = p.name.split("-")[0]
            if executor is None or ex == executor:
                active.append((p, data))
        except (OSError, ValueError):
            continue
    return active


def clean_stale_slots():
    with SlotLock():
        _clean_stale_slots()


def get_active_slots(executor=None):
    with SlotLock():
        return _get_active_slots(executor)


class RemoteActiveLock(SlotLock):
    """Guards RUNNING_REMOTE alone, so a --host run never touches RUNNING."""

    def directory(self):
        return RUNNING_REMOTE

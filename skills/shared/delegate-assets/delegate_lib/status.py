from pathlib import Path
import datetime as dt
import json
import os
import re
import signal
import sys
import time

from delegate_lib.markers import (
    active_gates,
)
from delegate_lib.access import (
    AccessRequest, access_policy,
)
from delegate_lib.runner_version import describe, runner_info
from delegate_lib.queues import limits_by_key, long_limit_lines, long_limits, print_lines, queue_lines, queues
from delegate_lib.availability import (
    agy_claude_model, cpu_count, oversubscription_warning, provider_limits,
)
from delegate_lib.config import (
    AGY_MODEL_PATTERNS, CLAUDE_REVIEWS, FLASH_MODEL, FLASH_PROFILES, LOG, MODELS, MUSE_MODEL,
    MUSE_PROFILES, PAUSED, SAVANT_PROFILES, TRAINS_ON_REQUESTS, model_variant,
)
from delegate_lib.core import (
    find_optional, local_machine, now,
)
from delegate_lib.failures import (
    claude_login, claude_login_help, claude_login_problem,
)
from delegate_lib.model_catalog import agy_models, resolve_model
from delegate_lib.claude_sandbox import claude_sandbox, sandbox_help
from delegate_lib.opencode_version import incompatible_message, opencode_version
from delegate_lib.remote_protocol import (
    RemoteError, remote_checks, remote_ready,
)
from delegate_lib.review_routes import (
    pending_files,
)
from delegate_lib.slots import (
    SlotLock, clean_stale_slots, get_active_remote, get_active_slots, runner_gone,
    slot_owned,
)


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


def print_gate_status(gate):
    """One running host gate: its age and how long its log has not changed."""
    log = (f" | log idle {gate['log_idle_s'] // 60}m ({gate['log_bytes']} bytes)"
           if gate.get("log_idle_s") is not None else "")
    lost = " | runner gone" if gate["runner_gone"] else ""
    print(f"{gate['id']} | {gate['project']} | gate | {gate['age_s'] // 60}m{log}{lost}")
    if lost:
        print(f"warning: the runner of the gate of {gate['id']} died; its gate process "
              f"(pid {gate['gate_pid']}) may still run. Check it with `ps -g {gate['gate_pid']}`.")


def cmd_status(a):
    runs = active_runs()
    gates = active_gates()
    cores = cpu_count()
    local_runs = sum(1 for run in runs if not run["remote"])
    if getattr(a, "json", False):
        print(json.dumps({"paused": PAUSED.exists(), "active": runs, "gates": gates,
                          "load": {"local_runs": local_runs, "cores": cores},
                          "runner": runner_info(), "queues": queues(),
                          "long_limits": long_limits(limits_by_key(provider_limits()))},
                         ensure_ascii=False, indent=1))
        return
    if PAUSED.exists():
        print("paused")
    else:
        print("active")
    print("runner: " + describe(runner_info()))

    now_dt = now()
    for run in runs:
        print_run_status(run)
    for gate in gates:
        print_gate_status(gate)

    if cores is not None and local_runs > cores:
        print(oversubscription_warning(local_runs, cores))
    print_lines(queue_lines())
    print_lines(long_limit_lines(limits_by_key(provider_limits())))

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


def profile_level(name, model):
    """The fixed reasoning level a Muse profile line shows, or '' for another model."""
    if model != MUSE_MODEL:
        return ""
    role = "review" if name == "muse-review" else "implement"
    return f" | level={model_variant(model, role)}"


PROFILE_NOTES = (
    (SAVANT_PROFILES, "WARNING: not zero-data-retention (OpenCode keeps the requests)"),
    (MUSE_PROFILES, "not by default: low measured quality; runs only with --allow-muse"),
    (("agy-argon", "agy-argon-review"), "in no route: Antigravity no longer serves this model"),
    (CLAUDE_REVIEWS, "cheap reviewer: only when every default reviewer is out of quota"),
)


def profile_notes(name, model):
    """The warnings and the routing note that end the line of a profile."""
    notes = [f"WARNING: trains on request data ({TRAINS_ON_REQUESTS[model]})"] if model in TRAINS_ON_REQUESTS else []
    notes += [note for names, note in PROFILE_NOTES if name in names]
    return "".join(f" | {note}" for note in notes)


def catalogue_model(name, executor, model, catalogue):
    """The model an Antigravity profile launches: the catalogue's, else the fallback id."""
    if executor != "agy":
        return model
    resolved = resolve_model(name, catalogue)
    return resolved if resolved is not None else model


def host_state(host, host_error, checks, executor):
    """The ` | host=...` part of a profile line, empty without --host."""
    if not host:
        return ""
    if executor == "claude":
        return f" | host={host} local only"
    if host_error:
        return f" | host={host} not-ready ({host_error})"
    fix = remote_ready(checks, host, executor)
    return f" | host={host} " + ("ready" if fix is None else f"not-ready ({fix})")


def print_not_offered_profiles(catalogue):
    """One line per Antigravity profile a known catalogue does not offer."""
    if catalogue is None:
        return
    for name, pattern in AGY_MODEL_PATTERNS.items():
        if resolve_model(name, catalogue) is None:
            print(f"not offered: {name} ({pattern} not in agy models)")


def cmd_profiles(a):
    host = getattr(a, "host", None)
    checks, host_error = ({}, None)
    if host:
        try:
            checks = remote_checks(host)
        except RemoteError as exc:
            host_error = exc.detail
    incompatible_printed = False
    sandbox_printed = False
    catalogue = agy_models()
    for name, (executor, model, family) in MODELS.items():
        model = catalogue_model(name, executor, model, catalogue)
        if name in FLASH_PROFILES and model != FLASH_MODEL:
            # `run` refuses the same override; show Flash and mark the entries
            # refused instead of advertising a model that will never launch.
            model, status = FLASH_MODEL, "refused"
        else:
            path = find_optional(executor)
            if not path:
                status = "missing"
            elif executor == "opencode" and not opencode_version(path)[1]:
                version = opencode_version(path)[0]
                status = f"incompatible (opencode {version}; needs @opencode/cli 2.x)"
                if not incompatible_printed:
                    print(f"delegate: {incompatible_message(version)}", file=sys.stderr)
                    incompatible_printed = True
            else:
                status = "found"
        if executor == "claude" and status == "found":
            state, detail = claude_login()
            status += f" | login={detail if state == 'ok' else state}"
            reason = claude_login_problem(state, detail)
            if reason:
                print(f"delegate: {claude_login_help(reason)}", file=sys.stderr)
            # Claude Code refuses to start a reviewer without its sandbox.
            sandbox = claude_sandbox()
            status += f" | sandbox={sandbox['state']}"
            if not sandbox["ok"] and not sandbox_printed:
                print(f"delegate: {sandbox_help(', '.join(CLAUDE_REVIEWS), sandbox)}", file=sys.stderr)
                sandbox_printed = True
        remote_state = host_state(host, host_error, checks, executor)
        trains = profile_notes(name, model)
        print(f"{name} | {executor} | {model} | {family} | {status}"
              f"{profile_level(name, model)}{trains}{remote_state}")
        cwd = str(Path.cwd())
        for label, role in (("implement, fix, mechanical, test", "implement"), ("review", "review")):
            if (executor == "claude" or agy_claude_model(executor, model)) and role != "review":
                continue
            policy = access_policy(AccessRequest(executor, role, cwd))
            print(f"  {label} | {format_access(policy['access'])}")
    print_not_offered_profiles(catalogue)

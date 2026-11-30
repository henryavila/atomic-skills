import argparse
import fcntl
import os
import re
import sys
import time

from delegate_lib.config import (REMOTE_MIN_FREE_GB_DEFAULT, REMOTE_GC_INTERVAL_DEFAULT, REMOTE_GC_STAMPS)
from delegate_lib.core import now, usage_error
from delegate_lib.process import duration_arg
from delegate_lib.remote_protocol import RemoteError, remote_checks, safe_remote_name
from delegate_lib.remote_gc import remote_gc_automatic

REMOTE_DISK_ID_RE = re.compile(r"^remote-disk-\d+$")
REMOTE_DISK_FREE_RE = re.compile(r"^(\d+)\s+kB free under\s")
_UNMEASURED = object()


def remote_free_mb(checks):
    """Smallest free space the host's `remote-disk-<n>` checks report, in MiB.

    Pure: it reads only the checks. None when no such check can be read, which
    is not a refusal: an unknown free space never blocks a run.
    """
    free_kb = None
    for check_id, check in (checks or {}).items():
        if not REMOTE_DISK_ID_RE.match(str(check_id)) or not isinstance(check, dict):
            continue
        match = REMOTE_DISK_FREE_RE.match(str(check.get("detail") or ""))
        if not match:
            continue
        kb = int(match.group(1))
        if free_kb is None or kb < free_kb:
            free_kb = kb
    return None if free_kb is None else free_kb // 1024


def remote_min_free_mb():
    """`DELEGATE_REMOTE_MIN_FREE_GB` in MiB; 0 turns the floor off."""
    raw = os.environ.get("DELEGATE_REMOTE_MIN_FREE_GB")
    if raw is None:
        gb = float(REMOTE_MIN_FREE_GB_DEFAULT)
    else:
        text = raw.strip()
        if not re.fullmatch(r"\d+(?:\.\d+)?", text):
            usage_error("DELEGATE_REMOTE_MIN_FREE_GB must be a number of GB (20, 0.5); "
                        "0 turns the floor off")
        gb = float(text)
    return int(gb * 1024)


def remote_gc_interval_s():
    """`DELEGATE_REMOTE_GC_INTERVAL` in seconds; 0 turns the collection off."""
    raw = os.environ.get("DELEGATE_REMOTE_GC_INTERVAL")
    if raw is None:
        return REMOTE_GC_INTERVAL_DEFAULT
    try:
        return int(duration_arg(raw))
    except argparse.ArgumentTypeError:
        usage_error("DELEGATE_REMOTE_GC_INTERVAL must be a duration (24h, 90m, 300); "
                    "0 turns the collection off")


def remote_gc_stamp(host):
    """Where the last automatic collection for `host` started."""
    return REMOTE_GC_STAMPS / safe_remote_name(host)


def remote_gc_due(host, interval_s):
    try:
        return time.time() - remote_gc_stamp(host).stat().st_mtime > interval_s
    except OSError:
        return True


def remote_gc_generation(host):
    """The token of the last collection for `host`, or None when none ran.

    Every collection writes a new token. A caller reads this before it reads
    the host's disk report and compares it again under the claim's lock: a
    different token means another caller collected in between, so the disk must
    be read again. The stamp's mtime cannot answer that: an inode timestamp
    comes from a coarser clock than the one the caller measures with, so a
    collection that did happen can look older than the caller's reading.
    """
    try:
        return remote_gc_stamp(host).read_text(encoding="utf-8").strip() or None
    except OSError:
        return None


def check_remote_disk(host, cwd, checks, pending, generation=_UNMEASURED):
    # The host's free space is read from the same report, and a run is not sent
    # to a host that is short of disk: the collection below runs once, the
    # report is read again, and only a host that is still below is refused.
    # `generation` is the stamp token the caller read before that report; it
    # tells a caller that needs the floor whether another collection has
    # happened since.
    if generation is _UNMEASURED:
        generation = remote_gc_generation(host)
    floor_mb = remote_min_free_mb()
    interval_s = remote_gc_interval_s()
    free_mb = remote_free_mb(checks)
    if free_mb is not None:
        pending["remote_free_mb"] = free_mb
    reason = _remote_gc_reason(host, floor_mb, interval_s, free_mb)
    freed_mb = 0
    if reason:
        freed_mb, updated_free_mb = _collect_remote_disk(host, cwd, pending, reason, generation)
        if updated_free_mb is not None:
            free_mb = updated_free_mb
            pending["remote_free_mb"] = free_mb
        elif pending.get("remote_gc"):
            free_mb = None
    if reason == "floor" and floor_mb and free_mb is not None and free_mb < floor_mb:
        raise RemoteError(
            "remote_not_ready",
            f"host {host} has {free_mb / 1024:.1f} GB free, below the "
            f"{floor_mb / 1024:g} GB floor (DELEGATE_REMOTE_MIN_FREE_GB); "
            f"remote-gc freed {freed_mb} MB")


def _collect_remote_disk(host, cwd, pending, reason, generation):
    stamp = remote_gc_stamp(host)
    try:
        claim_path = stamp.parent / ".claims" / stamp.name
        claim_path.parent.mkdir(parents=True, exist_ok=True)
        # Like SlotLock, use a kernel-owned flock, released even on SIGKILL.
        # Keep the inode: unlinking it could let two callers lock different files.
        with open(claim_path, "a") as claim:
            try:
                fcntl.flock(claim, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return 0, None
            # A caller may have decided collection was due before the winner
            # wrote its stamp, then acquired the lock after it finished. Decide
            # again from fresh facts before collecting.
            needed, fresh_free_mb = _collection_needed(host, reason, generation)
            if not needed:
                return 0, fresh_free_mb
            stamp.write_text(
                f"{now().isoformat(timespec='microseconds')} {os.urandom(8).hex()}\n",
                encoding="utf-8")
            return _run_remote_gc(host, cwd, pending, reason)
    except OSError as exc:
        print(f"delegate: cannot claim collection for {stamp}: {exc}", file=sys.stderr)
        return 0, None


def _run_remote_gc(host, cwd, pending, reason):
    freed_mb, _, detail = remote_gc_automatic(host, cwd)
    if detail:
        # A collection that fails belongs to the preamble, never to the run:
        # one line, and the space stays what the first report said.
        print(f"delegate: {detail}", file=sys.stderr)
        freed_mb = 0
    else:
        pending["remote_gc"] = {"ran": True, "freed_mb": freed_mb, "reason": reason}
        checks = remote_checks(host)
        return freed_mb, remote_free_mb(checks)
    return freed_mb, None


def _collection_needed(host, reason, generation):
    """Whether the claim still has a collection to make, plus any fresh reading.

    The interval is decided from the stamp. The floor is decided from the
    caller's own reading unless another caller collected after it; only then is
    the host read again, so the path with no competitor makes no extra call.
    """
    if reason == "interval":
        return remote_gc_due(host, remote_gc_interval_s()), None
    if remote_gc_generation(host) == generation:
        return True, None
    free_mb = remote_free_mb(remote_checks(host))
    floor_mb = remote_min_free_mb()
    return free_mb is None or free_mb < floor_mb, free_mb


def _remote_gc_reason(host, floor_mb, interval_s, free_mb):
    reason = None
    if floor_mb and free_mb is not None and free_mb < floor_mb:
        reason = "floor"
    elif interval_s and remote_gc_due(host, interval_s):
        reason = "interval"
    return reason

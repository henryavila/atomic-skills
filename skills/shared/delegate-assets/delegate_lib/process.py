import argparse, errno, json, os, re, signal, subprocess, sys, time
from pathlib import Path

from delegate_lib.config import (
    ORPHAN_GRACE_S,
    ORPHAN_POLL_S,
    ORPHAN_POLL_WINDOW_S,
    ORPHAN_POLL_SLOW_S,
    ORPHAN_PS_TIMEOUT_S,
    PR_SET_CHILD_SUBREAPER,
    PR_GET_CHILD_SUBREAPER,
    ORPHAN_SAMPLE,
    ORPHAN_SAMPLE_CHARS,
    PROGRESS_POLL_S,
)
from delegate_lib.core import (
    now,
    git,
    git_bytes,
)
from delegate_lib.slots import (
    process_identity,
)


def group_alive(pgid):
    if not pgid or pgid <= 0:
        return False
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


PS_TIME_RE = re.compile(r"^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$")


def parse_cpu_time(text):
    """Seconds from a `ps` TIME field: [[dd-]hh:]mm:ss[.ff]."""
    match = PS_TIME_RE.match(str(text).strip())
    if not match:
        raise ValueError(f"invalid ps time {text!r}")
    days, hours, minutes, seconds = match.groups()
    return (int(days or 0) * 86400 + int(hours or 0) * 3600
            + int(minutes) * 60 + float(seconds))


def group_cpu_seconds(pgid):
    """The CPU time (user+sys) spent by every process in a group, or None.

    `ps` is the portable reading on macOS and Linux. A missing `ps` or any
    failure leaves the caller with its other progress signs.
    """
    if not pgid or pgid <= 0:
        return None
    try:
        result = subprocess.run(
            ["ps", "-o", "pgid=,time=", "-A"],
            capture_output=True, text=True, timeout=ORPHAN_PS_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    total = 0.0
    for line in result.stdout.splitlines():
        parts = line.split()
        if len(parts) < 2:
            continue
        try:
            if int(parts[0]) != pgid:
                continue
            total += parse_cpu_time(parts[1])
        except (TypeError, ValueError):
            continue
    return total


def child_exited(pid):
    """Non-reaping ownership/exit probe; ECHILD means the PID is no longer ours."""
    if hasattr(os, "waitid"):
        return os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None

    # macOS libc has waitid even on Python 3.9, which does not expose os.waitid
    # or its constants. Use the same WNOWAIT contract, never waitpid/poll here:
    # reaping early would release the PID/PGID before we finish signalling it.
    import ctypes
    if sys.platform == "darwin":
        p_pid, options = 1, 0x04 | 0x01 | 0x20  # WEXITED | WNOHANG | WNOWAIT
    elif sys.platform.startswith("linux"):
        p_pid, options = 1, 0x04 | 0x01 | 0x01000000
    else:
        raise RuntimeError("non-reaping child observation requires macOS or Linux")
    waitid = ctypes.CDLL(None, use_errno=True).waitid
    waitid.argtypes = [ctypes.c_int, ctypes.c_uint, ctypes.c_void_p, ctypes.c_int]
    waitid.restype = ctypes.c_int
    # siginfo_t is <=128 bytes on these platforms. Overallocate with native long
    # alignment; only the common first int (si_signo) is needed. The zero-filled
    # buffer remains zero when WNOHANG finds no exit; an exit reports SIGCHLD.
    info = (ctypes.c_long * 32)()
    while waitid(p_pid, pid, ctypes.byref(info), options) != 0:
        error = ctypes.get_errno()
        if error == errno.EINTR:
            continue
        raise OSError(error, os.strerror(error))
    return ctypes.c_int.from_buffer(info).value == signal.SIGCHLD


class ParentGone(Exception):
    """The runner was reparented: its original parent exited or was killed."""


class Stalled(Exception):
    """The executor showed no progress for the whole idle limit."""


def duration_arg(text):
    """A time option: bare seconds, or a number with s, m or h (300, 300s, 90m, 2h)."""
    match = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([smh]?)", str(text).strip().lower())
    if not match:
        raise argparse.ArgumentTypeError(
            f"invalid time {text!r}: give seconds, or a number with a unit (300, 300s, 90m, 2h)")
    value = float(match.group(1)) * {"": 1, "s": 1, "m": 60, "h": 3600}[match.group(2)]
    return int(value) if value.is_integer() else value


def age_arg(text):
    """A remote-gc cutoff: a time, or a number of days (7d, 12h, 300)."""
    match = re.fullmatch(r"(\d+(?:\.\d+)?)\s*d", str(text).strip().lower())
    if not match:
        return duration_arg(text)
    value = float(match.group(1)) * 24 * 3600
    return int(value) if value.is_integer() else value


class ProgressWatch:
    """Tell a working executor from a stuck one.

    Progress is any change in: the size of the captured stdout or stderr (and of
    Antigravity's own log, since it prints only at the end of a turn), the branch
    HEAD, the working tree (the `git status` entries and the size and
    modification time of each listed path), or at least one CPU-second spent by
    the executor's process group since the last progress. A run with no local
    tree to read (a `--host` run) passes `cwd` None and watches only the files it
    names. The check runs at a modest interval; `idle_timeout` 0 keeps the
    bookkeeping for `status` and never stops the run.
    """

    def __init__(self, cwd, files, idle_timeout, slot_file=None, slot_data=None):
        self.cwd, self.files, self.idle_timeout = cwd, files, idle_timeout
        self.slot_file, self.slot_data = slot_file, slot_data
        self.interval = PROGRESS_POLL_S if idle_timeout <= 0 else min(
            PROGRESS_POLL_S, max(0.1, idle_timeout / 5))
        self.last = time.monotonic()
        self.next_check = self.last
        self.signature = self._signature()
        self.pgid = None
        self.cpu = None

    def track_group(self, pgid):
        """Count the CPU time of this process group as a progress sign."""
        self.pgid = pgid
        self.cpu = group_cpu_seconds(pgid) if pgid else None

    def _signature(self):
        sizes = []
        for path in self.files:
            try:
                sizes.append(os.stat(path).st_size)
            except OSError:
                sizes.append(-1)
        if self.cwd is None:
            return (tuple(sizes),)
        # --no-optional-locks: a plain `git status` refreshes the index under
        # index.lock, and the executor's own `git add` or `git commit` would
        # then fail now and then with "index.lock exists".
        status = git_bytes(self.cwd, "--no-optional-locks", "status", "--porcelain=v1", "-z",
                           "--untracked-files=all")
        touched = []
        for entry in status.split(b"\0")[:400]:
            # Entries are "XY path"; a rename adds a bare path entry. Stat both
            # readings and keep whichever exists.
            for name in {entry[3:], entry}:
                if not name:
                    continue
                try:
                    st = os.lstat(os.path.join(os.fsencode(self.cwd), name))
                except OSError:
                    continue
                touched.append((name, st.st_size, st.st_mtime_ns))
        return (tuple(sizes), git(self.cwd, "rev-parse", "HEAD"), status, tuple(sorted(touched)))

    def idle_s(self):
        return time.monotonic() - self.last

    def stalled(self):
        moment = time.monotonic()
        if moment < self.next_check:
            return False
        self.next_check = moment + self.interval
        signature = self._signature()
        cpu = group_cpu_seconds(self.pgid) if self.pgid else None
        if signature != self.signature:
            self.signature, self.last = signature, moment
            if cpu is not None:
                self.cpu = cpu
            self._publish()
            return False
        if cpu is not None:
            if self.cpu is not None and cpu >= self.cpu + 1.0:
                self.cpu, self.last = cpu, moment
                self._publish()
                return False
            # A lower reading is a restarted group, not negative progress.
            if self.cpu is None or cpu < self.cpu:
                self.cpu = cpu
        return self.idle_timeout > 0 and moment - self.last >= self.idle_timeout

    def _publish(self):
        # `status` reads this to show how long each run has been quiet.
        if not self.slot_file or self.slot_data is None:
            return
        self.slot_data["last_progress"] = now().isoformat(timespec="seconds")
        try:
            tmp = self.slot_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.slot_data, ensure_ascii=False))
            os.replace(tmp, self.slot_file)
        except OSError:
            pass


def wait_for_exit(process, timeout, parent_pid=None, tracker=None, progress=None):
    """Observe exit without reaping: the zombie reserves PID/PGID until cleanup.

    With parent_pid, also notice the runner losing its original parent (a
    portable getppid() check, not Linux-only prctl) and stop the child. With a
    tracker, keep walking the child's descendant tree while it runs, so a
    detached grandchild is remembered before the executor exits.
    """
    deadline = time.monotonic() + timeout
    while True:
        if parent_pid is not None and os.getppid() != parent_pid:
            if tracker is not None:
                tracker.poll(force=True)
            raise ParentGone()
        if tracker is not None:
            tracker.poll()
        if child_exited(process.pid):
            if tracker is not None:
                # The last chance to see a child detached just before exit.
                tracker.poll(force=True)
            return
        if time.monotonic() >= deadline:
            if tracker is not None:
                tracker.poll(force=True)
            raise subprocess.TimeoutExpired(process.args, timeout)
        if progress is not None and progress.stalled():
            if tracker is not None:
                tracker.poll(force=True)
            raise Stalled()
        time.sleep(0.02)


def terminate_process(process, grace=ORPHAN_GRACE_S):
    """TERM the executor's process group, wait briefly, then KILL and reap it."""
    try:
        if process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                pass
    finally:
        deadline = time.monotonic() + grace
        while group_alive(process.pid) and time.monotonic() < deadline:
            time.sleep(0.05)
        stop_process(process)


def stop_process(process):
    """Signal an unreaped child even if interrupted during ownership proof."""
    try:
        if process.returncode is None and not getattr(process, "_group_stopped", False):
            owned = True  # Popen owns this unreaped child until the probe says otherwise.
            try:
                try:
                    child_exited(process.pid)
                except ChildProcessError:
                    owned = False
            finally:
                if owned:
                    try:
                        try:
                            os.killpg(process.pid, signal.SIGKILL)
                        except (ProcessLookupError, PermissionError):
                            pass
                        except BaseException:
                            # A raising signal handler can land at the call itself.
                            # Complete the signal before propagating that exception.
                            try:
                                os.killpg(process.pid, signal.SIGKILL)
                            except (ProcessLookupError, PermissionError):
                                pass
                            raise
                    finally:
                        process._group_stopped = True
    finally:
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass


class ProcessTracker:
    """Remember the executor's descendants and end whatever survives the run.

    The runner signals only the executor's process group, so a descendant that
    changed group (setsid, a daemonized server, a test that detaches a busy
    loop) escapes it. While the executor runs, this tracker polls the process
    table, walks the tree below the executor and remembers each descendant's
    pid together with its kernel start time (`process_identity`). It also
    remembers every session and process group it saw the executor create. On
    Linux it makes the runner a child subreaper for the run, so an orphan of
    the executor is reparented to the runner instead of pid 1. A reused pid
    never matches its remembered start time, so it is never signalled. At the
    end, `sweep()` ends the remembered processes that are still alive with
    TERM, a short grace and KILL, then reaps the ones that became the runner's
    children.

    Nothing outside `seen` is ever signalled: no name or path match, no process
    group. A remote (`--host`) runner would apply the same rule on the host in
    its own cleanup and skip this tracker locally.
    """

    def __init__(self, interval=None, slow_interval=None, grace=None):
        self.interval = ORPHAN_POLL_S if interval is None else interval
        self.slow_interval = ORPHAN_POLL_SLOW_S if slow_interval is None else slow_interval
        self.grace = ORPHAN_GRACE_S if grace is None else grace
        self.runner_pid = os.getpid()
        self.runner_pgid = os.getpgrp()
        self.roots = set()
        self.own_children = set()
        self.seen = {}
        self.pgids = set()
        self.sessions = set()
        self.last_poll = 0.0
        self.started = None
        self.polls = 0
        self.method = "poll"
        self._subreaper = False
        self._previous_subreaper = None
        self._closed = False
        self._enable_subreaper()

    def _enable_subreaper(self):
        """Ask Linux to reparent the executor's orphans to this runner."""
        if not sys.platform.startswith("linux"):
            return
        try:
            import ctypes
            libc = ctypes.CDLL(None, use_errno=True)
            previous = ctypes.c_int(0)
            if libc.prctl(PR_GET_CHILD_SUBREAPER, ctypes.byref(previous), 0, 0, 0) == 0:
                self._previous_subreaper = previous.value
            if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0:
                self._subreaper = True
                self.method = "subreaper+poll"
        except (ImportError, OSError, AttributeError):
            # No prctl in this libc or sandbox: polling is still safe.
            return

    def _restore_subreaper(self):
        if not self._subreaper:
            return
        self._subreaper = False
        try:
            import ctypes
            libc = ctypes.CDLL(None, use_errno=True)
            previous = 0 if self._previous_subreaper is None else self._previous_subreaper
            libc.prctl(PR_SET_CHILD_SUBREAPER, previous, 0, 0, 0)
        except (ImportError, OSError, AttributeError):
            return

    @staticmethod
    def _proc_table():
        table = {}
        try:
            names = os.listdir("/proc")
        except OSError:
            return None
        for name in names:
            if not name.isdigit():
                continue
            try:
                raw = Path(f"/proc/{name}/stat").read_text()
            except OSError:
                continue
            try:
                end = raw.rfind(")")
                fields = raw[end + 2:].split()
                state = fields[0]
                ppid, pgid, sid = int(fields[1]), int(fields[2]), int(fields[3])
            except (IndexError, ValueError):
                continue
            table[int(name)] = (ppid, pgid, sid, state[:1])
        return table or None

    @staticmethod
    def _ps_table():
        try:
            result = subprocess.run(
                ["ps", "-axo", "pid=,ppid=,pgid=,state="],
                capture_output=True, text=True, timeout=ORPHAN_PS_TIMEOUT_S)
        except (OSError, subprocess.SubprocessError):
            return None
        if result.returncode != 0:
            return None
        table = {}
        for line in result.stdout.splitlines():
            parts = line.split()
            if len(parts) < 4:
                continue
            try:
                pid, ppid, pgid = int(parts[0]), int(parts[1]), int(parts[2])
            except ValueError:
                continue
            table[pid] = (ppid, pgid, 0, parts[3][:1])
        return table

    @classmethod
    def _table(cls):
        if sys.platform.startswith("linux"):
            table = cls._proc_table()
            if table is not None:
                return table
        return cls._ps_table()

    @classmethod
    def _commands(cls, pids):
        if not pids:
            return {}
        if sys.platform.startswith("linux") and Path("/proc").is_dir():
            commands = {}
            for pid in pids:
                try:
                    data = Path(f"/proc/{pid}/cmdline").read_bytes()
                except OSError:
                    continue
                if not data:
                    continue
                commands[pid] = data.replace(b"\0", b" ").decode(
                    "utf-8", errors="replace").strip()
            return commands
        try:
            result = subprocess.run(
                ["ps", "-p", ",".join(str(pid) for pid in pids), "-o", "pid=,command="],
                capture_output=True, text=True, timeout=ORPHAN_PS_TIMEOUT_S)
        except (OSError, subprocess.SubprocessError):
            return {}
        commands = {}
        for line in result.stdout.splitlines():
            parts = line.strip().split(None, 1)
            if len(parts) != 2:
                continue
            try:
                commands[int(parts[0])] = parts[1]
            except ValueError:
                continue
        return commands

    def watch(self, pid):
        """Start tracking the descendants of the executor's group leader."""
        if not isinstance(pid, int) or pid <= 0:
            return
        self.roots.add(pid)
        self.own_children.add(pid)
        if self.started is None:
            self.started = time.monotonic()
        # Poll now: a run shorter than one interval still gets a tree snapshot.
        self.last_poll = 0.0
        self.poll(force=True)

    @staticmethod
    def _zombie(pid):
        """A zombie is gone for cleanup purposes even before it is reaped."""
        if not sys.platform.startswith("linux"):
            return False
        try:
            raw = Path(f"/proc/{pid}/stat").read_text()
        except OSError:
            return True
        end = raw.rfind(")")
        if end < 0:
            return True
        return raw[end + 2:end + 3] in ("Z", "X")

    def _remember(self, pid, table):
        row = table.get(pid)
        if not row:
            return False
        _ppid, pgid, sid, state = row
        if state in ("Z", "X"):
            return False
        if pid == self.runner_pid or pid in self.roots or pid in self.own_children:
            return False
        identity = process_identity(pid)
        if not identity:
            return False
        before = (len(self.seen), len(self.pgids), len(self.sessions))
        # A reused pid gets the new identity; _owned will never signal the old
        # identity at a pid that now carries another process.
        self.seen[pid] = identity
        if pgid > 1:
            self.pgids.add(pgid)
        if sid > 0:
            self.sessions.add(sid)
        return (len(self.seen), len(self.pgids), len(self.sessions)) != before

    def _in_scope(self, row):
        ppid, pgid, sid, state = row
        if state in ("Z", "X"):
            return False
        if ppid == self.runner_pid:
            # Only a subreaper adopts the executor's orphans this way; the
            # runner's own helper processes share its process group.
            return self._subreaper and pgid != self.runner_pgid
        return pgid in self.pgids or (sid > 0 and sid in self.sessions)

    def poll(self, force=False):
        """Walk the current tree below the roots and remember new descendants."""
        if not self.roots:
            return
        current = time.monotonic()
        interval = self.interval if (self.started is None or
                                     current - self.started < ORPHAN_POLL_WINDOW_S) else self.slow_interval
        if not force and self.last_poll and current - self.last_poll < interval:
            return
        self.last_poll = current
        table = self._table()
        self.polls += 1
        if not table:
            return
        for root in self.roots:
            self._remember_root(root, table)
        visited = self._walk_descendants(table)
        self._adopt_scope(table, visited)

    def _remember_root(self, root, table):
        """Remember a root's process group and session as well as its identity."""
        row = table.get(root)
        if not row:
            return
        self._remember(root, table)
        _ppid, pgid, sid, _state = row
        if pgid > 1:
            self.pgids.add(pgid)
        if sid > 0:
            self.sessions.add(sid)

    def _walk_descendants(self, table):
        """Remember and return every pid below a root in the ppid tree."""
        children: dict[int, list[int]] = {}
        for pid, (ppid, _pgid, _sid, _state) in table.items():
            children.setdefault(ppid, []).append(pid)
        stack = [pid for pid in self.roots if pid in table]
        visited = set(stack)
        while stack:
            parent = stack.pop()
            for child in children.get(parent, ()):
                if child in visited:
                    continue
                visited.add(child)
                stack.append(child)
                self._remember(child, table)
        return visited

    def _adopt_scope(self, table, visited):
        """Add adopted orphans and new group/session members until the scope stops growing."""
        # They may have left the ppid tree, so the remembered group and session
        # are what keeps them in scope.
        changed = True
        while changed:
            changed = False
            for pid, row in table.items():
                if pid in visited or pid in self.roots or pid == self.runner_pid:
                    continue
                if self._in_scope(row):
                    visited.add(pid)
                    if self._remember(pid, table):
                        changed = True

    def _alive(self, pid):
        identity = self.seen.get(pid)
        if not identity or pid == self.runner_pid or pid in self.roots:
            return False
        if pid in self.own_children or self._zombie(pid):
            return False
        return process_identity(pid) == identity

    def _owned(self, pid, table=None):
        """True only while the pid still carries its remembered identity."""
        if not self._alive(pid):
            return False
        if table is None:
            table = self._table() or {}
        row = table.get(pid)
        if not row:
            return False
        ppid, pgid, sid, state = row
        if state in ("Z", "X"):
            return False
        if ppid == self.runner_pid:
            return self._subreaper and pgid != self.runner_pgid
        if ppid in self.roots or ppid in self.seen:
            return True
        return pgid in self.pgids or (sid > 0 and sid in self.sessions)

    def _signal(self, pids, sig):
        table = self._table() or {}
        sent = []
        for pid in pids:
            if not self._owned(pid, table):
                continue
            try:
                os.kill(pid, sig)
            except (ProcessLookupError, PermissionError, OSError):
                continue
            sent.append(pid)
        return sent

    def _wait_gone(self, pids, timeout):
        pids = [pid for pid in pids if self._alive(pid)]
        deadline = time.monotonic() + timeout
        while pids and time.monotonic() < deadline:
            time.sleep(0.05)
            pids = [pid for pid in pids if self._alive(pid)]
        return pids

    @staticmethod
    def _reap(pids):
        for pid in pids:
            try:
                os.waitpid(pid, os.WNOHANG)
            except (ChildProcessError, OSError):
                pass

    def sweep(self, force_poll=True):
        """TERM, grace, KILL every remembered descendant still alive."""
        try:
            self.poll(force=force_poll)
            found = [pid for pid in list(self.seen) if self._alive(pid)]
            if not found:
                result = {"found": 0, "killed": 0, "sample": []}
            else:
                commands = self._commands(found)
                sample = [commands.get(pid, f"pid {pid}").strip()[:ORPHAN_SAMPLE_CHARS]
                          for pid in found[:ORPHAN_SAMPLE]]
                survivor = self._wait_gone(self._signal(found, signal.SIGTERM), self.grace)
                survivor = self._wait_gone(self._signal(survivor, signal.SIGKILL), 2.0)
                result = {"found": len(found), "killed": len(found) - len(survivor),
                          "sample": sample}
        finally:
            self._reap(list(self.seen))
            self._restore_subreaper()
            self._closed = True
        result.update(tracked=bool(self.roots) and self.polls > 0,
                      polls=self.polls, method=self.method)
        return result

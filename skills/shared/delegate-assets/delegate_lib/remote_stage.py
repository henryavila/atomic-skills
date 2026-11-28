from dataclasses import dataclass
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from delegate_lib.remote_protocol import RemoteError, remote_cli
from delegate_lib.remote_staging import REMOTE_STAGING_PREFIXES, write_remote_staging_owner


class RemoteStageError(Exception):
    """A staging or transport precondition failed; the caller decides the exit."""

    def __init__(self, detail):
        self.detail = detail
        super().__init__(detail)


@dataclass
class RemoteStageOptions:
    label: str
    strict: bool = True


def remote_stage_command(a, files, argv, options):
    """Sync a throwaway staging repository to the host and run one command there.

    Shared by `remote-clean` and `remote-gc`: the staging repository inside
    `--cwd` is what `remote-runner sync` copies, and the command runs from that
    copy on the host. With `strict` false a failure raises `RemoteStageError` so
    an automatic collection can report it and go on.
    """
    label = options.label
    cwd = str(Path(a.cwd).resolve())
    staging = Path(tempfile.mkdtemp(prefix=REMOTE_STAGING_PREFIXES[label], dir=cwd))

    def fail(detail):
        if not options.strict:
            raise RemoteStageError(detail)
        print(f"delegate: {detail}", file=sys.stderr)
        sys.exit(1)

    try:
        subprocess.run(["git", "init", "-q", str(staging)], check=True, capture_output=True)
        write_remote_staging_owner(staging)
        for name, text in files.items():
            (staging / name).write_text(text, encoding="utf-8")
        sync = remote_cli(["sync", "--host", a.host, str(staging)],
                          timeout=max(120, a.timeout + 120))
        if sync.returncode != 0:
            fail((sync.stderr.strip().splitlines() or [f"{label} sync failed"])[-1])
        run_args = ["run", "-n", "--host", a.host, "-C", str(staging), "--wait", str(a.wait)]
        if label == "remote-gc":
            run_args.extend(["--timeout", str(a.timeout)])
        return remote_cli([*run_args, "--", *argv], timeout=max(120, a.timeout + 120))
    except RemoteError as exc:
        fail(exc.detail)
    except subprocess.CalledProcessError as exc:
        fail(f"cannot prepare the {label} staging repository: {exc}")
    finally:
        shutil.rmtree(staging, ignore_errors=True)

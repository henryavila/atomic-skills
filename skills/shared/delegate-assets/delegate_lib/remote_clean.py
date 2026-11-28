import shlex
import sys
from pathlib import Path

from delegate_lib.core import git
from delegate_lib.remote_protocol import safe_remote_name, remote_task_dir
from delegate_lib.remote_stage import RemoteStageOptions, remote_stage_command


def cmd_remote_clean(a):
    cwd = str(Path(a.cwd).resolve())
    project = a.project or Path(git(cwd, "rev-parse", "--show-toplevel") or cwd).name
    target = shlex.quote(safe_remote_name(project))
    if a.id:
        target += "/" + shlex.quote(remote_task_dir(a.id))
    snippet = 'base="$HOME/.atomic-skills/delegate/remote"; rm -rf "$base"/' + target
    result = remote_stage_command(a, ".delegate-clean-", {}, [snippet], RemoteStageOptions("remote-clean"))
    if result.returncode != 0:
        detail = (result.stderr.strip().splitlines() or ["remote-clean failed"])[-1]
        print(f"delegate: {detail}", file=sys.stderr)
        sys.exit(1)
    print("cleaned", a.id or project)

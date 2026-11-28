import argparse
from delegate_lib.config import REMOTE_GC_AUTO_CAP_S, REMOTE_GC_DEFAULT_AGE_S
from delegate_lib.remote_stage import RemoteStageError, RemoteStageOptions
import json
import sys

from delegate_lib.config import RUNNING_REMOTE
from delegate_lib.remote_protocol import safe_remote_name, remote_task_dir
from delegate_lib.remote_stage import remote_stage_command

REMOTE_GC_SCRIPT = r"""#!/bin/bash
set -u

[ -n "${HOME:-}" ] || { printf 'remote-gc refuses: HOME is not set\n' >&2; exit 1; }
base="$HOME/.atomic-skills/delegate/remote"
older_than=${1:-604800}
include_dirty=${2:-0}
dry=${3:-0}
only_project=${4:-}
active_file=${5:-}

refuse() {
  printf 'remote-gc refuses: %s\n' "$1" >&2
  exit 1
}

case "$base" in
  '') refuse "the base directory is empty" ;;
esac
[ "$base" = "/" ] && refuse "the base directory is /"
[ "$base" = "$HOME" ] && refuse "the base directory is HOME"
case "$base" in
  */.atomic-skills/delegate/remote) ;;
  *) refuse "the base directory does not end in .atomic-skills/delegate/remote" ;;
esac
case "$older_than" in
  ''|*[!0-9]*) refuse "invalid --older-than value '$older_than'" ;;
esac

if [ ! -d "$base" ]; then
  printf 'freed\t0\tfree-before\t0\tfree-after\t0\n'
  exit 0
fi

now=$(date +%s)

free_kb() {
  local fs total used avail rest
  avail=0
  df -Pk "$1" 2>/dev/null | {
    read -r fs || exit 0
    read -r fs total used avail rest || true
    printf '%s' "${avail:-0}"
  }
}

mtime() {
  local t
  t=$(stat -c %Y "$1" 2>/dev/null) || t=
  if [ -z "$t" ]; then t=$(stat -f %m "$1" 2>/dev/null) || t=; fi
  printf '%s' "$t"
}

newest_git_mtime() {
  local checkout="$1" newest=0 t
  for name in HEAD index FETCH_HEAD; do
    t=$(mtime "$checkout/.git/$name")
    case "$t" in ''|*[!0-9]*) continue ;; esac
    [ "$t" -gt "$newest" ] && newest=$t
  done
  printf '%s' "$newest"
}

is_active() {
  local want="$1" line
  [ -n "$active_file" ] && [ -f "$active_file" ] || return 1
  while IFS= read -r line; do
    [ "$line" = "$want" ] && return 0
  done < "$active_file"
  return 1
}

report() {
  printf '%s\t%s\n' "$1" "$2"
}

before_kb=$(free_kb "$base")
case "$before_kb" in ''|*[!0-9]*) before_kb=0 ;; esac

while IFS= read -r project_path; do
  [ -L "$project_path" ] && continue
  [ -d "$project_path" ] || continue
  project=${project_path##*/}
  if [ -n "$only_project" ] && [ "$project" != "$only_project" ]; then
    continue
  fi
  while IFS= read -r task_path; do
    [ -L "$task_path" ] && { report unknown "$project/${task_path##*/}"; continue; }
    [ -d "$task_path" ] || continue
    task=${task_path##*/}
    task_rel="$project/$task"
    if is_active "$task_rel"; then
      report skipped-active "$task_rel"
      continue
    fi
    run_dir="$task_path/run"
    if [ -d "$run_dir" ]; then
      run_mtime=$(mtime "$run_dir")
      if [ -n "$run_mtime" ] && [ $((now - run_mtime)) -lt 21600 ]; then
        report skipped-active "$task_rel"
        continue
      fi
    fi
    checkouts_left=0
    while IFS= read -r checkout; do
      checkout_rel="$task_rel/${checkout##*/}"
      # The runner's own markers are regular files named .delegate-run-*; they
      # are not checkouts, and they never keep an emptied task directory alive.
      case "${checkout##*/}" in
        .delegate-run-*) { [ -f "$checkout" ] && [ ! -L "$checkout" ]; } && continue ;;
      esac
      if [ -L "$checkout" ] || [ ! -d "$checkout" ] || [ ! -e "$checkout/.git" ]; then
        report unknown "$checkout_rel"
        continue
      fi
      newest=$(newest_git_mtime "$checkout")
      age=$((now - newest))
      if [ "$newest" -le 0 ] || [ "$age" -lt "$older_than" ]; then
        if [ "$dry" = 0 ]; then
          GIT_OPTIONAL_LOCKS=0 git -C "$checkout" clean -fdXq >/dev/null 2>&1 || true
        fi
        report cleaned "$checkout_rel"
        checkouts_left=1
        continue
      fi
      if [ "$dry" = 1 ]; then
        if [ -n "$(GIT_OPTIONAL_LOCKS=0 git -C "$checkout" status --porcelain 2>/dev/null)" ]; then
          if [ "$include_dirty" = 1 ]; then
            report removed-dirty "$checkout_rel"
          else
            report kept-dirty "$checkout_rel"
          fi
        else
          report removed "$checkout_rel"
        fi
        continue
      fi
      GIT_OPTIONAL_LOCKS=0 git -C "$checkout" clean -fdXq >/dev/null 2>&1 || true
      dirty=0
      if [ -n "$(GIT_OPTIONAL_LOCKS=0 git -C "$checkout" status --porcelain 2>/dev/null)" ]; then
        dirty=1
      fi
      if [ "$dirty" = 1 ] && [ "$include_dirty" != 1 ]; then
        report kept-dirty "$checkout_rel"
        checkouts_left=1
        continue
      fi
      rm -rf "$checkout"
      if [ "$dirty" = 1 ]; then
        report removed-dirty "$checkout_rel"
      else
        report removed "$checkout_rel"
      fi
    done < <(find "$task_path" -mindepth 1 -maxdepth 1)
    if [ "$dry" = 0 ] && [ "$checkouts_left" = 0 ] && [ ! -d "$run_dir" ]; then
      find "$task_path" -mindepth 1 -maxdepth 1 -type f -name '.delegate-run-*' \
        -delete 2>/dev/null || true
    fi
    if [ "$dry" = 0 ] && [ ! -d "$run_dir" ]; then
      find "$task_path" -mindepth 0 -maxdepth 0 -type d -empty -delete 2>/dev/null || true
    fi
  done < <(find "$project_path" -mindepth 1 -maxdepth 1)
  if [ "$dry" = 0 ]; then
    find "$project_path" -mindepth 0 -maxdepth 0 -type d -empty -delete 2>/dev/null || true
  fi
done < <(find "$base" -mindepth 1 -maxdepth 1)

after_kb=$(free_kb "$base")
case "$after_kb" in ''|*[!0-9]*) after_kb=0 ;; esac
if [ "$dry" = 1 ]; then
  freed_kb=0
else
  freed_kb=$((after_kb - before_kb))
fi
[ "$freed_kb" -lt 0 ] && freed_kb=0
printf 'freed\t%d\tfree-before\t%d\tfree-after\t%d\n' \
  $((freed_kb / 1024)) $((before_kb / 1024)) $((after_kb / 1024))
exit 0
"""


def remote_active_task_dirs(host):
    """`<project>/<task-dir>` of every active --host run on `host`, as listed here.

    The files under RUNNING_REMOTE are read, never cleaned, so a gc run does not
    decide that a runner is gone.
    """
    rows = set()
    if not RUNNING_REMOTE.is_dir():
        return []
    for path in RUNNING_REMOTE.glob("*.json"):
        try:
            data = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict) or data.get("machine") != host:
            continue
        project, task_id = data.get("project"), data.get("id")
        if not project or not task_id:
            continue
        rows.add(f"{safe_remote_name(project)}/{remote_task_dir(task_id)}")
    return sorted(rows)


def remote_gc_once(a):
    """The one remote-gc code path: run the script once on `a.host`.

    Returns `(freed_mb, output, detail)`: `freed_mb` and `output` are the
    script's, and `detail` is the one stderr line when it did not run. Shared by
    `remote-gc` and by the collection a --host run makes by itself.
    """
    project = safe_remote_name(a.project) if a.project else ""
    active = "".join(f"{row}\n" for row in remote_active_task_dirs(a.host))
    files = {"remote-gc.sh": REMOTE_GC_SCRIPT, "active.txt": active}
    argv = ["bash", "remote-gc.sh", str(int(a.older_than)),
            "1" if a.include_dirty else "0", "1" if a.dry_run else "0",
            project, "active.txt"]
    try:
        result = remote_stage_command(a, ".delegate-gc-", files, argv, RemoteStageOptions("remote-gc", strict=False))
    except RemoteStageError as exc:
        return 0, "", exc.detail
    if result.returncode != 0:
        return 0, result.stdout, (result.stderr.strip().splitlines() or ["remote-gc failed"])[-1]
    freed_mb = 0
    for line in result.stdout.splitlines():
        fields = line.split("\t")
        if len(fields) >= 2 and fields[0] == "freed":
            try:
                freed_mb = int(fields[1])
            except ValueError:
                freed_mb = 0
    return freed_mb, result.stdout, None


def cmd_remote_gc(a):
    _, output, detail = remote_gc_once(a)
    if detail:
        print(f"delegate: {detail}", file=sys.stderr)
        sys.exit(1)
    sys.stdout.write(output)
    if output and not output.endswith("\n"):
        sys.stdout.write("\n")


def remote_gc_automatic(host, cwd):
    """Collect for `host` the way `remote-gc` does, capped for a run's preamble.

    The collection a --host run makes by itself uses the default age, never
    `--include-dirty`, and gives up after 20 minutes; the caller reports a
    failure on one stderr line and sends the run anyway.
    """
    a = argparse.Namespace(
        host=host, cwd=cwd, project=None, older_than=REMOTE_GC_DEFAULT_AGE_S,
        include_dirty=False, dry_run=False,
        wait=REMOTE_GC_AUTO_CAP_S, timeout=REMOTE_GC_AUTO_CAP_S)
    return remote_gc_once(a)

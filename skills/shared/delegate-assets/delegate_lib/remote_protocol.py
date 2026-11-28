import hashlib, json, os, re, shlex, shutil, subprocess, sys, tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from delegate_lib.access import (
    AccessRequest, access_policy, guard_argv,
)
from delegate_lib.config import (
    REMOTE_BASE_DEFAULT, REMOTE_BASE_PLACEHOLDER, REMOTE_INTEGRATION_IDS, REMOTE_POLICY_ROOT,
    REMOTE_RESULT_PREFIX, REMOTE_RUN_MARKER, REMOTE_WORK_MARKER,
)
from delegate_lib.core import (
    append, git, now,
)


class RemoteError(Exception):
    """A remote-runner precondition failed before an executor was launched."""

    def __init__(self, failure, detail):
        self.failure = failure
        self.detail = detail
        super().__init__(detail)


def remote_runner_cmd():
    raw = os.environ.get("DELEGATE_REMOTE_RUNNER")
    if raw:
        return raw
    return shutil.which("remote-runner")


def remote_cli(args, timeout=120, timeout_failure="remote_not_ready"):
    exe = remote_runner_cmd()
    if not exe:
        raise RemoteError("remote_not_ready",
                          "remote-runner not found; install it or set DELEGATE_REMOTE_RUNNER")
    try:
        return subprocess.run([exe, *args], capture_output=True, text=True, timeout=timeout)
    except OSError as exc:
        raise RemoteError("remote_not_ready", f"cannot run remote-runner: {exc}")
    except subprocess.TimeoutExpired:
        raise RemoteError(timeout_failure, "remote-runner timed out")


def remote_doctor(host):
    result = remote_cli(["doctor", "--host", host, "--json"])
    raw = result.stdout.strip()
    try:
        data = json.loads(raw.splitlines()[-1] if raw else "")
    except (ValueError, IndexError):
        detail = (result.stderr.strip().splitlines() or
                  ["remote-runner doctor did not return JSON"])[-1]
        raise RemoteError("remote_not_ready", detail)
    if not isinstance(data, dict):
        raise RemoteError("remote_not_ready", "remote-runner doctor returned an invalid report")
    return data


def remote_checks(host):
    data = remote_doctor(host)
    return {check.get("id"): check for check in data.get("checks", [])
            if isinstance(check, dict) and check.get("id")}


def remote_integration_id(executor):
    return REMOTE_INTEGRATION_IDS.get(executor, executor)


def remote_ready(checks, host, executor):
    """Return the one-line fix when the executor is unusable on the host."""
    integration_id = remote_integration_id(executor)
    connection = checks.get("connection")
    if connection and connection.get("status") != "ok":
        return connection.get("detail") or f"host {host} is unreachable"
    integration = checks.get(f"integration-{integration_id}")
    if not integration:
        return (f"{executor} is not an enabled integration on {host}; add "
                f"\"{integration_id}\" to that host's \"integrations\" in the remote-runner "
                f"config, then run remote-runner provision --host {host} --apply")
    if integration.get("status") == "fail":
        return integration.get("detail") or f"{executor} is not installed on {host}"
    auth = checks.get(f"integration-{integration_id}-auth")
    if auth and auth.get("status") in ("fail", "warn"):
        detail = auth.get("detail") or ""
        if auth.get("status") == "fail" or "not signed in" in detail:
            fix = f"run remote-runner auth {integration_id} --host {host} --login"
            if "remote-runner auth" in detail:
                return detail
            return f"{detail or executor + ' is not signed in'}; {fix}"
    for check_id, check in checks.items():
        if check.get("status") != "fail":
            continue
        # Another integration's problem does not block this executor; missing
        # remote tools, roots or state do.
        if check_id.startswith("remote-") or check_id.startswith("local-root"):
            return check.get("detail") or f"{check_id} failed on {host}"
    return None


def remoteify(value):
    if isinstance(value, str):
        # The resolved form guards a root reached through a symlink.
        resolved = str(Path(REMOTE_POLICY_ROOT).resolve())
        return value.replace(resolved, REMOTE_BASE_PLACEHOLDER).replace(
            REMOTE_POLICY_ROOT, REMOTE_BASE_PLACEHOLDER)
    if isinstance(value, list):
        return [remoteify(item) for item in value]
    if isinstance(value, dict):
        return {key: remoteify(item) for key, item in value.items()}
    return value


def remote_access_policy(executor, role, strict=False):
    policy = access_policy(AccessRequest(
        executor, role, REMOTE_POLICY_ROOT + "/tree",
        out_path=REMOTE_POLICY_ROOT + "/run", strict=strict,
        common_dir=REMOTE_POLICY_ROOT + "/tree/.git",
        home_dirs=[REMOTE_POLICY_ROOT + "/run"]))
    policy["argv"] = remoteify(policy["argv"])
    policy["env"] = remoteify(policy["env"])
    policy["access"] = remoteify(policy["access"])
    return policy


def resolve_remote_access(access, remote_base):
    if not remote_base:
        return remoteify(access)
    text = json.dumps(access, ensure_ascii=False).replace(REMOTE_BASE_PLACEHOLDER, remote_base)
    return json.loads(text)


def safe_remote_name(value):
    name = re.sub(r"[^A-Za-z0-9._-]+", "_", str(value or "task")).strip("._") or "task"
    return name[:120]


def remote_task_dir(task_id):
    """Stable per-id directory; sanitized ids that collide stay separate."""
    raw = str(task_id or "")
    return f"{safe_remote_name(raw)}-{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:8]}"


def remote_base_rel(project, task_id):
    return f"{REMOTE_BASE_DEFAULT}/{safe_remote_name(project)}/{remote_task_dir(task_id)}"


def remote_delegate_ref(task_id):
    name = re.sub(r"[^A-Za-z0-9._/-]+", "-", str(task_id))
    name = re.sub(r"\.{2,}", ".", name).strip("/.")
    if name.endswith(".lock"):
        name += "-ref"
    return ("refs/delegate/" + name) if name else "refs/delegate/task"


def _shell_remote_var(name, value):
    return (f"{name}={shlex.quote(value)}\n"
            f"{name}=\"${{{name}//{REMOTE_BASE_PLACEHOLDER}/$R}}\"\n")


def remote_exec_script(executor, model, role, policy):
    """Shell wrapper that runs one executor inside the remote checkout.

    `R` is the absolute remote per-task directory exported by the driver. The
    composed prompt is a file under `$R/run`; it reaches the executor from that
    file, never from this wrapper's argv or the remote-runner argv.
    """
    lines = ["set -e"]
    variables: list[str] = []

    def shell_arg(value):
        if REMOTE_BASE_PLACEHOLDER not in value:
            return shlex.quote(value)
        if value.startswith(REMOTE_BASE_PLACEHOLDER):
            suffix = value[len(REMOTE_BASE_PLACEHOLDER):]
            return '"$R' + suffix + '"'
        name = f"DELEGATE_ARG_{len(variables)}"
        variables.append(_shell_remote_var(name, value))
        return f'"${name}"'

    if executor == "opencode":
        for key, value in policy["env"].items():
            name = "DELEGATE_ENV_" + re.sub(r"[^A-Za-z0-9_]", "_", key)
            variables.append(_shell_remote_var(name, value))
            lines.append(f'export {key}="${{{name}}}"')
        lines.append('PROMPT=$(cat "$R/run/prompt.md"; printf x)')
        lines.append('PROMPT=${PROMPT%x}')
        argv = ["opencode", "run", "--standalone", "--archived", "-m", model]
        guard_argv(argv, executor)
        lines.append("exec " + " ".join(shlex.quote(arg) for arg in argv) + ' "$PROMPT"')
    elif executor == "agy":
        argv = ["agy", "--model", model, "--output-format", "text"] + policy["argv"]
        guard_argv(argv, executor)
        lines.append("exec " + " ".join(shell_arg(arg) for arg in argv) +
                     ' < "$R/run/prompt.md"')
    elif executor == "codex":
        effort = "high" if role == "review" else "medium"
        sandbox = "read-only" if role == "review" else "workspace-write"
        argv = [
            "codex", "-a", "never", "exec", "--model", model,
            "-c", f"model_reasoning_effort={effort}", "--sandbox", sandbox,
            "--skip-git-repo-check", "--ephemeral", "-C", REMOTE_BASE_PLACEHOLDER + "/tree",
        ] + policy["argv"] + ["-o", REMOTE_BASE_PLACEHOLDER + "/run/last.md", "-"]
        guard_argv(argv, executor)
        lines.append("exec " + " ".join(shell_arg(arg) for arg in argv) +
                     ' < "$R/run/prompt.md"')
    else:
        raise RemoteError("remote_error", f"unknown executor {executor}")
    return "\n".join(variables + lines) + "\n"


@dataclass
class RemoteDriverScript:
    """The inputs of one remote-run driver script, named so the caller cannot swap them."""
    task_id: str
    task: str
    role: str
    branch: str
    sent: str
    project: str
    digest: str
    token: str


def _driver_header(driver):
    """Set every shell variable and the failure traps the rest of the driver uses."""
    q = shlex.quote
    project_dir = safe_remote_name(driver.project)
    task_dir = remote_task_dir(driver.task_id)
    return f"""#!/bin/bash
set -u
id={q(driver.task_id)}
branch={q(driver.branch)}
sent={q(driver.sent)}
role={q(driver.role)}
msg={q(f"{driver.task_id}: {driver.task} (committed by the delegate runner)")}
token={q(driver.token)}
common=$(git rev-parse --path-format=absolute --git-common-dir)
stage="$common/delegate/{driver.digest}"
R="$HOME/.atomic-skills/delegate/remote/{project_dir}/{task_dir}"
tree="$R/tree"
run="$R/run"
res="$PWD/{REMOTE_RESULT_PREFIX}{driver.digest}"
cleanup() {{
  [ -n "${{run:-}}" ] && rm -rf "$run"
  [ -n "${{stage:-}}" ] && rm -rf "$stage"
}}
trap 'cleanup; exit 143' TERM INT HUP
trap cleanup EXIT
rm -rf "$run" "$res"
mkdir -p "$R"
"""


def _driver_run_id(driver):
    """Find and announce the remote-runner run id this script belongs to."""
    q = shlex.quote
    token = driver.token
    return f"""# Identify this run exactly. remote-runner writes a record whose first line is
# the pid of the session leader it started; this script runs below it (under
# `timeout` and a login shell), so that pid is this script or one of its
# ancestors. The stderr line lets the local runner read the id without ever
# guessing from a list of new ids.
state="${{REMOTE_RUNNER_REMOTE_STATE:-$HOME/.local/state/remote-runner}}"
run_id="${{REMOTE_RUNNER_RUN_ID:-}}"
if [ -z "$run_id" ] && [ -d "$state/runs" ]; then
  ancestors=" $$ "
  pid=$$
  depth=0
  while [ "$depth" -lt 16 ]; do
    pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
    case "$pid" in ''|0|1|*[!0-9]*) break ;; esac
    ancestors="$ancestors$pid "
    depth=$((depth + 1))
  done
  # Newest first: a stale record for a reused pid must never win over the one
  # remote-runner wrote for this run immediately before starting it.
  for name in $(ls -1t "$state/runs" 2>/dev/null); do
    case "$name" in .*|*.env|*.cancel|*.gate|*.owner) continue ;; esac
    rec="$state/runs/$name"
    [ -f "$rec" ] || continue
    leader=$(sed -n '1p' "$rec" 2>/dev/null)
    case "$leader" in ''|*[!0-9]*) continue ;; esac
    case "$ancestors" in *" $leader "*) run_id="$name"; break ;; esac
  done
fi
if [ -n "$run_id" ]; then
  printf '%s alive pgid=%s\\n' "$run_id" "$$" > "$R/.delegate-run-$token"
  printf '__DELEGATE_REMOTE_RUN__ %s %s\\n' "$token" "$run_id" >&2
fi
"""


def _driver_checkout(driver):
    """Reuse or create the checkout and publish the run directory the executor reads."""
    token = driver.token
    return f"""# Reuse only a checkout that is exactly the commit being sent and clean.
# Anything else is remote work that never reached the local branch: keep it
# under a timestamped name instead of deleting it.
reuse=0
kept=""
kept_head=""
if [ -d "$tree/.git" ]; then
  kept_head=$(git -C "$tree" rev-parse HEAD 2>/dev/null || true)
  if [ -n "$kept_head" ] && [ "$kept_head" = "$sent" ] && \
      [ "$(git -C "$tree" symbolic-ref --short -q HEAD)" = "$branch" ] && \
      [ -z "$(git -C "$tree" status --porcelain 2>/dev/null)" ]; then
    reuse=1
  elif [ -n "$kept_head" ] && \
      [ "$(git -C "$tree" symbolic-ref --short -q HEAD)" = "$branch" ] && \
      [ -z "$(git -C "$tree" status --porcelain 2>/dev/null)" ] && \
      git -C "$tree" fetch -q "$stage/code.bundle" "$sent" 2>/dev/null && \
      git -C "$tree" merge-base --is-ancestor "$kept_head" "$sent" 2>/dev/null && \
      git -C "$tree" reset -q --hard "$sent"; then
    # A clean checkout whose commit is already part of what is being sent
    # holds nothing unfetched: move it forward in place.
    reuse=1
    kept_head=""
  else
    stamp=$(date -u +%Y%m%dT%H%M%SZ)
    kept="$R/kept-$stamp"
    n=1
    while [ -e "$kept" ]; do kept="$R/kept-$stamp-$n"; n=$((n+1)); done
    mv "$tree" "$kept" || exit 70
  fi
fi
if [ "$reuse" != 1 ]; then
  git init -q "$tree" || exit 70
  git -C "$tree" fetch -q "$stage/code.bundle" "$sent:refs/heads/$branch" || exit 70
  git -C "$tree" symbolic-ref HEAD "refs/heads/$branch" || exit 70
  git -C "$tree" reset -q --hard "$sent" || exit 70
fi
mkdir -p "$run"
cp "$stage/prompt.md" "$run/prompt.md"
if [ -d "$stage/attachments" ]; then cp -a "$stage/attachments" "$run/attachments"; fi
if [ -f "$stage/diff.txt" ]; then cp "$stage/diff.txt" "$run/diff.txt"; fi
cp "$stage/exec.sh" "$run/exec.sh"
printf '__DELEGATE_REMOTE_WORK__\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' \
  "$token" "$tree" "$branch" "$sent" "${{kept:--}}" "${{kept:+$kept_head}}" >&2
"""


def _driver_execute(driver):
    """Run the executor, commit its work on an implement run, and collect the result."""
    q = shlex.quote
    review = driver.role == "review"
    return f"""export R
cd "$tree" || exit 70
bash "$run/exec.sh" >"$run/stdout" 2>"$run/stderr"
code=$?
received=$(git -C "$tree" rev-parse HEAD)
dirty=0
if [ -n "$(git -C "$tree" status --porcelain)" ]; then dirty=1; fi
commit_rc=0
if [ {q('1' if not review else '0')} = 1 ] && {{ [ "$dirty" = 1 ] || [ "$received" != "$sent" ]; }}; then
  if [ "$dirty" = 1 ]; then
    git -C "$tree" add -A
    git -C "$tree" -c user.name="Delegate Runner" -c user.email="delegate@localhost" \
        commit -q -m "$msg" >>"$run/commit.log" 2>&1
    commit_rc=$?
  fi
  received=$(git -C "$tree" rev-parse HEAD)
fi
if [ "$received" != "$sent" ]; then
  git -C "$tree" bundle create "$run/result.bundle" "$branch" >/dev/null 2>&1 || true
fi
{{
  printf 'token=%s\\n' "$token"
  printf 'exit=%s\\n' "$code"
  printf 'received=%s\\n' "$received"
  printf 'dirty=%s\\n' "$dirty"
  printf 'commit_rc=%s\\n' "${{commit_rc:-}}"
  printf 'remote_base=%s\\n' "$R"
  printf 'tree=%s\\n' "$tree"
}} > "$run/meta.txt"
mkdir -p "$res"
cp "$run/stdout" "$run/stderr" "$run/meta.txt" "$res/"
for f in last.md result.bundle commit.log; do
  if [ -f "$run/$f" ]; then cp "$run/$f" "$res/"; fi
done
exit 0
"""


def remote_driver_script(driver):
    """The shell script that runs one executor inside the remote checkout."""
    return "".join([
        _driver_header(driver),
        _driver_run_id(driver),
        _driver_checkout(driver),
        _driver_execute(driver),
    ])


def remote_run_marker(path, token):
    """Return the run id this driver reported, from its stderr marker line."""
    try:
        text = Path(path).read_text(errors="replace")
    except OSError:
        return None
    run_id = None
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 3 and parts[0] == REMOTE_RUN_MARKER and parts[1] == token:
            if re.fullmatch(r"[0-9a-fA-F-]{36}", parts[2]):
                run_id = parts[2]
    return run_id


def remote_work_marker(path, token):
    """Return where this run kept the remote work, from its stderr marker line."""
    try:
        text = Path(path).read_text(errors="replace")
    except OSError:
        return None
    work: Optional[dict[str, object]] = None
    for line in text.splitlines():
        parts = line.split("\t")
        if len(parts) == 7 and parts[0] == REMOTE_WORK_MARKER and parts[1] == token:
            work = {"dir": parts[2], "branch": parts[3], "head": parts[4]}
            if parts[5] != "-":
                # An earlier checkout that held work never fetched back.
                work["previous"] = {"dir": parts[5], "head": parts[6]}
    return work


def remote_kill(host, run_id):
    if not run_id:
        return False
    try:
        result = remote_cli(["kill", "--host", host, run_id], timeout=60)
        return result.returncode == 0
    except RemoteError:
        return False


def remote_stop(host, run_id):
    """Stop exactly one run; say whether the stop was confirmed."""
    if not run_id:
        return "no_id"
    return "ok" if remote_kill(host, run_id) else "failed"


def _kill_limit(pending, kill_result):
    if kill_result in ("failed", "no_id"):
        access = pending.get("access")
        if isinstance(access, dict):
            access.setdefault("limits", []).append(
                f"remote-runner kill did not confirm a stop ({kill_result}); "
                f"check `remote-runner runs --host {pending.get('host')}` on the host")


def _remote_record_failure(pending, failure, detail=None, **extra):
    kill_result = extra.get("remote_kill") or pending.pop("_remote_kill", None)
    if kill_result:
        extra["remote_kill"] = kill_result
        _kill_limit(pending, kill_result)
    work = extra.get("remote_work_kept") or pending.pop("_remote_work", None)
    if work and failure != "none":
        extra["remote_work_kept"] = work
    for key in [key for key in pending if key.startswith("_")]:
        pending.pop(key)
    pending.update(failure=failure, completed=now().isoformat(timespec="microseconds"), **extra)
    if detail:
        pending["remote_error"] = detail
    append(pending)
    return pending


def _copy_result(src, dest):
    try:
        if Path(src).is_file():
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)
    except OSError:
        pass


def cmd_remote_clean(a):
    cwd = str(Path(a.cwd).resolve())
    project = a.project or Path(git(cwd, "rev-parse", "--show-toplevel") or cwd).name
    target = shlex.quote(safe_remote_name(project))
    if a.id:
        target += "/" + shlex.quote(remote_task_dir(a.id))
    snippet = 'base="$HOME/.atomic-skills/delegate/remote"; rm -rf "$base"/' + target
    staging = Path(tempfile.mkdtemp(prefix=".delegate-clean-", dir=cwd))
    try:
        subprocess.run(["git", "init", "-q", str(staging)], check=True, capture_output=True)
        sync = remote_cli(["sync", "--host", a.host, str(staging)],
                          timeout=max(120, a.timeout + 120))
        if sync.returncode != 0:
            detail = (sync.stderr.strip().splitlines() or ["remote-clean sync failed"])[-1]
            print(f"delegate: {detail}", file=sys.stderr)
            sys.exit(1)
        result = remote_cli(
            ["run", "-n", "--host", a.host, "-C", str(staging), "--wait", str(a.wait),
             "--", snippet], timeout=max(120, a.timeout + 120))
    except RemoteError as exc:
        print(f"delegate: {exc.detail}", file=sys.stderr)
        sys.exit(1)
    except subprocess.CalledProcessError as exc:
        print(f"delegate: cannot prepare the remote-clean staging repository: {exc}",
              file=sys.stderr)
        sys.exit(1)
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    if result.returncode != 0:
        detail = (result.stderr.strip().splitlines() or ["remote-clean failed"])[-1]
        print(f"delegate: {detail}", file=sys.stderr)
        sys.exit(1)
    print("cleaned", a.id or project)

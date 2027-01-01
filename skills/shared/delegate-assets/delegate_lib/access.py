import dataclasses, json, os, re, secrets, subprocess, sys, tempfile
from pathlib import Path

from delegate_lib.config import (
    ARGV_PROMPT_EXECUTORS, FORBIDDEN_ARGV_FLAGS, HOME, MAX_ARG_BYTES, PROMPT_FILE_MESSAGE, model_with_variant,
)
from delegate_lib.codex_version import codex_version
from delegate_lib.core import (
    find, find_optional, git_common_dir, is_within, unique_paths,
)

# The Codex permission profile a local reviewer runs under (see codex_version).
CODEX_REVIEW_PROFILE = "delegate_review"


# A review's shell rules deny the commands that write git state or open a
# network connection. OpenCode applies the last matching rule, so the shell
# allow comes first and these denies follow it. A shell can still write or
# reach the network another way; `review_wrote` remains the second barrier.
REVIEW_SHELL_DENY = (
    "git commit*", "git push*", "git add*", "git rm*", "git mv*", "git reset*",
    "git checkout*", "git switch*", "git restore*", "git merge*", "git rebase*",
    "git cherry-pick*", "git revert*", "git am*", "git apply*", "git stash*",
    "git tag*", "git branch*", "git worktree*", "git update-ref*", "git config*",
    "git remote*", "git fetch*", "git pull*", "git clean*", "git gc*",
    "curl*", "wget*", "ssh*", "scp*", "rsync*", "nc *",
)
REVIEW_LIMITS = (
    "OpenCode has no sandbox: the reviewer's shell rules deny git write "
    "commands and the usual network commands, but a shell can still write "
    "or reach the network another way",
    "review_wrote still checks the tree",
)


def _opencode_permission_rules(context):
    """The role rules both OpenCode policies start from.

    OpenCode applies the last matching rule, so the shell allow comes before
    the review denies that follow it.
    """
    rules = [
        {"action": "external_directory", "resource": "*", "effect": "deny"},
        {"action": "read", "resource": "*", "effect": "allow"},
        {"action": "shell", "resource": "*", "effect": "allow"},
    ]
    if context.review:
        rules += [{"action": "shell", "resource": pattern, "effect": "deny"}
                  for pattern in REVIEW_SHELL_DENY]
    return rules


@dataclasses.dataclass
class AccessRequest:
    """The inputs of one access policy: who runs, where, and what it may reach."""

    executor: str
    role: str
    cwd: str
    out_path: object = None
    strict: bool = False
    common_dir: object = None
    home_dirs: object = None
    remote: bool = False


@dataclasses.dataclass
class AccessContext:
    """The resolved paths and role flags every access branch reads."""

    executor: str
    role: str
    cwd: str
    strict: bool
    review: bool
    common: str
    home_dirs: list
    extra_read: list
    git_common_limit: str
    out_path: object = None
    remote: bool = False


def _claude_access(context):
    # Verified on Claude Code 2.1.340:
    # - `--settings <json>` is honoured together with `--setting-sources ""`
    #   and `--safe-mode`: the run loads no settings file (so no apiKeyHelper
    #   or endpoint applies) and still gets the settings below.
    # - The keys are sandbox.enabled, sandbox.autoAllowBashIfSandboxed,
    #   sandbox.allowUnsandboxedCommands, sandbox.failIfUnavailable,
    #   sandbox.filesystem.allowWrite, sandbox.filesystem.denyWrite,
    #   sandbox.network.allowedDomains and sandbox.network.strictAllowlist.
    # - Network is blocked by default inside the sandbox.
    # - The sandbox always lets a command write the process's working
    #   directory and its TMPDIR, and that cannot be removed. Claude Code
    #   keeps its own files under CLAUDE_CODE_TMPDIR (<dir>/claude-<uid>/,
    #   <dir>/claude-host-<uid>/). The TMPDIR the sandboxed Bash sees is
    #   <dir>/claude-<uid> only when <dir> is at most 33 characters long; from
    #   34 characters on it is /tmp/claude-<uid> (measured on 2.1.340: 33 ->
    #   <dir>/claude-<uid>, 34, 36, 42, 46, 50, 62, 72, 81 ->
    #   /tmp/claude-<uid>). Either way the shell can write only there and in
    #   the scratch. The runner therefore sets CLAUDE_CODE_TMPDIR (and TMPDIR)
    #   to a per-run scratch directory, so Claude Code's own files stay in
    #   that scratch and are removed with it. The scratch is a short name
    #   (cs-<6 hex>) in the runner's own temporary directory ($TMPDIR), not
    #   under --out: the user's $TMPDIR is where temporary files belong, and a
    #   short $TMPDIR (21 characters for /Volumes/External/tmp) keeps the
    #   whole path within 33 characters, so the shell's TMPDIR stays in the
    #   scratch too instead of falling back to /tmp. The policy env lands after
    #   child_environment removes the inherited CLAUDE* variables, so the
    #   scratch reaches the child. The child starts in the scratch and the
    #   worktree is added for reading with `--add-dir`.
    # - Under `--permission-mode dontAsk` a command that looks like a write is
    #   denied by the permission layer even with autoAllowBashIfSandboxed,
    #   unless a `permissions.allow` rule allows `Bash`.
    # - A run creates a `.claude/` folder in its working directory: with the
    #   scratch as the working directory, that folder lands in the scratch,
    #   not in the worktree.
    # Policy and strict stay the same policy: strict only removes grants, and
    # there is nothing here to remove.
    scratch = str(Path(os.path.realpath(tempfile.gettempdir())) / f"cs-{secrets.token_hex(3)}")
    deny_write = [context.cwd]
    if context.common and context.common != context.cwd:
        deny_write.append(context.common)
    settings = {
        "sandbox": {
            "enabled": True, "autoAllowBashIfSandboxed": True,
            "allowUnsandboxedCommands": False, "failIfUnavailable": True,
            "filesystem": {"allowWrite": [scratch], "denyWrite": deny_write},
            "network": {"allowedDomains": [], "strictAllowlist": True},
        },
        "permissions": {"allow": ["Bash"]},
    }
    argv = ["--tools", "Read,Grep,Glob,Bash", "--permission-mode", "dontAsk",
            "--add-dir", context.cwd]
    for path in context.extra_read:
        if path != context.cwd:
            argv += ["--add-dir", path]
    argv += ["--settings", json.dumps(settings, separators=(",", ":"))]
    return {"argv": argv, "env": {"TMPDIR": scratch, "CLAUDE_CODE_TMPDIR": scratch},
            "scratch": scratch, "launch_cwd": scratch, "access": {
        "mode": "strict" if context.strict else "policy", "network": False, "git_write": False,
        "extra_read": context.extra_read, "limits": [
            "claude runs Bash inside Claude Code's sandbox: it writes only its TMPDIR "
            "(<scratch>/claude-<uid> for a scratch of at most 33 characters, otherwise "
            "/tmp/claude-<uid>) and the scratch, reaches no network host and cannot write "
            "the worktree or the git directory",
            "the Read, Grep and Glob tools run outside the sandbox and cannot write; "
            "review_wrote still checks the tree"]}}


def _strict_access(context):
    # Strict removes grants from the default role policy; it never adds a
    # CLI's factory bypass. Every branch helper is therefore a subset of the
    # same executor and role in the policy branch.
    if context.executor == "codex":
        return _strict_codex_access(context)
    if context.executor == "opencode":
        return _strict_opencode_access(context)
    if context.executor == "agy":
        return _strict_agy_access(context)
    sys.exit(f"delegate: unknown executor {context.executor}")


def _strict_codex_access(context):
    # build_argv keeps the per-role sandbox (workspace-write for
    # implement, read-only for review). Strict only removes the
    # workspace-write network switch and the extra writable directory.
    limits = ["strict: no network and no --add-dir; "
              "the codex sandbox mode is unchanged"]
    result = {"argv": [], "env": {}, "access": {
        "mode": "strict", "network": False, "git_write": False,
        "extra_read": [], "limits": limits}}
    if context.review:
        _codex_review_scratch(context, result)
    return result



def toml_string(text):
    """A TOML basic string. TOML refuses a raw control character (U+0000 to
    U+001F and U+007F) and the surrogate pairs json.dumps writes outside the
    BMP, so only those, the quote and the backslash are escaped."""
    out = []
    for ch in text:
        if ch in '"\\':
            out.append("\\" + ch)
        elif ord(ch) < 0x20 or ord(ch) == 0x7F:
            out.append(f"\\u{ord(ch):04X}")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


def _codex_review_scratch(context, result):
    """Give a local Codex reviewer a scratch it can write, when the CLI allows it.

    The read-only sandbox refuses every write, so a reviewer could not create
    the temporary directory a test suite needs (848 of 900 tests failed only
    for that in a review of 13/12/2026). From codex-cli 0.170.0 a named
    permission profile reads the whole disk, as read-only did, and writes only
    the scratch; build_argv then drops `--sandbox read-only`, which would win
    over the profile. The scratch is a short name (cx-<6 hex>) in the runner's
    $TMPDIR and is removed with the run. A login shell may set TMPDIR again
    (a ~/.zshenv that exports it), so the scratch also reaches the reviewer as
    DELEGATE_SCRATCH, which the review prompt tells it to use as TMPDIR.

    A remote review, an older or an unknown CLI keeps the read-only sandbox.
    """
    limits = result["access"]["limits"]
    if context.remote:
        limits.append("a remote codex review keeps the read-only sandbox, which writes "
                      "nowhere: the runner does not check the remote CLI's version")
        return
    path = find_optional("codex")
    version, supported = codex_version(path) if path else ("unknown", False)
    if not supported:
        limits.append(f"codex {version} has no permission profile the runner uses "
                      "(needs codex-cli 0.170.0 or newer): the read-only sandbox "
                      "writes nowhere, so a test that needs a temporary directory fails")
        return
    scratch = str(Path(os.path.realpath(tempfile.gettempdir())) / f"cx-{secrets.token_hex(3)}")
    filesystem = "{" + toml_string(":root") + '="read",' + toml_string(scratch) + '="write"}'
    result["argv"] += ["-c", f"permissions.{CODEX_REVIEW_PROFILE}.filesystem={filesystem}",
                       "-c", f'default_permissions="{CODEX_REVIEW_PROFILE}"']
    result["env"].update({"TMPDIR": scratch, "DELEGATE_SCRATCH": scratch})
    result["scratch"] = scratch
    limits.append("codex reviews under a permission profile that reads the whole "
                  "disk and writes only the scratch ($DELEGATE_SCRATCH); no network")


def _strict_opencode_access(context):
    # Same role rules as the default, minus web access and every grant
    # outside the worktree. No approval bypass: the explicit permission
    # rules and the private server remain in place.
    rules = _opencode_permission_rules(context)
    rules += [
        {"action": "webfetch", "resource": "*", "effect": "deny"},
        {"action": "websearch", "resource": "*", "effect": "deny"},
        {"action": "edit", "resource": "*", "effect": "deny"},
    ]
    if not context.review:
        rules.append({"action": "edit", "resource": "*", "effect": "allow"})
        for path in ("..", "../*"):
            rules.append({"action": "edit", "resource": path, "effect": "deny"})
        for path in unique_paths([context.common, *context.home_dirs]):
            if path and not is_within(path, context.cwd):
                rules.append({"action": "edit", "resource": f"{path}/*",
                              "effect": "deny"})
    env = {"OPENCODE_CONFIG_CONTENT": json.dumps({"permissions": rules})}
    if context.review:
        limits = list(REVIEW_LIMITS)
    else:
        limits = [
            "OpenCode has no sandbox: shell runs with the host user's "
            "filesystem and network authority",
            "strict: webfetch and websearch are denied and only the "
            "worktree is editable; shell can still reach the network "
            "and write elsewhere",
            "edit tool is limited to the worktree; shell can still write "
            "elsewhere",
        ]
    return {"argv": [], "env": env, "access": {
        "mode": "strict", "network": not context.review,
        "git_write": not context.review,
        "extra_read": [], "limits": limits}}


def _strict_agy_access(context):
    # Review inputs (cards and outputs) are the only outside-worktree
    # reads strict keeps; the git common directory and read_url go away.
    strict_extra = unique_paths(context.home_dirs) if context.review else []
    allow = [f"read_file({context.cwd})"]
    allow += [f"read_file({path})" for path in strict_extra if path != context.cwd]
    deny = []
    limits = []
    if context.review:
        allow += [f"command({command})" for command in (
            "git diff", "git log", "git show", "git status", "git rev-parse")]
        deny = [f"write_file({path})" for path in unique_paths([context.cwd, *strict_extra])]
        limits.append("agy keeps the worktree read-write on its sandbox mount; "
                      "write_file is denied and review_wrote still checks the tree")
    else:
        allow += [f"write_file({context.cwd})", "command(git)"]
    limits.append("strict: no read_url, no git common directory and no "
                  "directory outside the worktree except attached review inputs")
    settings = {
        "toolPermission": "proceed-in-sandbox",
        "allowNonWorkspaceAccess": bool(strict_extra),
        "permissions": {"allow": allow, "deny": deny},
    }
    argv = ["--sandbox", "--settings", json.dumps(settings, separators=(",", ":"))]
    return {"argv": argv, "env": {}, "access": {
        "mode": "strict", "network": False, "git_write": False,
        "extra_read": strict_extra, "limits": limits}}


def _policy_access(context):
    if context.executor == "codex":
        result = _policy_codex_access(context)
    elif context.executor == "opencode":
        result = _policy_opencode_access(context)
    elif context.executor == "agy":
        result = _policy_agy_access(context)
    else:
        sys.exit(f"delegate: unknown executor {context.executor}")
    if result["access"]["git_write"] and context.common:
        result["access"]["limits"].append(context.git_common_limit)
    return result


def _policy_codex_access(context):
    argv, limits = [], []
    network = True
    if context.review:
        # Read-only is the reviewer guarantee. The network switch is
        # workspace-write only, so network cannot be added without also
        # allowing writes in the worktree.
        network = False
        limits.append("codex read-only sandbox cannot enable network; "
                      "sandbox_workspace_write.network_access needs --sandbox workspace-write")
    else:
        # codex --help: "--add-dir <DIR> Additional directories that should be
        #   writable alongside the primary workspace"
        # codex config reference: "sandbox_workspace_write.network_access boolean
        #   Allow outbound network access inside the workspace-write sandbox."
        argv += ["-c", "sandbox_workspace_write.network_access=true"]
        if context.common:
            # Codex protects <workspace>/.git as read-only; adding the
            # common directory is what lets the executor commit.
            argv += ["--add-dir", context.common]
    result = {"argv": argv, "env": {}, "access": {
        "mode": "policy", "network": network, "git_write": not context.review,
        "extra_read": context.extra_read, "limits": limits}}
    if context.review:
        _codex_review_scratch(context, result)
    return result


def _policy_opencode_access(context):
    # opencode run --help: "--auto Auto-approve permissions that are not
    #   explicitly denied"; the policy does not use it. The installed CLI
    #   (v2.3.2) reads OPENCODE_CONFIG_CONTENT as a JSON config document;
    #   V2 uses "permissions" (plural), "shell" (not "bash") and
    #   {action, resource, effect} rules, documented at
    #   https://opencode.ai/docs/permissions. path rules are supported.
    # It has no sandbox or network switch; shell keeps host authority.
    rules = _opencode_permission_rules(context)
    rules.append({"action": "webfetch", "resource": "*", "effect": "allow"})
    if context.review:
        # OpenCode applies the last matching rule, so this deny after the
        # allow above is what denies the web fetch tool for a reviewer.
        rules.append({"action": "webfetch", "resource": "*", "effect": "deny"})
    # Web Search under "allow" asks for input that a headless run cannot
    # give; OpenCode v2.3.2 then exits 1 ("Cancelled a request for input
    # this run cannot answer: Web Search") even when the work is done.
    # Under "deny" the tool is refused and the run ends with exit 0.
    rules += [
        {"action": "websearch", "resource": "*", "effect": "deny"},
        {"action": "edit", "resource": "*", "effect": "deny"},
    ]
    limits = ["websearch is denied: OpenCode's Web Search asks for input a "
              "headless run cannot answer; webfetch and the shell keep network access"]
    # External reads are checked before read/edit; allow only the git
    # common directory, cards and outputs, never every directory.
    for path in context.extra_read:
        rules.append({"action": "external_directory", "resource": f"{path}/*",
                      "effect": "allow"})
    # FileAccess.resolve gives an internal path relative to the location
    # (e.g. "src/a.py") and an external path as an absolute path. So "*"
    # covers the worktree, the absolute common path covers a linked
    # worktree's git directory, and the external_directory grants above
    # bound the rest. Deny project-parent paths and the read-only outputs.
    if not context.review:
        rules.append({"action": "edit", "resource": "*", "effect": "allow"})
        if context.common:
            rules.append({"action": "edit", "resource": f"{context.common}/*",
                          "effect": "allow"})
        for path in ("..", "../*"):
            rules.append({"action": "edit", "resource": path, "effect": "deny"})
        for path in unique_paths(context.home_dirs):
            if not is_within(path, context.cwd):
                rules.append({"action": "edit", "resource": f"{path}/*",
                              "effect": "deny"})
    env = {"OPENCODE_CONFIG_CONTENT": json.dumps({"permissions": rules})}
    if context.review:
        limits.extend(REVIEW_LIMITS)
    else:
        limits.append("OpenCode has no sandbox: shell runs with the host "
                      "user's filesystem and network authority")
        limits.append("edit tool is limited to the worktree and git common "
                      "directory; shell can still write elsewhere")
    return {"argv": [], "env": env, "access": {
        "mode": "policy", "network": not context.review,
        "git_write": not context.review,
        "extra_read": context.extra_read, "limits": limits}}


def _policy_agy_access(context):
    # agy --help: "--sandbox Run in a sandbox with terminal restrictions
    #   enabled"; "--settings Settings for this session only, never saved:
    #   a JSON object of settings.json keys, inline or as a file path";
    #   "--add-dir Add a directory to the workspace (repeatable)".
    # settings.json schema: permissions {allow, ask, deny}, toolPermission,
    # allowNonWorkspaceAccess. Permission rules use command(<prefix>) for
    # commands, e.g. "command(git status)".
    allow = ["read_file(" + context.cwd + ")"]
    allow += [f"read_file({path})" for path in context.extra_read if path != context.cwd]
    deny = []
    limits = []
    argv = []
    if context.review:
        allow += [f"command({command})" for command in (
            "git diff", "git log", "git show", "git status", "git rev-parse")]
        deny = [f"write_file({path})" for path in unique_paths(
            [context.cwd, context.common, *context.home_dirs])]
        limits.append("agy keeps the worktree read-write on its sandbox mount; "
                      "write_file is denied and review_wrote still checks the tree")
    else:
        allow = ["read_url(*)"] + allow
        allow += [f"write_file({context.cwd})", "command(git)"]
        if context.common:
            allow.append(f"write_file({context.common})")
        if context.common and not is_within(context.common, context.cwd):
            argv += ["--add-dir", context.common]
    settings = {
        "toolPermission": "proceed-in-sandbox",
        "allowNonWorkspaceAccess": True,
        "permissions": {"allow": allow, "deny": deny},
    }
    argv += ["--sandbox", "--settings", json.dumps(settings, separators=(",", ":"))]
    return {"argv": argv, "env": {}, "access": {
        "mode": "policy", "network": not context.review,
        "git_write": not context.review,
        "extra_read": context.extra_read, "limits": limits}}


def flatten_git_global(cwd, task_id):
    """Write the global git config, includes resolved, into the git directory.

    Antigravity's terminal sandbox lets git read ~/.gitconfig but not a file it
    includes (seen with agy 1.5.13 on macOS: "fatal: unable to access
    '~/.gitconfig.local': Operation not permitted"). Every git command then
    fails, the model asks to leave the sandbox, and print mode auto-denies that
    request and prints nothing. The copy lives in the worktree's git directory:
    git must already read that place, and it never shows in `git status`.

    Returns the path, or None when the global config includes nothing or the
    copy cannot be made (the run then starts as before).
    """
    def run(*args):
        return subprocess.run(["git", "-C", cwd, *args], capture_output=True)

    dest = None
    try:
        probe = run("config", "--global", "--get-regexp", r"^include(if)?\.")
        if probe.returncode or not probe.stdout.strip():
            return None
        listing = run("config", "--global", "--includes", "--list", "-z")
        git_dir = run("rev-parse", "--absolute-git-dir")
        if listing.returncode or git_dir.returncode:
            return None
        name = re.sub(r"[^A-Za-z0-9._-]", "_", task_id)
        dest = Path(os.fsdecode(git_dir.stdout).strip()) / f"delegate-{name}-{os.getpid()}.gitconfig"
        dest.unlink(missing_ok=True)
        os.close(os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
        for entry in listing.stdout.split(b"\0"):
            if not entry:
                continue
            # "key\nvalue"; a key with no value at all is a boolean true.
            key, has_value, value = entry.partition(b"\n")
            if re.match(rb"include(if)?\.", key):
                continue
            subprocess.run(["git", "config", "--file", str(dest), "--add",
                            key, value if has_value else b"true"],
                           capture_output=True, check=True)
        return dest
    except (OSError, subprocess.SubprocessError):
        if dest is not None:
            try:
                dest.unlink(missing_ok=True)
            except OSError:
                pass
        return None


def guard_argv(argv, executor):
    """Refuse an approval/sandbox bypass flag; never let one reach a child."""
    for arg in argv:
        # Only flag-shaped elements; a card or path may legitimately contain the
        # text of one of these names.
        if not str(arg).startswith("-"):
            continue
        for flag in FORBIDDEN_ARGV_FLAGS:
            if flag in str(arg):
                sys.exit(f"delegate: refusing {executor} argv containing {flag}")
    return argv


@dataclasses.dataclass
class BuildRequest:
    """One executor command line: the model, the role and the prompt card."""

    executor: str
    model: str
    role: str
    cwd: str
    card: str
    last_msg: object
    policy: object = None
    # The file that holds `card`, for a prompt too long for one argv element.
    prompt_file: object = None


def _access_context(request):
    review = request.role == "review"
    common = git_common_dir(request.cwd) if request.common_dir is None else request.common_dir
    home_dirs = ([HOME / "delegate" / "cards", HOME / "delegate" / "out"]
                 if request.home_dirs is None else list(request.home_dirs))
    if request.out_path:
        home_dirs.append(request.out_path)
    extra_read = unique_paths([common, *home_dirs])
    git_common_limit = ("git write includes the main repository's config, hooks "
                        "and other worktrees' refs")
    return AccessContext(request.executor, request.role, request.cwd, request.strict,
                         review, common, home_dirs, extra_read, git_common_limit,
                         request.out_path, request.remote)


def access_policy(request):
    """Build the flags and the audit description for one executor and role.

    One policy by role; each branch helper quotes the CLI help or config
    reference line that justifies the flag used. A CLI that cannot express a
    grant records it under `limits` instead of dropping the sandbox.

    `request.common_dir` and `request.home_dirs` are supplied by the remote
    path: its checkout and per-run directory are not local paths, so they must
    not be discovered with local git or the local runner home.
    """
    context = _access_context(request)
    if context.executor == "claude":
        return _claude_access(context)
    if context.strict:
        return _strict_access(context)
    return _policy_access(context)


def prompt_needs_file(executor, prompt):
    """Whether this prompt is too long for the one argv element `executor` takes it in."""
    return executor in ARGV_PROMPT_EXECUTORS and len(prompt.encode("utf-8")) >= MAX_ARG_BYTES


def build_argv(request):
    executor, model, role, cwd = request.executor, request.model, request.role, request.cwd
    card, last_msg = request.card, request.last_msg
    policy = request.policy or access_policy(AccessRequest(executor, role, cwd))
    if executor == "opencode":
        # opencode run --help: "--archived Create the session archived";
        # global "--standalone Run with a private server instead of the
        # background service". The policy needs its own server so the
        # OPENCODE_CONFIG_CONTENT permission rules are read; a background
        # service started earlier would ignore them. The message is an argv
        # element; a prompt above the argv limit goes by "--file File to attach
        # to the message". The runner never passes an auto-approve flag.
        message = ([PROMPT_FILE_MESSAGE, "--file", str(request.prompt_file)]
                   if request.prompt_file else [card])
        return guard_argv(
            [find("opencode"), "run", "--standalone", "--archived", "-m",
             model_with_variant(model, role), *message],
            executor)
    if executor == "claude":
        # The shape proven for headless Claude reviews:
        # claude --help: "-p, --print Print response and exit"; "--safe-mode
        #   Start with all customizations (CLAUDE.md, skills, installed plugins,
        #   hooks, MCP servers, ...) disabled"; "--no-session-persistence";
        #   "--disable-slash-commands Disable all skills and commands";
        #   "--effort <level>". The prompt is read from stdin.
        # "--setting-sources <sources> Comma-separated list of setting sources
        #   to load (user, project, local)". The empty list loads none, so an
        #   apiKeyHelper or endpoint in a settings file cannot route the
        #   review through an API: only the CLI's own login is left.
        # "--output-format json": one result object with the answer and the
        #   run's usage; claude_output.py splits the two.
        argv = [find("claude"), "--safe-mode", "-p", "--setting-sources", "",
                "--model", model, "--effort", "high"]
        return guard_argv(argv + policy["argv"] + [
            "--no-session-persistence", "--disable-slash-commands", "--output-format", "json"], executor)
    if executor == "agy":
        # The runner writes the prompt on stdin, so a composed prompt is not
        # an argv element. With stdin not a terminal agy runs the prompt once
        # and prints the answer ("--output-format Output format for print
        # mode"). No -p: since agy 1.5.13 it takes the next argument as its
        # prompt ("-p took --model as its prompt") and no longer reads stdin.
        # Checked on 1.5.12 (macOS) and 1.5.13 (Linux).
        argv = [find("agy"), "--model", model, "--output-format", "text"]
        return guard_argv(argv + policy["argv"], executor)
    if executor == "codex":
        effort = "high" if role == "review" else "medium"
        sandbox = "read-only" if role == "review" else "workspace-write"
        argv = [
            find("codex"), "-a", "never", "exec",
            "--model", model,
            "-c", f"model_reasoning_effort={effort}",
        ]
        # A reviewer with a scratch runs under the permission profile its
        # policy names; --sandbox would win over that profile.
        if not (role == "review" and policy.get("scratch")):
            argv += ["--sandbox", sandbox]
        argv += [
            "--skip-git-repo-check",
            "--ephemeral",
            "-C", cwd,
        ]
        argv += policy["argv"]
        return guard_argv(argv + ["-o", str(last_msg), "-"], executor)
    sys.exit(f"delegate: unknown executor {executor}")

from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional
import subprocess
import sys
import time

from delegate_lib.access import (
    AccessRequest, BuildRequest, access_policy, build_argv,
)
from delegate_lib.availability import (
    agy_claude_model, run_output_paths,
)
from delegate_lib.checkpoint import (
    find_resume,
)
from delegate_lib.config import (
    AGY_MODEL_PATTERNS, AGY_OPUS_MAX_INPUT_BYTES, ALIASES, ARGV_PROMPT_EXECUTORS,
    DEFAULT_IDLE_TIMEOUT_S, DEFAULT_TIMEOUT_S,
    EXECUTOR_FLAGS, HOME, MAX_ARG_BYTES, MAX_REVIEW_INPUT_BYTES, MODELS,
    OVER_MODEL_CAP, REMOVED_PROFILES, REMOVED_PROFILE_MESSAGE, RESUME_SECTION, REVIEW_CHECKS,
    REVIEW_METHODS, REVIEW_PROFILES, model_variant, review_method,
)
from delegate_lib.core import (
    append, find_optional, git, in_peak, local_machine, now,
    usage_error,
)
from delegate_lib.model_policy import (
    check_agy_claude, check_claude_review, check_model_allowed, check_muse, check_review_family,
    check_savant,
)
from delegate_lib.model_catalog import model_for
from delegate_lib.opencode_version import incompatible_message, opencode_version
from delegate_lib.claude_sandbox import claude_sandbox, sandbox_help
from delegate_lib.process import (
    ProcessTracker, ProgressWatch,
)
from delegate_lib.prompts import (
    DiffInput, compose_prompt, fenced, read_severity_rubric,
)
from delegate_lib.remote_run import (
    RemoteRunRequest, execute_remote_run,
)
from delegate_lib.slots import (
    SlotTimeoutError, get_max_slots,
)


@dataclass
class RunOptions:
    """The optional inputs of one run, with the defaults the command line uses."""
    profile: Optional[str] = None
    executor: Optional[str] = None
    model: Optional[str] = None
    cwd: Optional[str] = None
    card: Optional[str] = None
    out: Optional[str] = None
    project: Optional[str] = None
    timeout: float = DEFAULT_TIMEOUT_S
    wait_s: float = 3600
    attempt: int = 1
    pipeline_step: Optional[int] = None
    # Which reviewed method this run uses; a pipeline's second pass asks for
    # "second". Not a CLI flag of `run`.
    review_method: str = "first"
    confirmed: bool = False
    allow_peak: bool = False
    diff_range: Optional[str] = None
    attachments: Optional[list] = None
    access_mode: str = "policy"
    host: Optional[str] = None
    idle_timeout: float = DEFAULT_IDLE_TIMEOUT_S
    resume: bool = False
    allow_claude_review: bool = False
    allow_muse: bool = False
    author_family: Optional[str] = None
    # The commit a standalone review read in a temporary copy, None in place.
    reviewed_commit: Optional[str] = None
    diff_exclude: Optional[str] = None


@dataclass
class RunIdentity:
    """The profile and the executor/model/family a run resolved to."""
    profile: Optional[str]
    executor: str
    model: str
    family: Optional[str]


@dataclass
class PromptSetup:
    """The composed prompt and the facts the run paths need from it."""
    task_id: str
    cwd: str
    project: str
    card_content: str
    input_sizes: dict
    input_failure: Optional[str]
    too_large: Optional[str]
    resumed_from: Optional[str]
    attempt: int


@dataclass
class RunSetup:
    """Everything one run knows before it starts: identity, prompt, paths and pending record."""
    task_id: str
    task: str
    role: str
    options: RunOptions
    identity: RunIdentity
    cwd: str
    project: str
    card_content: str
    input_sizes: dict
    input_failure: Optional[str]
    too_large: Optional[str]
    resumed_from: Optional[str]
    attempt: int
    out_path: Path
    policy: dict
    stdout: Path
    stderr: Path
    last_msg: Path
    prompt: Path
    tracker: ProcessTracker
    pending: dict


@dataclass
class LocalRun:
    """The mutable state of one local slot acquisition and executor wait."""
    setup: RunSetup
    argv: list
    progress_files: tuple
    agy_log: Optional[Path]
    peak: bool
    deadline: float
    max_slots: int
    si: Optional[object] = None
    git_global: Optional[Path] = None
    p: Optional[subprocess.Popen] = None
    slot_file: Optional[Path] = None
    slot_data: Optional[dict] = None
    queued_at: float = 0.0
    timed_out: bool = False
    stalled: bool = False
    orphan_failure: Optional[str] = None
    interrupted_exc: Optional[BaseException] = None
    exit_seen: bool = False
    pending_return: bool = False
    pending_error: Optional[SlotTimeoutError] = None
    snap0: tuple = ()
    outside0: dict = field(default_factory=dict)
    head0: str = ""
    dirty_before: bool = False
    started: str = ""
    t0: float = 0.0
    wait_duration_s: float = 0.0
    progress: Optional[ProgressWatch] = None
    # What a Claude reviewer spent, from its JSON result (claude_output.py).
    claude_usage: Optional[dict] = None


@dataclass
class LocalOutcome:
    """The tree and failure a finished local run produced, before the record is built."""
    head1: str
    dirty_after: bool
    failure: str
    uncommitted: bool
    commits: str
    files: str


def _resolve_run_identity(role, options):
    """Turn the profile/executor/model options into a runnable identity and check the route rules."""
    alias_notice = None
    profile = options.profile
    if profile in ALIASES:
        target = ALIASES[profile]
        alias_notice = f"delegate: profile {profile} is deprecated; use --profile {target}"
        profile = target
    if profile in REMOVED_PROFILES:
        print(REMOVED_PROFILE_MESSAGE.format(name=profile), file=sys.stderr)
        sys.exit(2)
    if role == "review" and profile in REVIEW_PROFILES:
        profile = REVIEW_PROFILES[profile]
    family: Optional[str]
    if profile:
        executor, model, family = MODELS[profile]
        if profile in AGY_MODEL_PATTERNS:
            model = model_for(profile)
            if model is None:
                usage_error(f"not offered: {profile} "
                            f"({AGY_MODEL_PATTERNS[profile]} not in agy models)")
    else:
        executor, model = options.executor, options.model
        family = "anthropic" if agy_claude_model(executor, model) else None
    if not executor or not model:
        sys.exit("delegate: give --profile, or both --executor and --model")
    if executor == "opencode" and options.model and "#" in options.model:
        usage_error("OpenCode takes no reasoning level in --model: the level of Muse is fixed "
                    "(xhigh to review, high otherwise); pass the bare model name")
    check_model_allowed(role, executor, model, profile)
    if profile and options.model:
        # A --model beside a profile is an override too: it cannot move the
        # profile off its own model.
        check_model_allowed(role, executor, options.model, profile)
    check_savant(model)
    check_muse(model, options.allow_muse)
    check_claude_review(executor, role, options.allow_claude_review, options.author_family,
                        options.host)
    check_review_family(role, executor, model, family, options.author_family)
    check_agy_claude(executor, model, role, options.author_family)
    if alias_notice:
        print(alias_notice, file=sys.stderr)
    return RunIdentity(profile, executor, model, family)


def review_facts(role, options):
    """Whose work a review read, and the commit when it read a copy of it."""
    if role != "review":
        return {}
    return {
        **({"author_family": options.author_family} if options.author_family else {}),
        **({"isolated": True, "reviewed_commit": options.reviewed_commit}
           if options.reviewed_commit else {}),
    }


def _prepare_run_paths(task, role, options, identity, prompt):
    """Resolve the output paths and policy and build the pending record the run starts from."""
    task_id = prompt.task_id
    out_path = Path(options.out or HOME / "delegate" / "out" / prompt.project).resolve()
    out_path.mkdir(parents=True, exist_ok=True)
    policy = access_policy(AccessRequest(
        identity.executor, role, prompt.cwd, out_path,
        strict=options.access_mode == "strict"))
    stdout, stderr, last_msg, prompt_path = run_output_paths(
        out_path, task_id, prompt.attempt, step=options.pipeline_step)
    prompt_path.write_text(prompt.card_content, encoding="utf-8")
    tracker = ProcessTracker()
    orphans = {"found": 0, "killed": 0, "sample": [],
               "tracked": False, "polls": 0, "method": tracker.method}
    variant = model_variant(identity.model, role)
    method = review_method(identity.family, role, options.review_method)
    # A refused input or a queue timeout has an audit record, but no child snapshot.
    pending = {
        "kind": "run", "id": task_id, "project": prompt.project, "task": task, "role": role,
        "executor": identity.executor, "model": identity.model,
        **({"variant": variant} if variant else {}),
        **({"review_method": method} if method else {}), "family": identity.family,
        **review_facts(role, options),
        "attempt": prompt.attempt,
        **({"pipeline_step": options.pipeline_step} if options.pipeline_step is not None else {}),
        "user_confirmed": bool(options.confirmed),
        "duration_s": 0, "exit_code": None, "timed_out": False,
        "card": str(Path(options.card).resolve()), "prompt": str(prompt_path),
        "stdout": str(stdout), "stderr": str(stderr), "access": policy["access"],
        "orphans": orphans, **prompt.input_sizes, "machine": options.host or local_machine(),
    }
    if options.resume:
        pending["resumed_from"] = prompt.resumed_from
    return RunSetup(task_id, task, role, options, identity, prompt.cwd, prompt.project,
                    prompt.card_content, prompt.input_sizes, prompt.input_failure,
                    prompt.too_large, prompt.resumed_from, prompt.attempt, out_path, policy,
                    stdout, stderr, last_msg, prompt_path, tracker, pending)


def _record_input_failure(setup):
    """Write the record of a run refused before any executor starts."""
    pending = setup.pending
    pending["orphans"] = setup.tracker.sweep()
    pending.update(failure=setup.input_failure,
                   completed=now().isoformat(timespec="microseconds"))
    if setup.input_failure == "review_input_too_large":
        pending["hint"] = (
            f"the review prompt is {setup.input_sizes['prompt_bytes']} bytes, above {setup.too_large}; "
            "leave lockfiles and generated files out of the review diff with "
            "--diff-exclude <pathspec> (repeatable)")
        print(f"delegate: {pending['hint']}", file=sys.stderr)
    append(pending)
    return pending


def _record_cli_failure(setup, version):
    """Write the record of a run refused because the executor CLI is unsupported."""
    pending = setup.pending
    pending["orphans"] = setup.tracker.sweep()
    pending.update(failure="cli_incompatible", cli_version=version,
                   hint=incompatible_message(version),
                   completed=now().isoformat(timespec="microseconds"))
    print(f"delegate: {pending['hint']}", file=sys.stderr)
    append(pending)
    return pending


def _refuse_incompatible_cli(setup):
    """Refuse a local OpenCode whose CLI is below 2.x, before argv or a slot.

    The remote path is not checked here: it runs whatever that host has.
    """
    if setup.identity.executor != "opencode":
        return None
    path = find_optional("opencode")
    if not path:
        return None  # the launch reports a missing CLI, as before
    version, compatible = opencode_version(path)
    if compatible:
        return None
    return _record_cli_failure(setup, version)


def _refuse_no_sandbox(setup):
    """Refuse a local Claude reviewer whose sandbox cannot start, before argv or a slot.

    Claude Code would refuse to start (sandbox.failIfUnavailable) a second
    later; the record says `sandbox_unavailable` with the install command, and
    a review route moves on to its next reviewer.
    """
    if setup.identity.executor != "claude" or not find_optional("claude"):
        return None
    sandbox = claude_sandbox()
    if sandbox["ok"]:
        return None
    pending = setup.pending
    pending["orphans"] = setup.tracker.sweep()
    pending.update(failure="sandbox_unavailable", sandbox=sandbox["state"],
                   hint=sandbox_help(setup.identity.profile or "the Claude reviewer", sandbox),
                   completed=now().isoformat(timespec="microseconds"))
    print(f"delegate: {pending['hint']}", file=sys.stderr)
    append(pending)
    return pending


def _prepare_local_run(setup):
    """Build the executor argv and the local slot state, before any process starts."""
    executor = setup.identity.executor
    argv = build_argv(BuildRequest(executor, setup.identity.model, setup.role, setup.cwd,
                                   setup.card_content, setup.last_msg, setup.policy))
    progress_files: tuple = (setup.stdout, setup.stderr)
    agy_log = None
    if executor == "agy":
        # In text mode agy prints nothing until the turn ends, so a long review
        # changes no output and no file; its log is what shows it is working.
        agy_log = setup.stderr.with_suffix(".agy.log")
        argv += ["--log-file", str(agy_log)]
        progress_files += (agy_log,)
    peak = in_peak() and setup.identity.family == "deepseek"
    if peak:
        print("delegate: OpenCode Go peak window (UTC); DeepSeek on OpenCode Go costs double now — proceeding",
              file=sys.stderr)
    if executor == "codex":
        setup.last_msg.unlink(missing_ok=True)
    # Codex and Antigravity read the prompt from stdin; OpenCode takes it as an
    # argv element (see ARGV_PROMPT_EXECUTORS).
    si = open(setup.prompt, "rb") if executor in ("codex", "agy", "claude") else None
    return LocalRun(setup=setup, argv=argv, progress_files=progress_files, agy_log=agy_log,
                    peak=peak, deadline=time.time() + setup.options.wait_s,
                    max_slots=get_max_slots(executor), queued_at=time.monotonic(), si=si)


def _prepare_prompt(task_id, role, options, identity):
    """Compose the card prompt, attach the checks section and the review rubric
    (or the resume note), and check its size."""
    cwd = str(Path(options.cwd).resolve())
    # An executor that cannot read the work itself needs it in the prompt: the
    # diff of a code review, or the attached artifact of a plan review.
    if (role == "review" and EXECUTOR_FLAGS.get(identity.executor, {}).get("requires_review_diff")
            and not options.diff_range and not options.attachments):
        usage_error(f"{identity.executor} review requires --diff-range or --attach; "
                    "the runner puts the exact material in the prompt")
    method = review_method(identity.family, role, options.review_method)
    card_content, input_sizes, input_failure = compose_prompt(
        options.card, options.attachments, DiffInput(options.diff_range, options.diff_exclude), cwd,
        before_diff=REVIEW_METHODS[identity.family][method] if method else "")
    if role == "review" and not options.diff_range and "{{DIFF_RANGE}}" in Path(options.card).read_text(encoding="utf-8"):
        usage_error("review card contains {{DIFF_RANGE}} but no --diff-range was given; "
                    "pass --diff-range <base>...<head>")
    if role == "review":
        # The reviewer answers the rubric's questions; the runner computes the
        # severity. The checks section goes immediately before the rubric, in
        # every review prompt: a `run`, a `pipeline` review (first and
        # follow-up) and `review-pending` all compose their prompt here.
        card_content += "\n" + REVIEW_CHECKS + "\n" + read_severity_rubric()
        input_sizes["prompt_bytes"] = len(card_content.encode("utf-8"))
    top = git(cwd, "rev-parse", "--show-toplevel") or cwd
    project = options.project or Path(top).name
    resumed_from = None
    attempt = options.attempt
    if options.resume:
        previous, problem = find_resume(task_id, project)
        if problem:
            usage_error(problem)
        card_content += RESUME_SECTION + fenced(previous["text"])
        input_sizes["prompt_bytes"] = len(card_content.encode("utf-8"))
        input_sizes["resume_note"] = previous["path"]
        resumed_from = previous["completed"]
        attempt = max(attempt, previous["attempt"] + 1)
    size_failure = "review_input_too_large" if role == "review" else "input_too_large"
    too_large = None
    if input_sizes["prompt_bytes"] > MAX_REVIEW_INPUT_BYTES:
        input_failure, too_large = size_failure, f"the {MAX_REVIEW_INPUT_BYTES} bytes a review input may have"
    elif identity.executor in ARGV_PROMPT_EXECUTORS and input_sizes["prompt_bytes"] >= MAX_ARG_BYTES:
        # OpenCode takes the prompt as one argv element and would fail with
        # E2BIG at or above the kernel limit; it has no stdin prompt.
        input_failure, too_large = size_failure, f"the {MAX_ARG_BYTES} bytes OpenCode takes"
    elif (not input_failure and role == "review" and identity.executor == "agy"
          and str(identity.model).startswith("claude-opus")
          and input_sizes["prompt_bytes"] > AGY_OPUS_MAX_INPUT_BYTES):
        input_failure = OVER_MODEL_CAP
    return PromptSetup(task_id, cwd, project, card_content, input_sizes, input_failure,
                       too_large, resumed_from, attempt)


def _dispatch_remote(task, role, setup):
    """Hand a prepared run to the remote path."""
    options = setup.options
    identity = setup.identity
    return execute_remote_run(RemoteRunRequest(
        setup.task_id, task, role, identity.executor, identity.model, identity.family,
        identity.profile, setup.cwd, setup.project, setup.out_path, setup.card_content,
        setup.input_sizes, setup.pending, options.timeout, options.idle_timeout,
        options.wait_s, setup.attempt,
        options.confirmed, options.allow_peak, options.diff_range, options.attachments,
        options.access_mode, options.host, setup.prompt, setup.stdout, setup.stderr,
        setup.last_msg, options.pipeline_step, options.review_method))

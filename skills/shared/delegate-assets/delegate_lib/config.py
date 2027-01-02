import os, re
from pathlib import Path



HOME = Path(os.environ.get("ATOMIC_SKILLS_HOME", Path.home() / ".atomic-skills"))
LOG = HOME / "delegate" / "runs.jsonl"
RUNNING = HOME / "delegate" / "running"
# One file per active --host run, for `status` and the progress panel. These are
# not slots: nothing here counts against a local limit or is ever signalled.
RUNNING_REMOTE = HOME / "delegate" / "running-remote"
# An active file that names no runner identity and no limit of its own ends
# this long after it was written.
REMOTE_ACTIVE_FALLBACK_S = 24 * 3600
PAUSED = HOME / "delegate" / "PAUSED"
# One file per pipeline whose review could not run yet: <project>/<id>.json.
PENDING = HOME / "delegate" / "pending"
REMOTE_MIN_FREE_GB_DEFAULT = 20
REMOTE_GC_INTERVAL_DEFAULT = 24 * 3600
REMOTE_GC_AUTO_CAP_S = 20 * 60
REMOTE_GC_DEFAULT_AGE_S = 7 * 24 * 3600
REMOTE_GC_STAMPS = HOME / "delegate" / "remote-gc"
# A review attempt that ended this way says nothing about the work: the reviewer
# never read it. A route that ends only in these is pending, not failed.
NO_CAPACITY = ("provider_limit", "slot_timeout")

# DeepSeek's published peak windows in UTC, Monday-Friday only, end minute
# excluded; OpenCode Go follows them. Base price is the low one and peak costs
# double. DeepSeek also bills Chinese public holidays as off-peak; the runner
# does not know them and treats such a day as a normal weekday.
DEFAULT_PEAK_WINDOWS = "01:00-04:00,06:00-10:00"
CODEX_MODEL = os.environ.get("DELEGATE_CODEX_MODEL") or "gpt-6.1-sol"
# OpenCode runs four models: Hy4 flash, the default executor for every role; Flash,
# its reviewer and the second executor; SubQ Savant 1.4 Free, the automatic reserve
# as executor and reviewer (see SAVANT_WARNING); and Muse Spark, which no route
# names and which runs only when the operator asked for it by name (--allow-muse;
# see MUSE_WARNING). The variable can only pin Flash to its own value; with any
# other value check_model_allowed refuses the Flash profiles before anything is
# launched. Nothing overrides the Hy4 flash, Savant or Muse models.
HY4_FLASH_MODEL = "opencode-go/hy4-flash"
FLASH_MODEL = "opencode-go/deepseek-v4.1-flash"
SAVANT_MODEL = "opencode-go/subq-savant-1.4-free"
MUSE_MODEL = "opencode-go/muse-spark-1.3-contributor"
OPENCODE_MODELS = (FLASH_MODEL, HY4_FLASH_MODEL, SAVANT_MODEL, MUSE_MODEL)
# The family of an OpenCode model, whatever profile or override named it.
OPENCODE_FAMILIES = {FLASH_MODEL: "deepseek", HY4_FLASH_MODEL: "tencent",
                     SAVANT_MODEL: "subquadratic", MUSE_MODEL: "meta"}
# Models whose provider trains on request data, and who: Muse answers only
# while the OpenCode console allows paid endpoints that train on it.
TRAINS_ON_REQUESTS = {MUSE_MODEL: "Meta"}
# Printed on stderr before every Muse run, and the refusal of a Muse run the
# operator did not ask for. Measured on 2026-12-11 (runs.jsonl): as a reviewer
# Muse reported a major or medium finding in 12% of its reviews against 55% for
# Codex, and on 12 of the 32 diffs it passed clean another reviewer found a
# major; as an executor its gate failed in 25% of 59 pipelines (Flash 11%) and
# its first review had a major in 78% (Flash 38%).
MUSE_WARNING = ("Muse Spark (muse, muse-review) is never used by default: its measured quality is "
                "low (as a reviewer it passed clean 32 of 39 diffs, and on 12 of those another "
                "reviewer found a major; as an executor its gate failed in 25% of pipelines, Flash "
                "11%), and Meta trains on the prompts and answers sent to it")
# Printed on stderr before every Savant run. Savant is never refused: it is the
# automatic reserve in the default routes, on both sides.
SAVANT_WARNING = ("SubQ Savant 1.4 Free is not zero-data-retention: OpenCode keeps its requests and "
                  "may review them for misuse (it states they are not used to train models); it is "
                  "free for a limited time, with a daily request limit OpenCode does not publish")
OPENCODE_MODEL = os.environ.get("DELEGATE_OPENCODE_MODEL") or FLASH_MODEL
# Muse never runs below `high`: the operator fixed the level on 2026-11-29. A
# review runs at `xhigh`, every other role at `high`. OpenCode takes the level
# as a model variant (`-m <provider/model>#<variant>`); no environment variable
# and no option changes it.
MUSE_REASONING = {"review": "xhigh", "*": "high"}


def model_variant(model, role):
    """The reasoning level of this run, or None when its model has none."""
    if model != MUSE_MODEL:
        return None
    return MUSE_REASONING.get(role, MUSE_REASONING["*"])


def model_with_variant(model, role):
    """The value OpenCode receives after -m: a Muse model carries its level."""
    variant = model_variant(model, role)
    return f"{model}#{variant}" if variant else model


LIMIT_RE = re.compile(r"usage limit|rate limit|quota|too many requests|\b429\b", re.IGNORECASE)
# The provider took the model off for now: like a limit, trying again at once
# fails the same way. Anchored to the CLI's own error line, past its colours.
MODEL_UNAVAILABLE_RE = re.compile(
    r"^(?:\x1b\[[0-9;]*m|\s)*Error:(?:\x1b\[[0-9;]*m|\s)*Model unavailable:", re.MULTILINE)
# Antigravity's stderr line when print mode denied a tool it could not ask about.
AGY_DENIED_RE = re.compile(r"required the \W*([\w-]+)\W* permission that headless mode cannot prompt for"
                           r".{0,40}?auto-denied")

# The cheap reviewers: the reserve when every default reviewer is out of quota.
# They run only when the operator said yes to them (--allow-claude-review, or a
# grant from `cheap-review allow`), never for work written by a Claude model,
# and one at a time: a review route names at most one of them.
CLAUDE_MODEL = os.environ.get("DELEGATE_CLAUDE_MODEL") or "claude-sonnet-5-5"
CLAUDE_HAIKU_MODEL = os.environ.get("DELEGATE_CLAUDE_HAIKU_MODEL") or "claude-haiku-5-5"
CLAUDE_REVIEW = "claude-review"
CLAUDE_HAIKU_REVIEW = "claude-haiku-review"
CLAUDE_REVIEWS = (CLAUDE_REVIEW, CLAUDE_HAIKU_REVIEW)
# The cheap reviewer by the family of the orchestrator and the risk of the card:
# a lighter model of the orchestrator's own family, through its local CLI. A
# `high` card (open design, concurrency, security, a migration, data, or a diff
# above CHEAP_REVIEW_LARGE_DIFF_LINES) gets the stronger one, every other card
# the lighter one. A family with no entry has no cheap reviewer: its review
# waits as `review_pending` until a default reviewer has quota again.
CHEAP_REVIEWERS = {"anthropic": {"high": CLAUDE_REVIEW, "normal": CLAUDE_HAIKU_REVIEW}}
CHEAP_REVIEW_LARGE_DIFF_LINES = 300
RISKS = ("normal", "high")
# What kind of review a card needs. A fidelity review screens work against an
# approved design (a screen against a design, a document against its source), so
# the reviewer must run the checks: only a profile whose policy gives it a shell
# can take it. Codex reviews with a shell, and so does a Claude Code reviewer
# since its sandboxed shell (A2.1); an Antigravity reviewer may run only
# read-only git commands, so it cannot run a test. A fidelity card is high risk,
# so of the two Claude reviewers only the stronger one (`claude-review`) takes
# it, still only with the operator's yes. `logic` is today's behaviour,
# `mechanical` a logic review whose route puts the cheap reviewer first.
REVIEW_CLASSES = ("fidelity", "logic", "mechanical")
FIDELITY_REVIEWERS = ("codex-review", CLAUDE_REVIEW)
# A grant from `cheap-review allow` lasts this long unless --hours says less.
CHEAP_REVIEW_GRANTS = HOME / "delegate" / "cheap-review"
CHEAP_REVIEW_GRANT_DEFAULT_H = 12
CHEAP_REVIEW_GRANT_MAX_H = 24
# Claude Code prints its session limit on stdout and exits 0:
#   "You've hit your session limit · resets 5:10pm (America/Sao_Paulo)"
CLAUDE_LIMIT_RE = re.compile(
    r"hit\s+your\s+(?:session|usage|weekly)\s+limit|session\s+limit\s*\S?\s*resets"
    r"|insufficient\s+balance|credit\s+balance\s+is\s+too\s+low", re.IGNORECASE)
RESET_ZONE_RE = re.compile(r"resets(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(([\w/+-]+)\)", re.IGNORECASE)

MODELS = {
    "flash": ("opencode", OPENCODE_MODEL, "deepseek"),
    "flash-review": ("opencode", OPENCODE_MODEL, "deepseek"),
    "hy4-flash": ("opencode", HY4_FLASH_MODEL, "tencent"),
    "hy4-flash-review": ("opencode", HY4_FLASH_MODEL, "tencent"),
    "savant": ("opencode", SAVANT_MODEL, "subquadratic"),
    "savant-review": ("opencode", SAVANT_MODEL, "subquadratic"),
    "muse": ("opencode", MUSE_MODEL, "meta"),
    "muse-review": ("opencode", MUSE_MODEL, "meta"),
    "codex": ("codex", CODEX_MODEL, "openai"),
    "codex-review": ("codex", CODEX_MODEL, "openai"),
    "agy": ("agy", "gemini-4-hydrogen-high", "gemini"),
    "agy-review": ("agy", "gemini-4-hydrogen-xhigh", "gemini"),
    # Antigravity's two other quota groups. Claude models there only review: the
    # orchestrator is usually Claude and never hands implementation to its family.
    "agy-argon": ("agy", "gemini-4-argon-high", "gemini"),
    "agy-argon-review": ("agy", "gemini-4-argon-high", "gemini"),
    "agy-sonnet-review": ("agy", "claude-sonnet-5-5-medium", "anthropic"),
    "agy-opus-review": ("agy", "claude-opus-5-5-medium", "anthropic"),
    CLAUDE_REVIEW: ("claude", CLAUDE_MODEL, "anthropic"),
    CLAUDE_HAIKU_REVIEW: ("claude", CLAUDE_HAIKU_MODEL, "anthropic"),
}
MUSE_PROFILES = ("muse", "muse-review")
# The executor of a card the session's own model writes. Not a row of MODELS:
# there is nothing to launch, and its family comes from `orchestrator_family`.
ORCHESTRATOR = "orchestrator"
SAVANT_PROFILES = ("savant", "savant-review")
# What `agy models` offers decides the id of each Antigravity profile: `*` is the
# version, compared as a tuple of integers (5-5 > 4-6, 5 > 4), and the id in
# MODELS is the fallback while the catalogue is unknown.
AGY_MODEL_PATTERNS = {
    "agy": "gemini-*-hydrogen-high",
    "agy-review": "gemini-*-hydrogen-xhigh",
    "agy-argon": "gemini-*-argon-high",
    "agy-argon-review": "gemini-*-argon-high",
    "agy-sonnet-review": "claude-sonnet-*-medium",
    "agy-opus-review": "claude-opus-*-medium",
}
# The family of an Antigravity model, read from its id like the patterns above:
# the catalogue may resolve an id no table names, and the review rule still has
# to know whose family it is. An id matching none of them has no known family.
AGY_MODEL_FAMILIES = (
    ("gemini-*", "gemini"),
    ("claude-*", "anthropic"),
    ("gpt-oss-*", "openai"),
)
# The catalogue is an `agy models` listing, not a model call. A missing CLI,
# a failure or unreadable output means unknown, never "nothing offered".
AGY_MODELS_TIMEOUT_S = 15
AGY_MODELS_TTL_S = 6 * 3600
# Antigravity's independent quota groups, by model family. Models of a group
# share its limits; a model outside these families keeps a limit of its own.
AGY_POOLS = ("gemini", "claude-gpt", "argon")
AGY_POOL_PATTERNS = (
    ("gemini-*-argon-*", "argon"),
    ("claude-*", "claude-gpt"),
    ("gpt-oss-*", "claude-gpt"),
    ("gemini-*", "gemini"),
)
# Bucket ids in the same output; the Argon prefix has to be tried before Gemini's.
AGY_BUCKET_POOLS = (("gemini-argon-", "argon"), ("3p-", "claude-gpt"), ("gemini-", "gemini"))
AGY_QUOTA_TIMEOUT_S = 15
# Opus is for validating small items: above this prompt size it is not launched.
AGY_OPUS_MAX_INPUT_BYTES = 40 * 1024
OVER_MODEL_CAP = "review_over_model_cap"
# Executor capabilities shared by every profile using that CLI.
EXECUTOR_FLAGS = {
    "opencode": {"requires_review_diff": False},
    "codex": {"requires_review_diff": False},
    "agy": {"requires_review_diff": True},
    # No shell and no git: the diff has to arrive in the prompt.
    "claude": {"requires_review_diff": True},
}
MAX_REVIEW_INPUT_BYTES = 600 * 1024
# Remote runs use the separate `remote-runner` CLI (PATH or DELEGATE_REMOTE_RUNNER).
# The per-task checkout lives under the remote user's home by default. Policy paths
# are placeholders the shipped wrapper expands; the root is never opened directly.
REMOTE_BASE_DEFAULT = "~/.atomic-skills/delegate/remote"
REMOTE_POLICY_ROOT = "/__DELEGATE_REMOTE_BASE__"
REMOTE_BASE_PLACEHOLDER = "__DELEGATE_REMOTE_BASE__"
REMOTE_RESULT_PREFIX = ".delegate-remote-"
# Linux rejects any single argv element above MAX_ARG_STRLEN (131072 bytes).
# OpenCode takes the prompt as an argv element (`opencode run --help`:
# "[<message...>]") up to this measured limit. A longer prompt goes as a file:
# "--file File to attach to the message", with PROMPT_FILE_MESSAGE as the
# message; the CLI puts the file's whole text in the message. Codex (`codex exec --help`: PROMPT "read from
# stdin" when absent or "-") and Antigravity (print mode reads the prompt from
# stdin when `-p` has no prompt argument) receive it on stdin instead.
MAX_ARG_BYTES = 131072
ARGV_PROMPT_EXECUTORS = {"opencode"}
PROMPT_FILE_MESSAGE = ("The attached file is your whole task: the instructions, the material and the "
                       "answer format. Read all of it and do what it says.")
# Approval/sandbox bypass flags. The runner never places one in an argv, in any
# mode; guard_argv enforces that invariant before a child is launched.
FORBIDDEN_ARGV_FLAGS = (
    "--auto",
    "--dangerously-skip-permissions",
    "--danger-full-access",
    "--dangerously-bypass-approvals-and-sandbox",
    "--yolo",
    "--allow-dangerously-skip-permissions",
)
# TERM grace before an orphaned executor group is killed.
ORPHAN_GRACE_S = 2.0
# Poll intervals for the executor's descendant tree: fast while a child is
# likely to detach, then a slow watch for the rest of a long run.
ORPHAN_POLL_S = 0.5
ORPHAN_POLL_WINDOW_S = 10.0
ORPHAN_POLL_SLOW_S = 3.0
# A `ps` call must never hold up the timeout or a signal handler.
ORPHAN_PS_TIMEOUT_S = 3.0
# Linux prctl(2) name for the child-subreaper bit.
PR_SET_CHILD_SUBREAPER = 36
PR_GET_CHILD_SUBREAPER = 37
# Commands kept in the `orphans.sample` of a run record.
ORPHAN_SAMPLE = 5
ORPHAN_SAMPLE_CHARS = 80
# Defaults for the two limits of a run, in seconds: the cap on the whole run and
# the longest stretch without any sign of progress.
DEFAULT_TIMEOUT_S = 240 * 60
DEFAULT_IDLE_TIMEOUT_S = 20 * 60
# The host gate's own cap, apart from --timeout: a gate blocked on a child (a
# `psql DROP DATABASE` waiting on a stuck checkpointer, on 2026-12-11) shows no
# progress the idle limit could see, and waited out the 240-minute cap.
DEFAULT_GATE_TIMEOUT_S = 90 * 60
MIN_TIMEOUT_S = 60
# How often the runner looks for progress (output size, HEAD, working tree).
try:
    PROGRESS_POLL_S = min(10.0, max(0.05, float(os.environ.get("DELEGATE_PROGRESS_POLL_S") or 10.0)))
except ValueError:
    PROGRESS_POLL_S = 10.0
RESUME_TAIL_LINES = 60
CHECKPOINT_SUFFIX = "work in progress (checkpoint by the delegate runner)"
STOP_REASONS = {
    "stalled": "no progress for {idle} s (the idle limit, --idle-timeout)",
    "timeout": "the run reached its time cap of {cap} s (--timeout)",
    "interrupted": "the runner received a stop signal",
    "orphaned": "the process that started the runner went away",
}
# Output names that belong to one run round; a repeated id or a later attempt
# must never overwrite them.
RUN_OUTPUT_SUFFIXES = (".out.md", ".err", ".last.md", ".prompt.md")
ALIASES = {
    "deepseek-light": "flash",
}
# A reviewer route that names `flash` means `flash-review`, `hy4-flash` means
# `hy4-flash-review`, `savant` means `savant-review` and `muse` means
# `muse-review`: the only rule for a reviewer is that it is not of the family
# that wrote the code.
REVIEW_PROFILES = {"flash": "flash-review", "hy4-flash": "hy4-flash-review",
                   "savant": "savant-review", "muse": "muse-review"}
FLASH_PROFILES = ("flash", "flash-review")
FAMILIES = ["deepseek", "tencent", "subquadratic", "meta", "openai", "gemini", "anthropic"]
FAMILIES_TEXT = ", ".join(FAMILIES[:-1]) + " or " + FAMILIES[-1]
# Removed on 2026-11-18, when OpenCode ran a single model (Flash). Old log lines may
# still name these profiles, their models and their families; readers must keep
# showing them, but no new run may be launched with one.
REMOVED_PROFILES = ("hy4-review", "glm-flash", "kimi")
REMOVED_PROFILE_MESSAGE = ("delegate: profile {name} was removed; valid profiles: "
                           "flash, flash-review, hy4-flash, hy4-flash-review, savant, savant-review, "
                           "codex, codex-review, agy, agy-review, agy-argon, "
                           "agy-argon-review, agy-sonnet-review, agy-opus-review, claude-review, "
                           "claude-haiku-review, muse, muse-review")
# Fixed routes, the same as the skill's "Routing by role" table. `route` and
# `pipeline` only reorder them by availability; they never add a profile.
# Hy4 flash implements every card, at any hour (the operator's rule of
# 2026-12-12); Flash is its reviewer and the second executor, and SubQ Savant
# 1.4 Free the automatic reserve. No route names Muse, and DeepSeek peak hours
# change no route.
EXECUTOR_ROUTES = {
    "mechanical": ["hy4-flash", "flash", "savant", "codex", "agy"],
    "test": ["hy4-flash", "flash", "savant", "codex", "agy"],
    "implement": ["hy4-flash", "flash", "savant", "codex", "agy"],
    "fix": ["hy4-flash", "flash", "savant", "codex", "agy"],
}
# Implement or fix with open design decisions, concurrency, security or
# migrations: the same executors; the risk only picks the stronger cheap reviewer.
OPEN_DESIGN_ROUTE = ["hy4-flash", "flash", "savant", "codex", "agy"]
# The default reviewers by the family that wrote the code: first the reviewer
# that pairs with the author (Flash reviews Hy4 flash work, Hy4 flash reviews
# Flash work), then the automatic reserve SubQ Savant 1.4 Free, then Codex and
# Antigravity (Gemini, then Claude Sonnet), never the author's family. Opus is
# in no fixed route: it is named for a small item, with the operator's yes.
# Argon is in none either: Antigravity no longer serves gemini-4-argon-high. No
# route names Muse. When every reviewer here is out of quota the cheap reviewer
# (CHEAP_REVIEWERS) is the reserve.
REVIEW_ROUTES = {
    "tencent": ["flash-review", "savant-review", "codex-review", "agy-review", "agy-sonnet-review"],
    "deepseek": ["hy4-flash-review", "savant-review", "codex-review", "agy-review", "agy-sonnet-review"],
    "subquadratic": ["hy4-flash-review", "flash-review", "codex-review", "agy-review",
                     "agy-sonnet-review"],
    # Muse writes code only when the operator asked for it by name.
    "meta": ["codex-review", "agy-review", "agy-sonnet-review"],
    "openai": ["agy-review", "agy-sonnet-review"],
    "gemini": ["codex-review", "agy-sonnet-review"],
}
# Provider limit messages, as printed by the CLIs (read from real run outputs):
#   Codex:       "... or try again at 12:28 PM."   (wall-clock time, machine time zone)
#   Codex:       "... or try again at Nov 25th, 2026 7:44 AM."   (same, with a date)
#   Antigravity: "... Resets in 107h24m20s."
RESET_AT_RE = re.compile(r"try again at (\d{1,2}):(\d{2})\s*([AP]M)", re.IGNORECASE)
RESET_AT_DATE_RE = re.compile(
    r"try again at ([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(\d{1,2}):(\d{2})\s*([AP]M)",
    re.IGNORECASE)
MONTHS = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")
RESET_IN_RE = re.compile(r"Resets in ((?:\d+[hms])+)", re.IGNORECASE)
# Used when a limit message carries no reset time; DELEGATE_COOLDOWN_<EXECUTOR> changes it.
DEFAULT_COOLDOWN_S = 60 * 60
# A later run with one of these results reached the provider, so the limit is over.
LIMIT_CLEARED_BY = ("none", "review_wrote", "incomplete_review", "timeout", "stalled")
ROLES = ["implement", "fix", "review", "mechanical", "test"]
GATE = ["pass", "fail", "not_run"]
DELIVERED = ["yes", "partial", "no"]

DEFAULT_MAX_SLOTS = {
    "opencode": 10,
    "codex": 1,
    "agy": 2,
    "claude": 1,
}


# What the command in this process works for: the repository of its --cwd and
# the --milestone it was given. Set once by `run`, `pipeline` and
# `review-pending`, before anything is launched or logged.
ATTRIBUTION = {"repo": None, "milestone": None}

MILESTONE_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")
REPO_PART_RE = re.compile(r"[A-Za-z0-9._-]+")


AGY_GIT_GLOBAL_LIMIT = ("agy: git reads a runner-made copy of the global git config "
                        "(GIT_CONFIG_GLOBAL) because the terminal sandbox cannot read "
                        "the files that config includes")


CLAUDE_LOGIN_RE = re.compile(
    r"failed\s+to\s+authenticate|oauth\s+session\s+expired|not\s+logged\s+in|invalid\s+api\s+key|/login",
    re.IGNORECASE)


# remote-runner's catalogue ids are not the executor binary names: Antigravity
# is installed as `agy` but its integration id (and every check id) is
# `antigravity`.
REMOTE_INTEGRATION_IDS = {
    "opencode": "opencode",
    "codex": "codex",
    "agy": "antigravity",
}


REMOTE_RUN_MARKER = "__DELEGATE_REMOTE_RUN__"


REMOTE_WORK_MARKER = "__DELEGATE_REMOTE_WORK__"


RESUME_SECTION = """
## You are resuming an interrupted run

An earlier run of this same task was stopped before it finished. Its commits are
on this branch, and anything it had not committed is in the checkpoint commit
named below. Read those commits first (`git log`, `git show`), then continue from
where it stopped. Do not redo work that is already committed, and do not revert
the checkpoint commit: build on it. The note the runner wrote when it stopped:

"""


# What every review prompt asks the reviewer to run, immediately before the
# severity rubric: the tests the author's card names, and one `RAN` line per
# command, so a clean review that ran nothing is visible in the record and the
# summary. The text is fixed; review-card-template.md and the rule's text must
# not drift apart by rewording.
REVIEW_CHECKS = """## Checks you run

Before you answer, run the tests the author's card names (its "How to check" lines, or the test command of the area it touches) and any command that proves or disproves a finding. Before the `FINDINGS` line write one line for each command you ran, in this format: `RAN | <command> | <exit code and the line that shows the result>`. If your sandbox cannot run commands, or the card names no test, write one line `RAN none | <why>` instead. When the environment variable `DELEGATE_SCRATCH` is set, it is the only directory your sandbox can write: run each command that needs a temporary directory as `TMPDIR="$DELEGATE_SCRATCH" <command>`, because a shell startup file may set TMPDIR to a directory you cannot write. Never state that a test, a function or a file did not change without finding it in the file at HEAD by its line number.
"""
# A command from a `RAN` line is kept up to this many characters.
RAN_COMMAND_CHARS = 200


# A review method, by the family of the reviewer. Measured on 2026-11-29 over 9
# diffs with 27 defects another reviewer had found: Muse Spark (family `meta`)
# found 2 with the plain review card and 7 when the prompt imposed a method,
# with no false finding on two clean diffs. The text is the measured wording;
# do not reword it. No other family gets it.
REVIEW_METHODS = {"meta": {
    "first": """## Method — follow it in this order and write each step in the report

1. INVENTORY: every function, handler, command or script block the diff adds or changes, one per line with `file:line`, and its callers (open the files; do not rely on the diff alone).
2. CONTRACT: for each item, the sentence of the card it implements, quoted.
3. HOSTILE CASES: for each item, at least three concrete cases taken from: a dependency fails or returns its unusual value; two calls interleave or an event arrives late; another path changed the state between the read and the write; input at the boundary (empty, missing, other type, stale version); the resource is unavailable; two paths reach the same effect and only one enforces the rule.
4. TRACE: walk each case through the code line by line, quoting `file:line`, and mark it `BREAKS` or `HOLDS`.
5. TESTS: for each test the diff adds, name the wrong implementation that would still pass it, or write `none`.
6. Only then the findings: one per case marked `BREAKS` and one per test of step 5 that proves nothing.
""",
    # Stored now for the next card; no run uses it yet.
    "second": """## Two passes — write both in the report

Pass 1, without judging yet: at least 10 numbered hypotheses, `H<n> | <file>:<line> | <what could be wrong here>`, spread over different places of the diff: a wrong result in a path the tests skip; state left inconsistent; a rule of the card not enforced on one of the paths that reach the same effect; a late or reordered event; an error swallowed; a test that proves nothing; a text that says what the code does not do.

Pass 2: for each hypothesis open the code, follow it, and write `H<n> CONFIRMED | <evidence with file:line>` or `H<n> REFUTED | <the line that prevents it>`. Every confirmed hypothesis becomes a finding. A hypothesis is refuted only by a line of code, never by the author's intent.
""",
}}


def review_method(family, role, method="first"):
    """The method a review by this family uses, or None when it has none. A
    pipeline's second pass asks for `second`; every other review runs `first`."""
    if role != "review" or family not in REVIEW_METHODS:
        return None
    return method


# The first sentence of every card (card-template.md, review-card-template.md),
# and of the cards the runner writes itself for the fix round.
EXECUTOR_SENTENCE = ("You are the executor of this card: do the work yourself, do not open the "
                     "`delegate` skill, do not delegate, and do not ask for confirmation.")


REVIEWER_SENTENCE = ("You are the reviewer of this card: do the review yourself, do not open the "
                     "`delegate` skill, do not delegate, and do not ask for confirmation.")


# A review attempt that ended this way never gave a usable answer: the next
# reviewer of the route takes the review. `error` is here too: a reviewer whose
# CLI exited non-zero (a model the provider removed, a crash) says nothing about
# the work, and stopping the route there cost a 49-minute gate on 2026-12-12.
# `sandbox_unavailable`: Claude Code refused to start because its sandbox's
# programs are missing (claude_sandbox.py); the reviewer read nothing.
REVIEW_RETRY = ("provider_limit", "slot_timeout", "empty_output", "permission_denied",
                "incomplete_review", "cli_incompatible", "sandbox_unavailable", "error",
                OVER_MODEL_CAP)


# A follow-up review answers each major of the first review on one line:
# `MAJOR F01 fixed | what shows it` or `MAJOR F01 open | what is still wrong`.
MAJOR_VERDICT_RE = re.compile(
    r"^[\s`*_>-]*MAJOR[\s`*_]+([FR]\d+)[\s`*_]*[|:=]?[\s`*_]*(fixed|open)\b[\s`*_]*\|?\s*(.*)$")


# Why a major of the first review is still open when the follow-up review gave
# no answer for it, by how the fix round ended.
NOT_CLOSED = {
    "no_fixer": ("not fixed", "no executor of the route could take the fix"),
    "no_changes": ("not fixed", "the fix run changed nothing"),
    "fix_failed": ("not fixed", "the fix run failed"),
    "gate_failed": ("not fixed", "the gate failed after the fix"),
    "not_reviewed": ("not verified", "no follow-up review read the fix"),
    "reviewed": ("not answered", "the follow-up review did not answer it"),
    "scope_violation": ("not verified", "the fix round changed a file outside the card"),
}

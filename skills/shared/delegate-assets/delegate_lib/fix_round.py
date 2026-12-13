from contextlib import nullcontext
from pathlib import Path
import dataclasses
import subprocess
import time

from delegate_lib.availability import (
    availability, no_reviewer_reason, offered,
)
from delegate_lib.config import (
    EXECUTOR_SENTENCE, MAJOR_VERDICT_RE, MODELS, REVIEWER_SENTENCE, REVIEW_RETRY,
)
from delegate_lib.core import (
    git, tree_snapshot,
)
from delegate_lib.failures import (
    attempt_failure,
)
from delegate_lib.findings import (
    parse_review,
)
from delegate_lib.markers import (
    GATES, tracked,
)
from delegate_lib.model_policy import (
    claude_last,
)
from delegate_lib.process import (
    stop_process, wait_for_exit,
)
from delegate_lib.scope import (
    scope_violations,
)
from delegate_lib.slots import (
    check_paused,
)


@dataclasses.dataclass
class GateSpec:
    """One host gate: the command, where it runs, its cap and its log; with
    `marker` (project, id) the gate shows in `status` and `watch` while it runs."""
    command: str
    cwd: str
    timeout: float
    log: object
    marker: object = None


def run_gate(spec, result):
    """Run the host gate in cwd with bash and no startup files, its output in
    `log`. `result` (ran, exit, timed_out, duration_s, log) is filled in as it
    goes, so a stop signal still leaves what happened. With `marker` (project,
    id) the gate is visible to `status` and `watch` while it runs. On timeout the
    gate's whole process group is killed, the children it started included."""
    command, cwd, timeout, log, marker = spec.command, spec.cwd, spec.timeout, spec.log, spec.marker
    t0 = time.monotonic()
    result.update(ran=False, exit=None, timed_out=False, duration_s=0, log=str(log))
    with open(log, "w") as gf:
        result["ran"] = True
        process = subprocess.Popen(["bash", "--noprofile", "--norc", "-p", "-c", command], cwd=cwd,
                                   stdout=gf, stderr=subprocess.STDOUT, start_new_session=True)
        project, task_id = marker or (None, None)
        try:
            with (tracked(GATES, project, task_id, gate_pid=process.pid, log=str(log), timeout_s=timeout)
                  if marker else nullcontext()):
                wait_for_exit(process, timeout)
        except subprocess.TimeoutExpired:
            result["timed_out"] = True
        finally:
            try:
                stop_process(process)
                result["exit"] = process.returncode
            finally:
                result["duration_s"] = round(time.monotonic() - t0)
    return result


def scope_error(result):
    """The one-line reason a scope check ends a pipeline or a fix round."""
    parts = []
    for key, label in (("outside", "files outside the card"),
                       ("forbidden", "forbidden files changed")):
        names = result.get(key) or []
        if names:
            parts.append(f"{label}: " + ", ".join(names[:10]) + (", …" if len(names) > 10 else ""))
    return "; ".join(parts)


def observed_gate(gate):
    """The gate result the runner saw: pass, fail or not_run."""
    if not gate or not gate.get("ran"):
        return "not_run"
    return "pass" if gate.get("exit") == 0 and not gate.get("timed_out") else "fail"


def runner_commit(cwd, message, log):
    """Commit everything an executor left uncommitted; raise unless the result
    is a new commit and a clean tree."""
    before = git(cwd, "rev-parse", "HEAD")
    with open(log, "w") as cf:
        for args in (("add", "-A"), ("commit", "-m", message)):
            result = subprocess.run(["git", "-C", cwd, *args], stdout=cf, stderr=subprocess.STDOUT)
            if result.returncode != 0:
                raise RuntimeError(f"commit {args[0]} failed (exit {result.returncode})")
    if git(cwd, "rev-parse", "HEAD") == before or tree_snapshot(cwd)[1]:
        raise RuntimeError("commit failed to produce a clean committed tree")


def fix_card_text(task_id, task, majors):
    """The card of the one fix round: the majors of the review and nothing else."""
    lines = [EXECUTOR_SENTENCE, "", f"# Fix {task_id}: {task}", "",
             "The review of your work found the major findings below. Fix each of them and nothing else: "
             "the review's mediums and minors are recorded for later, not for this card. The task card is "
             "attached for context and its rules still hold: work only inside this worktree, commit as you "
             "go, never push, never change remotes, never touch another worktree, and do not run "
             "`git stash`, `reset --hard`, `checkout --` or `clean`.",
             "", "## Major findings", ""]
    lines += [f"- {line}" for line in majors]
    lines += ["", "## Reproduce first", "",
              "Before you change code for a finding, reproduce it: run the command its proof gives, or write "
              "the test that shows the defect, and see it fail. If a finding does not reproduce, do not change "
              "code for it, and write in your report one line `NOT REPRODUCED <id> | <the command you ran> | "
              "<its output>`. The follow-up review then sees that finding unaddressed and leaves it open for "
              "the operator.",
              "", "## How to work", "",
              "For a change of behaviour, write the failing test first, then the code. Run the tests of the "
              "area you touch while you work and the project's full suite once at the end.",
              "",
              "This is the only fix round. The runner runs the host gate again and one follow-up review of "
              "your fix commits; whatever is still open after that is recorded for the operator, and no "
              "other round follows.",
              "", "## Delivery", "",
              "Small commits in the repository's commit style, no co-author line. End with a report: commits "
              "(short hash and subject), what you checked and its output, and any finding you did not fix "
              "and why."]
    return "\n".join(lines) + "\n"


def followup_card_text(task_id, task, majors, next_id):
    """The card of the follow-up review: the majors of the first review, judged
    on the fix commits alone."""
    lines = [REVIEWER_SENTENCE, "", f"# Follow-up review {task_id}: {task}", "",
             "You are a reviewer in a clean context. **Do not change any file.** Stay inside the working "
             "directory you were given: do not list or read other worktrees or parent folders.",
             "",
             "The first review of this task found the major findings below. The author made one fix round, "
             "and the diff below holds only its commits. This is the last review of the task: no other fix "
             "round follows, so judge these findings and this diff only.",
             "", "## Major findings of the first review", ""]
    lines += [f"- {line}" for line in majors]
    lines += ["", "## Your answer", "",
              "1. For each finding above, one line: `MAJOR <id> fixed | <what shows it is fixed>` or "
              "`MAJOR <id> open | <what is still wrong>`. A finding the diff does not address is open.",
              f"2. Then each new problem that the fix diff itself introduces, answered with the severity "
              f"rubric at the end of this prompt and numbered from {next_id}, and the rubric's `FINDINGS <n>` "
              "line, which counts only these new findings (`FINDINGS 0` when the fix adds none). Do not "
              "repeat the findings above, and do not report what lies outside the fix diff.",
              "",
              "Prove what you can by running a command, and say which; for a change of behaviour, run the "
              "tests the fix touches before you answer."]
    return "\n".join(lines) + "\n"


def major_verdicts(text, ids):
    """Each first-review major the follow-up review answered: id -> (fixed or
    open, the reviewer's reason). An id answered both ways is open."""
    found: dict = {}
    for line in text.splitlines():
        match = MAJOR_VERDICT_RE.match(line)
        if match and match.group(1) in ids and found.get(match.group(1), ("fixed",))[0] == "fixed":
            found[match.group(1)] = (match.group(2), match.group(3).strip())
    return found


@dataclasses.dataclass
class StepRequest:
    """One run a pipeline step asks for: the arguments `run_step` receives."""
    profile: str
    role: str
    card: str
    diff_range: object = None
    attachments: object = None
    author_family: object = None
    # A pipeline's second review pass asks for the family's other method.
    review_method: str = "first"


@dataclasses.dataclass
class FixRoundRequest:
    """Everything the one fix round reads besides the run record and the launcher."""

    task_id: str
    task: str
    cwd: str
    out: object
    attempt_root: object
    card: object
    route: list
    executor_profile: str
    gate: str
    gate_timeout: object
    review_route: list
    first: dict
    first_reviewer: str
    project: object = None
    # The card's file rules and the task's base commit: None leaves the check off.
    base: object = None
    files: object = None
    forbidden_path: object = None


@dataclasses.dataclass
class FixReview:
    """The facts of the follow-up review: what it reads and who may run it."""

    gated: tuple
    card: object
    family: str
    reviewers: list


def fix_round(fix, run_step, request):
    """The one fix round of a pipeline, opened by a computed major and never
    repeated: the majors alone go to the executor that wrote the code (then the
    rest of the approved route, on a capacity failure only), the runner commits
    what it left, the host gate runs again, and one follow-up review reads only
    the fix commits. Nothing follows it, whatever that review says. `fix` is
    filled in as the round goes, so a stop signal still leaves what was done.
    `run_step(StepRequest(profile, role, card, diff_range, attachments, author_family,
    review_method))` launches one run of the pipeline."""
    fix_card = _fix_round_start(fix, request)
    rec = _fix_route(fix, request, run_step, fix_card)
    if rec is None:
        return fix
    if _fix_commit(fix, request, rec):
        return fix
    if _fix_scope(fix, request):
        return fix
    if _fix_gate(fix, request):
        return fix
    review = _fix_review_setup(fix, request)
    _run_fix_review(fix, request, run_step, review)
    return fix


def _fix_round_start(fix, request):
    """Write the fix card and open the round on the record."""
    majors = [{"id": f["id"], "location": f["location"], "line": line}
              for f, line in zip(request.first["findings"], request.first["summary_lines"])
              if f["severity"] == "major"]
    fix.update(state="started", stage="executor", majors=majors,
               base=git(request.cwd, "rev-parse", "HEAD"))
    fix_card = request.attempt_root / "fix-card.md"
    fix_card.write_text(fix_card_text(request.task_id, request.task,
                                      [m["line"] for m in majors]), encoding="utf-8")
    fix["card"] = str(fix_card)
    return fix_card


def _fix_route(fix, request, run_step, fix_card):
    """Run the fixer route; return the record that stopped the route, or None."""
    tried = []
    for profile in dict.fromkeys([request.executor_profile, *request.route]):
        check_paused()
        if offered(profile) is False:
            # The catalogue dropped this profile: it is named with its own
            # reason, and no executor is launched for it.
            tried.append({"profile": profile, "failure": "not offered"})
            continue
        rec = run_step(StepRequest(profile, "fix", str(fix_card),
                                   attachments=[request.card] if request.card else []))
        tried.append(rec)
        if rec["failure"] in ("provider_limit", "slot_timeout", "input_too_large",
                              "cli_incompatible"):
            continue
        fix.update(profile=profile, failure=rec["failure"])
        break
    else:
        fix.update(state="no_fixer", error="fix route exhausted: " + ", ".join(
            f"{r['profile']} ({attempt_failure(r)})" for r in tried))
        return None
    return rec


def _fix_commit(fix, request, rec):
    """Commit what the fix left; return True when the round stops here."""
    fix["stage"] = "commit"
    check_paused()
    snapshot = tree_snapshot(request.cwd)
    if snapshot[1] and rec["failure"] == "none":
        runner_commit(request.cwd,
                      f"{request.task_id}: fix the majors of the review "
                      "(committed by the delegate runner)",
                      request.attempt_root / "fix-commit.log")
        fix["auto_committed"] = True
        snapshot = tree_snapshot(request.cwd)
    if snapshot[1]:
        fix.update(state="fix_failed",
                   error=f"the fix run ended {rec['failure']} and left uncommitted changes")
        return True
    if snapshot[0] == fix["base"]:
        fix["state"] = "no_changes"
        if rec["failure"] != "none":
            fix["error"] = f"the fix run ended {rec['failure']}"
        return True
    fix["head"] = snapshot[0]
    if rec["failure"] != "none":
        fix["note"] = (f"the fix run ended {rec['failure']} after committing; "
                       "the gate and the follow-up review judge its commits")
    return False


def _fix_scope(fix, request):
    """End the round when the task's commits leave the card's files.

    The check reads the whole task (`<base commit>..HEAD`), not only the fix
    commits: a file the card may not touch is a violation wherever it changed.
    """
    fix["stage"] = "scope"
    if not (request.files or request.forbidden_path):
        return False
    if not request.base:
        return False
    result = scope_violations(request.cwd, request.base, request.files, request.forbidden_path)
    if not result["outside"] and not result["forbidden"]:
        return False
    fix.update(state="scope_violation", error=scope_error(result))
    return True


def _fix_gate(fix, request):
    """Run the host gate over the fix commits; return True when the round stops."""
    fix["stage"] = "gate"
    check_paused()
    fix["gate"] = {}
    run_gate(GateSpec(request.gate, request.cwd, request.gate_timeout,
                      request.out / f"{request.task_id}.fix-gate.log",
                      marker=(request.project, request.task_id)), fix["gate"])
    if fix["gate"]["exit"] != 0 or fix["gate"]["timed_out"]:
        fix.update(state="gate_failed",
                   error="gate timed out after the fix" if fix["gate"]["timed_out"]
                   else f"gate exit {fix['gate']['exit']} after the fix")
        return True
    return False


def _fix_review_setup(fix, request):
    """Write the follow-up card and choose the reviewers of the fix commits."""
    fix["stage"] = "review"
    check_paused()
    gated = tree_snapshot(request.cwd)
    numbers = [int(f["id"][1:]) for f in request.first["findings"]]
    followup = request.attempt_root / "follow-up-review-card.md"
    followup.write_text(followup_card_text(
        request.task_id, request.task, [m["line"] for m in fix["majors"]],
        f"F{max(numbers, default=0) + 1:02d}"), encoding="utf-8")
    fix["review_card"] = str(followup)
    fix_family = MODELS[fix["profile"]][2]
    # The reviewer is never of the family of either author.
    authors = {MODELS[request.executor_profile][2], fix_family}
    avail = availability()
    reviewers = [p for p in claude_last(list(dict.fromkeys(
        [request.first_reviewer, *request.review_route])))
        if MODELS[p][2] not in authors and avail[p].get("offered") is not False]
    return FixReview(gated, followup, fix_family, reviewers)


def _run_fix_review(fix, request, run_step, review):
    """Run the follow-up review route and fill the round's last state."""
    tried = []
    for profile in review.reviewers:
        check_paused()
        rec = run_step(StepRequest(
            profile, "review", str(review.card),
            diff_range=f"{fix['base']}...{review.gated[0]}",
            attachments=[], author_family=review.family))
        tried.append(rec)
        if tree_snapshot(request.cwd) != review.gated:
            fix.update(state="not_reviewed", error="review_wrote: tree changed after the fix gate")
            return
        if rec["failure"] in REVIEW_RETRY:
            continue
        if rec["failure"] == "none":
            review_file = rec.get("last_message") or rec["stdout"]
            text = Path(review_file).read_text(errors="replace")
            fix.update(state="reviewed", reviewer=profile, review_file=review_file,
                       review=parse_review(text),
                       verdicts=major_verdicts(text, [m["id"] for m in fix["majors"]]))
        else:
            fix.update(state="not_reviewed", error=rec["failure"])
        return
    route = list(dict.fromkeys([request.first_reviewer, *request.review_route]))
    if tried:
        error = "follow-up review route exhausted: " + ", ".join(
            f"{r['profile']} ({attempt_failure(r)})" for r in tried)
    else:
        authors = {MODELS[request.executor_profile][2], review.family}
        _, error = no_reviewer_reason(authors, route, availability())
    fix.update(state="not_reviewed", error=error)

"""`pipeline --fix-done`: the second and last leg of a card the orchestrator wrote.

The first leg ended `fix_needed` and left the reviewed commit, the majors and
the reviewer in one file (`fix_state.py`). This leg runs the scope check and
the gate over the fix commits and one follow-up review that reads only them.
"""
import sys
import tempfile
import time
from pathlib import Path

from delegate_lib.core import git, set_attribution, tree_snapshot, usage_error
from delegate_lib.fix_round import own_fix_round
from delegate_lib.fix_state import claimed_fix, close_fix, load_fix
from delegate_lib.pending_review import (
    PendingReview, finish_review, pending_fix_request, pending_review_folder, pending_run_step,
)
from delegate_lib.pipeline_review import (
    _end_run, _start_run, _write_outcome, cmd_pipeline, review_class_route,
)
from delegate_lib.prompts import read_severity_rubric
from delegate_lib.queues import pipeline_marker
from delegate_lib.review_summary import conclude
from delegate_lib.slots import PausedError, exception_reason
from delegate_lib.ws_cli import load_workstream
from delegate_lib.ws_items import flag_name
from delegate_lib.ws_pipeline import ITEM_OPTIONS

# The states of a card whose fix may still be reviewed.
FIXABLE = ("fix_needed", "interrupted")


def cmd_pipeline_entry(a):
    if a.fix_done:
        cmd_fix_done(a)
    else:
        cmd_pipeline(a)


def _check_options(a):
    if not a.id:
        usage_error("--fix-done needs --id")
    given = [flag_name(dest) for dest in (*ITEM_OPTIONS, "workstream", "item", "base")
             if dest != "id" and getattr(a, dest, None) not in (None, [])]
    if given:
        usage_error(f"{', '.join(given)} cannot be given with --fix-done; the open fix holds it")


def _check_item(ws):
    """A dropped or already integrated card has no fix to review."""
    if not ws:
        return
    states = load_workstream(ws["slug"], Path(ws["home"]), ws["ws_id"])[-1]
    state = (states.get(ws["item"]) or {}).get("state")
    if state not in FIXABLE:
        usage_error(f'card "{ws["item"]}" is {state}, not waiting for a fix')


def _fix_head(p):
    """The commit that ends the fix; refuse a fix that is not committed on the reviewed work."""
    head, dirty = tree_snapshot(p["cwd"])[:2]
    if dirty:
        usage_error(f"{p['cwd']} has uncommitted changes: commit the fix first")
    if head == p["head"]:
        usage_error(f"{p['cwd']} has no commit after the reviewed {p['head'][:10]}: commit the fix first")
    if git(p["cwd"], "merge-base", p["head"], head) != p["head"]:
        usage_error(f"the reviewed commit {p['head'][:10]} is not in the history of {p['cwd']} any more")
    return head


def _context(a, path, p, head):
    out = Path(p["out"])
    out.mkdir(parents=True, exist_ok=True)
    return PendingReview(
        a=a, pending_file=path, p=p, task_id=p["id"], task=p["task"], project=p["project"],
        cwd=p["cwd"], out=out, attempt_root=Path(tempfile.mkdtemp(prefix=f"{p['id']}-fix-", dir=out)),
        snapshot=None, base=p["base"], head=head, executor_family=p["executor_family"],
        executor_timeout=p["executor_timeout"], t0=time.monotonic(),
        route=review_class_route(p["review_route"], p["review_class"]),
        reviewer_profile=p["reviewer_profile"], outcome="reviewed", review=p["review"],
        review_file=p["review_file"], ws=p["ws"], resumed_from="fix_needed")


def _run_fix(ctx, reviewed):
    """The round over the fix commits; True when it was stopped and stays open."""
    ctx.fix = {}
    try:
        own_fix_round(ctx.fix, lambda request: pending_run_step(ctx, request),
                      pending_fix_request(ctx), reviewed, lambda: pending_review_folder(ctx))
    except (Exception, SystemExit, KeyboardInterrupt) as exc:
        ctx.fix.update(state="paused" if isinstance(exc, PausedError) else "stopped",
                       error=exception_reason(exc))
        ctx.error = f"stopped at the {ctx.fix['stage']} of the fix: {ctx.fix['error']}"
        return True
    return False


def cmd_fix_done(a):
    _check_options(a)
    read_severity_rubric()
    path, _ = load_fix(a.id, a.project)
    with claimed_fix(path) as p:
        _review_fix(a, path, p)


def _review_fix(a, path, p):
    """The gate and the follow-up review of the open fix `p`, held by this command."""
    _check_item(p["ws"])
    head = _fix_head(p)
    a.allow_claude_review, a.allow_muse = p["allow_claude_review"], p["allow_muse"]
    set_attribution(p["cwd"], p.get("milestone"))
    ctx = _context(a, path, p, head)
    c = None
    with pipeline_marker(ctx.project, ctx.task_id, ctx.cwd):
        if ctx.ws:
            _start_run(ctx)
        try:
            stopped = _run_fix(ctx, p["head"])
            c = conclude("fix_needed" if stopped else "reviewed", ctx.review, None if stopped else ctx.fix)
            if not stopped:
                close_fix(path, p, c["outcome"])
            finish_review(ctx, c)
            _write_outcome(ctx, c, head)
        finally:
            _end_run(ctx, c)
    sys.exit(0 if c["outcome"] == "fixed" else 1)

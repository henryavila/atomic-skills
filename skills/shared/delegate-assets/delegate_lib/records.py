import json
import os
import sys

from delegate_lib.config import (
    LOG,
)
from delegate_lib.core import (
    append, now, repo_identity, usage_error,
)


def check_major_judgement(a):
    """Refuse judged majors that cannot be read back per reviewer."""
    confirmed, false = getattr(a, "majors_confirmed", None), getattr(a, "majors_false", None)
    if confirmed is None and false is None:
        return
    if (confirmed or 0) < 0 or (false or 0) < 0:
        usage_error("--majors-confirmed and --majors-false count findings: 0 or more")
    if not a.review_by:
        usage_error("--majors-confirmed and --majors-false need --review-by: the hit rate is per reviewer")
    if a.findings_major is not None and (confirmed or 0) + (false or 0) > a.findings_major:
        usage_error(f"--majors-confirmed {confirmed or 0} plus --majors-false {false or 0} is more "
                    f"than --findings-major {a.findings_major}")


def cmd_record(a):
    check_major_judgement(a)
    rec = {"kind": "verdict", "id": a.id, "at": now().isoformat(timespec="seconds"),
           "repo": repo_identity(getattr(a, "cwd", None) or os.getcwd()),
           "gate_host": a.gate_host, "gate_executor_claim": a.gate_claim,
           "delivered": a.delivered, "review_by": a.review_by,
           "review_rounds": a.review_rounds, "findings_major": a.findings_major,
           "findings_medium": a.findings_medium, "findings_minor": a.findings_minor,
           "majors_confirmed": getattr(a, "majors_confirmed", None),
           "majors_false": getattr(a, "majors_false", None),
           "orchestrator_rework": a.rework, "deviation": a.deviation, "note": a.note}
    append({k: v for k, v in rec.items() if v is not None})
    print("recorded", a.id)


# Why a session did work without the runner (A3.6). The kinds of exception
# are closed: `free` text goes in --reason.
EXCEPTION_KINDS = ("no_runner", "unreleased_runner", "other")


def cmd_exception(a):
    """Record that a session did delegable work outside the runner, or ran a
    runner that is not a published release, and why."""
    if not a.reason or not a.reason.strip():
        usage_error("--reason must say why the work did not go through the runner")
    rec = {"kind": "exception", "id": a.id, "at": now().isoformat(timespec="seconds"),
           "repo": repo_identity(getattr(a, "cwd", None) or os.getcwd()),
           "exception": a.kind, "reason": a.reason.strip(), "task": a.task,
           "implemented_by": a.implemented_by}
    append({k: v for k, v in rec.items() if v is not None})
    print("recorded exception", a.id)


def cmd_report(a):
    if not LOG.exists():
        sys.exit("delegate: no log yet")
    runs: dict[str, list] = {}
    verdicts: dict[str, list] = {}
    pipelines: dict[tuple, list] = {}
    exceptions: list = []
    for line in LOG.read_text().splitlines():
        try:
            r = json.loads(line)
        except ValueError:
            continue
        kind = r.get("kind")
        if kind == "run":
            runs.setdefault(r.get("id", ""), []).append(r)
        elif kind == "verdict":
            verdicts.setdefault(r.get("id", ""), []).append(r)
        elif kind == "pipeline":
            pair = (r.get("executor_profile"), r.get("reviewer_profile"))
            pipelines.setdefault(pair, []).append(r)
        elif kind == "exception":
            exceptions.append(r)

    groups: dict[tuple, list] = {}
    for task_id, rs in runs.items():
        # Old log lines may name profiles, models and families that no longer exist;
        # report them verbatim instead of looking them up. A task id can hold runs of
        # several roles/models, so group every run by its own role, executor and model.
        verdict = (verdicts.get(task_id) or [{}])[-1]
        by_route: dict[tuple, list] = {}
        for r in rs:
            by_route.setdefault((r.get("role", ""), r.get("executor", ""), r.get("model", "")), []).append(r)
        for key, route_runs in by_route.items():
            groups.setdefault(key, []).append((task_id, route_runs, verdict))
    print(f"{len(runs)} tasks, {sum(len(v) for v in runs.values())} runs, log: {LOG}")
    for (role, ex, model), items in sorted(groups.items()):
        n = len(items)
        gated = [v for _, _, v in items if v.get("gate_host") in ("pass", "fail")]
        ok = sum(1 for v in gated if v["gate_host"] == "pass")
        rounds = [v.get("review_rounds") for _, _, v in items if v.get("review_rounds") is not None]
        major = sum(v.get("findings_major") or 0 for _, _, v in items)
        secs = sorted(r.get("duration_s") or 0 for _, route_runs, _ in items for r in route_runs)
        med = secs[len(secs) // 2] if secs else 0
        fails = sum(1 for _, route_runs, _ in items for r in route_runs
                    if r.get("exit_code", 0) != 0 or r.get("timed_out") or r.get("failure", "none") != "none")
        unconfirmed = sum(1 for _, route_runs, _ in items if not route_runs[0].get("user_confirmed"))
        rr = f"{sum(rounds) / len(rounds):.1f}" if rounds else "n/a"
        print(f"- {role} | {ex} | {model}: n={n}; host gate {ok}/{len(gated)} (no verdict: {n - len(gated)}); "
              f"review rounds avg {rr}; major findings {major}; median {med}s; failed runs {fails}; "
              f"unconfirmed {unconfirmed}")

    for (ex_prof, rev_prof), items in sorted(pipelines.items(), key=lambda item: tuple(p or "" for p in item[0])):
        n = len(items)
        outcomes: dict[str, int] = {}
        for p in items:
            o = p.get("outcome", "unknown")
            outcomes[o] = outcomes.get(o, 0) + 1
        outcomes_str = ", ".join(f"{k} {v}" for k, v in sorted(outcomes.items()))
        print(f"- pipeline | {ex_prof} -> {rev_prof}: n={n}; {outcomes_str}")
    print_hit_rates(verdicts)
    for r in exceptions:
        print(f"- exception | {r.get('id')} | {r.get('exception')} | {r.get('repo') or '-'}: {r.get('reason')}")


def major_hit_rates(verdicts):
    """{reviewer: (confirmed, false)} from the last judged verdict of each task.

    A task can be recorded more than once; only its last verdict that carries a
    judgement counts, so a correction replaces the first count.
    """
    rates: dict[str, list] = {}
    for records in verdicts.values():
        judged = [v for v in records if "majors_confirmed" in v or "majors_false" in v]
        if not judged:
            continue
        last = judged[-1]
        pair = rates.setdefault(last.get("review_by") or "unknown", [0, 0])
        pair[0] += last.get("majors_confirmed") or 0
        pair[1] += last.get("majors_false") or 0
    return {reviewer: tuple(pair) for reviewer, pair in rates.items()}


def print_hit_rates(verdicts):
    for reviewer, (confirmed, false) in sorted(major_hit_rates(verdicts).items()):
        judged = confirmed + false
        rate = f"{100 * confirmed / judged:.0f}%" if judged else "n/a"
        print(f"- reviewer | {reviewer}: majors judged {judged}; confirmed {confirmed}; "
              f"false {false}; hit rate {rate}")

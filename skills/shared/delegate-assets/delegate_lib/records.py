import argparse
import json
import os
import sys

from delegate_lib.claude_output import USAGE_TOKENS
from delegate_lib.config import (
    LOG,
)
from delegate_lib.core import (
    append, now, repo_identity, usage_error,
)
from delegate_lib.severity_data import FINDING_ID_RE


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


FINDING_RESULTS = ("confirmed", "false", "fixed")


def finding_result_arg(text):
    """One `--finding F01=confirmed`; the words are closed so the log can be counted."""
    fid, _, word = text.partition("=")
    if not FINDING_ID_RE.fullmatch(fid) or word not in FINDING_RESULTS:
        raise argparse.ArgumentTypeError(
            f"{text!r} is not <finding id>=<{'|'.join(FINDING_RESULTS)}>, e.g. F01=confirmed")
    return fid, word


def cmd_record(a):
    check_major_judgement(a)
    if a.finding and not a.review_by:
        usage_error("--finding needs --review-by: the result belongs to the reviewer that reported it")
    rec = {"kind": "verdict", "id": a.id, "at": now().isoformat(timespec="seconds"),
           "repo": repo_identity(getattr(a, "cwd", None) or os.getcwd()),
           "gate_host": a.gate_host, "gate_executor_claim": a.gate_claim,
           "delivered": a.delivered, "review_by": a.review_by,
           "review_rounds": a.review_rounds, "findings_major": a.findings_major,
           "findings_medium": a.findings_medium, "findings_minor": a.findings_minor,
           "majors_confirmed": getattr(a, "majors_confirmed", None),
           "majors_false": getattr(a, "majors_false", None),
           "finding_results": dict(a.finding) or None,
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


def cmd_usage(a):
    """Record what the orchestrator's plan had spent at one point of a batch,
    read from the host's own meter (`get_usage` in the Claude desktop app)."""
    for name in ("weekly_pct", "context_pct"):
        value = getattr(a, name)
        if value is not None and not 0 <= value <= 100:
            usage_error(f"--{name.replace('_', '-')} is a percentage: 0 to 100")
    rec = {"kind": "usage", "batch": a.batch, "point": a.point, "at": now().isoformat(timespec="seconds"),
           "repo": repo_identity(getattr(a, "cwd", None) or os.getcwd()),
           "weekly_pct": a.weekly_pct, "context_pct": a.context_pct,
           "context_tokens": a.context_tokens, "source": a.source, "note": a.note}
    append({k: v for k, v in rec.items() if v is not None})
    print(f"recorded usage {a.batch} {a.point}")


def batch_usage_lines(points):
    """One line per batch: the weekly percentage and the context at its start and end."""
    lines = []
    for batch, recs in points.items():
        start = next((r for r in recs if r.get("point") == "start"), None)
        end = next((r for r in reversed(recs) if r.get("point") == "end"), None)
        weekly = ("weekly " + f"{start['weekly_pct']}% -> {end['weekly_pct']}% "
                  f"(+{end['weekly_pct'] - start['weekly_pct']})"
                  if start and end and start.get("weekly_pct") is not None and end.get("weekly_pct") is not None
                  else "weekly: start or end missing")
        context = "; context " + " -> ".join(
            f"{r.get('context_pct')}%" for r in (start, end) if r and r.get("context_pct") is not None)
        lines.append(f"- batch | {batch}: {weekly}{context if context != '; context ' else ''}")
    return lines


def claude_usage_line(runs):
    """What the Claude reviewer's runs spent, from the `usage` they record."""
    used = [r["usage"] for rs in runs.values() for r in rs
            if r.get("executor") == "claude" and isinstance(r.get("usage"), dict)]
    if not used:
        return None
    total = {key: sum(u.get(key) or 0 for u in used)
             for key in ("input_tokens", "output_tokens", "cache_read_input_tokens", "total_cost_usd")}
    return (f"- claude review usage: {len(used)} runs; input {total['input_tokens']}, output "
            f"{total['output_tokens']}, cache read {total['cache_read_input_tokens']} tokens; "
            f"cost ${total['total_cost_usd']:.2f}")


def token_lines(runs):
    """The tokens each executor and model reported, and how many runs reported none."""
    spent: dict[tuple, list] = {}
    for rec in (r for rs in runs.values() for r in rs if r.get("launched") is not False):
        row = spent.setdefault((rec.get("executor") or "", rec.get("model") or ""), [0, 0, 0])
        usage = rec.get("usage") if isinstance(rec.get("usage"), dict) else {}
        total = usage.get("total_tokens") or sum(usage.get(key) or 0 for key in USAGE_TOKENS)
        row[0] += total
        row[1] += bool(total)
        row[2] += 1
    return [f"- tokens | {ex} | {model}: {total} in {told} of {runs_} runs"
            for (ex, model), (total, told, runs_) in sorted(spent.items()) if told]


def finding_result_lines(verdicts):
    """What became of the findings of each reviewer; the last word of each finding counts."""
    counts: dict[str, dict] = {}
    for records in verdicts.values():
        last = {}
        for rec in records:
            for fid, word in (rec.get("finding_results") or {}).items():
                last[fid] = (rec.get("review_by") or "unknown", word)
        for reviewer, word in last.values():
            row = counts.setdefault(reviewer, dict.fromkeys(FINDING_RESULTS, 0))
            row[word] = row.get(word, 0) + 1
    return [f"- findings | {reviewer}: " + "; ".join(f"{word} {n}" for word, n in row.items())
            for reviewer, row in sorted(counts.items())]


def gate_cause_line(pipelines):
    """Why the gates failed, counted by cause."""
    causes: dict[str, int] = {}
    for rec in (r for rs in pipelines.values() for r in rs):
        for failed in (rec.get("gate_failure"), (rec.get("fix_round") or {}).get("gate_failure")):
            if failed:
                causes[failed["cause"]] = causes.get(failed["cause"], 0) + 1
    return "- gate failures: " + ", ".join(f"{k} {v}" for k, v in sorted(causes.items())) if causes else None


# Where `report` files each kind of record: the key it groups by, or None for a list.
REPORT_GROUPS = {
    "run": lambda r: r.get("id", ""),
    "verdict": lambda r: r.get("id", ""),
    "pipeline": lambda r: (r.get("executor_profile"), r.get("reviewer_profile")),
    "exception": None,
    "usage": lambda r: r.get("batch", ""),
}


def read_report_log():
    """Every record `report` reads, by kind: {kind: {key: [records]}} or {kind: [records]}."""
    found: dict = {kind: ([] if key is None else {}) for kind, key in REPORT_GROUPS.items()}
    for line in LOG.read_text().splitlines():
        try:
            r = json.loads(line)
        except ValueError:
            continue
        kind = r.get("kind") if isinstance(r, dict) else None
        if kind not in REPORT_GROUPS:
            continue
        key = REPORT_GROUPS[kind]
        if key is None:
            found[kind].append(r)
        else:
            found[kind].setdefault(key(r), []).append(r)
    return found


def print_report_tail(found):
    """The lines after the pipelines: hit rates, exceptions, batch usage, Claude usage."""
    print_hit_rates(found["verdict"])
    for r in found["exception"]:
        print(f"- exception | {r.get('id')} | {r.get('exception')} | {r.get('repo') or '-'}: {r.get('reason')}")
    for line in (finding_result_lines(found["verdict"]) + [gate_cause_line(found["pipeline"])]
                 + batch_usage_lines(found["usage"]) + [claude_usage_line(found["run"])]
                 + token_lines(found["run"])):
        if line:
            print(line)


def cmd_report(a):
    if not LOG.exists():
        sys.exit("delegate: no log yet")
    found = read_report_log()
    runs, verdicts, pipelines = found["run"], found["verdict"], found["pipeline"]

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
    print_report_tail(found)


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

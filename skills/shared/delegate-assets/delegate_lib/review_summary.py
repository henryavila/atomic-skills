import re
from pathlib import Path

from delegate_lib.gate_failure import gate_failure
from delegate_lib.gate_host import gate_note_lines, gate_record_fields

from delegate_lib.config import (
    NOT_CLOSED,
)
from delegate_lib.findings import (
    finding_lines, parse_review, ran_lines, rename_dup, renumber_finding_line,
)
from delegate_lib.scope import scope_error
from delegate_lib.severity_data import (
    COUNTED,
)


def review_findings(review_file):
    """The runner's reading of a reviewer's answer file (see parse_review)."""
    return parse_review(Path(review_file).read_text(errors="replace"))


def merge_reviews(first_file, second_file, merged_file):
    """Write the two review passes as one review file: the first answer's
    finding lines, then the second's renumbered from the first's last id, then
    every `RAN` line of both and the `FINDINGS` total.

    A finding of the second answer at the same `file:line` as a finding of the
    first is left out, and a `dup=` answer that names any second-pass finding is
    rewritten to the id the merged file gives it. Returns (added, repeated)."""
    first_text = Path(first_file).read_text(errors="replace")
    second_text = Path(second_file).read_text(errors="replace")
    first, second = parse_review(first_text), parse_review(second_text)
    first_rows, second_rows = finding_lines(first_text), finding_lines(second_text)
    by_location = {finding["location"]: finding["id"]
                   for finding in first["findings"] if finding["location"]}
    numbers = [int(finding["id"][1:]) for finding in first["findings"]
               if finding["id"][1:].isdigit()]
    next_number = max(numbers, default=0) + 1
    renamed, kept, repeated = {}, [], 0
    for (old_id, line), finding in zip(second_rows, second["findings"]):
        location = finding["location"]
        if location and location in by_location:
            # The first pass already names this place: its finding stands.
            renamed[old_id] = by_location[location]
            repeated += 1
            continue
        new_id = f"F{next_number:02d}"
        next_number += 1
        renamed[old_id] = new_id
        kept.append((finding, old_id, line, new_id))
    out = [line for _, line in first_rows]
    for finding, old_id, line, new_id in kept:
        line = renumber_finding_line(line, new_id)
        dup = finding["answers"].get("dup", "none")
        if dup != "none" and dup in renamed:
            line = rename_dup(line, dup, renamed[dup])
        out.append(line)
    out += ran_lines(first_text) + ran_lines(second_text)
    out.append(f"FINDINGS {len(first_rows) + len(kept)}")
    Path(merged_file).write_text("\n".join(out) + "\n", encoding="utf-8")
    return len(kept), repeated


def review_summary(review, review_file, lines, closing=None, reserve=0):
    """Append a review to the summary `lines`: how the severities were found,
    the unclassified and mismatch notes, the finding lines (at most 59 summary
    lines in all, less `reserve` kept for what follows) and last `closing`, by
    default the TOTAL line the runner computed, which is the one every later
    step reads."""
    if review["severity_source"] == "reviewer":
        lines.append("- severity: chosen by the reviewer (old review format), counted from its finding lines")
    else:
        lines.append("- severity: computed by the runner from the answers to severity-rubric.md")
    unclassified = review["counts"]["unclassified"]
    if unclassified:
        lines.append(f"- unclassified findings: {unclassified}, counted as medium (an answer outside "
                     f"the rubric's words, or missing); full review: {review_file}")
    if review["findings_mismatch"]:
        claimed = review["findings_claimed"]
        said = (f"FINDINGS {claimed}" if isinstance(claimed, int) else
                "major={major} medium={medium} minor={minor}".format(**claimed))
        lines.append(f"- findings mismatch: the reviewer wrote {said}, its {len(review['findings'])} "
                     f"finding lines give the TOTAL below; full review: {review_file}")
    finding_lines = review["summary_lines"]
    budget = max(0, 59 - len(lines) - 2 - reserve)  # TOTAL and explicit overflow link
    lines.extend(finding_lines[:budget])
    if len(finding_lines) > budget:
        lines.append(f"- {len(finding_lines) - budget} findings omitted; full review: {review_file}")
    lines.append(review["total_line"] if closing is None else closing)


def reviewer_ran_line(rec):
    """The summary line of the commands the review says it ran, or None when no
    review ran. Three answers, none of them a failure: the commands, `none`
    with the reason a `RAN none` line gives, or `not reported`."""
    if not rec or rec.get("role") != "review" or rec.get("failure") != "none":
        return None
    ran = rec.get("review_ran")
    if ran is None:
        return "- reviewer ran: not reported"
    if not ran:
        return f"- reviewer ran: none ({rec.get('review_ran_none') or 'no reason given'})"
    return f"- reviewer ran: {len(ran)} command{'' if len(ran) == 1 else 's'}"


def review_pipeline_fields(review):
    """The computed counts a pipeline record carries for a finished review."""
    return {"severity_source": review["severity_source"],
            "findings_unclassified": review["counts"]["unclassified"],
            "findings_mismatch": review["findings_mismatch"]}


def _location_parts(location):
    """(file, line) of a finding location; a line that is not a number stays text."""
    path, sep, number = str(location or "").rpartition(":")
    if not sep:
        return str(location or ""), ""
    return path, int(number) if number.isdigit() else number


def finding_text(severity, line):
    """The finding's own words from its summary line, without the metadata prefix."""
    parts = [part.strip() for part in str(line or "").split(" | ")]
    severity = str(severity or "").lower()
    if len(parts) >= 5 and parts[0].lower() == severity:
        return parts[-1]
    if len(parts) >= 4 and parts[1].lower() == severity:
        return " | ".join(parts[3:])
    return str(line or "").strip()


def finding_entry(finding, line, severity):
    """One finding as the pipeline record carries it: its place and its words."""
    file, number = _location_parts(finding.get("location"))
    return {"id": finding.get("id"), "severity": severity, "file": file, "line": number,
            "text": finding_text(severity, line)}


def review_finding_id(review_index, finding_id):
    """A finding id unique within the run: the first review keeps its ids and a
    later review's findings carry its round, so two `F01`s never collide."""
    return finding_id if review_index == 0 else f"R{review_index + 1}-{finding_id}"


def later_finding_id(before, finding_id):
    """`finding_id` moved past the `before` review rounds its task id already had;
    an id that carries a round (`R2-F01`) moves from that one."""
    carried = re.match(r"R(\d+)-(.+)$", str(finding_id))
    if not carried:
        return review_finding_id(before, finding_id)
    return review_finding_id(before + int(carried[1]) - 1, carried[2])


def left_findings(reviews, open_majors):
    """The `left` text and the `findings_left` entries of every review, each
    finding id unique within the run."""
    left = [f"{f['severity']} {review_finding_id(index, f['id'])} {f['location']}".strip()
            for index, review in enumerate(reviews)
            for f in review["findings"] if f["severity"] in ("medium", "minor", "unclassified")]
    findings_left = [finding_entry(m, m["line"], "major") for m in open_majors]
    for index, review in enumerate(reviews):
        for f, line in zip(review["findings"], review["summary_lines"]):
            if f["severity"] in ("medium", "minor", "unclassified"):
                entry = finding_entry(f, line, f["severity"])
                entry["id"] = review_finding_id(index, f["id"])
                findings_left.append(entry)
    return left, findings_left


def review_left(review):
    """The `findings_left` entries of a review no fix round follows: every major
    it found is still open."""
    majors = [{**found, "line": line}
              for found, line in zip(review["findings"], review["summary_lines"])
              if found["severity"] == "major"]
    return left_findings([review], majors)[1]


# The outcomes another command still finishes: no verdict is written for them.
UNFINISHED = ("review_pending", "fix_needed")


def fix_needed_line(task_id, project):
    """What the orchestrator does with the majors of its own work."""
    return (f"- fix needed: fix the majors below and nothing else, commit, and run "
            f"`pipeline --fix-done --id {task_id} --project {project}`; it is the only fix round")


def conclude(outcome, first, fix):
    """What a pipeline leaves for the operator: its outcome after the fix round,
    the final state (clean, reviewed_without_execution, delivered_with_findings,
    gate_failed, gate_failed_on_base, review_pending, not_reviewed or not_delivered), the counts
    every later step reads, the majors still open, the mediums and minors left
    and the findings still open as the record carries them."""
    counts = dict.fromkeys(COUNTED, 0)
    open_majors, reviews = [], []
    if first is not None:
        counts = {key: first["counts"][key] for key in COUNTED}
        reviews.append(first)
    if fix:
        state = fix.get("state")
        verdicts = fix.get("verdicts") or {}
        for m in fix.get("majors", []):
            word, reason = verdicts.get(m["id"], (None, ""))
            if word == "fixed":
                continue
            if word == "open":
                status, said = "open", "open" + (f": {reason}" if reason else "")
            else:
                status, said = NOT_CLOSED.get(state, ("not verified", "the fix round stopped"))
                said = f"{status}: {said}" + (f" ({fix['error']})" if fix.get("error") else "")
            open_majors.append({"id": review_finding_id(0, m["id"]), "location": m["location"],
                                "status": status, "said": said, "line": m["line"]})
        followup = fix.get("review")
        if followup:
            reviews.append(followup)
            round_index = len(reviews) - 1
            for f, line in zip(followup["findings"], followup["summary_lines"]):
                if f["severity"] == "major":
                    open_majors.append({"id": review_finding_id(round_index, f["id"]),
                                        "location": f["location"], "status": "new",
                                        "said": "new in the fix diff", "line": line})
            counts["medium"] += followup["counts"]["medium"]
            counts["minor"] += followup["counts"]["minor"]
        counts["major"] = len(open_majors)
        if outcome == "reviewed":
            outcome = {"gate_failed": "gate_failed", "fix_failed": "fix_failed", "paused": "paused",
                       "stopped": "fix_failed",
                       "scope_violation": "scope_violation"}.get(state) or (
                "open_majors" if open_majors else "fixed")
    # An open fix leaves nothing yet: the run that ends it carries every finding.
    left, findings_left = ([], []) if outcome == "fix_needed" else left_findings(reviews, open_majors)
    if outcome in ("reviewed", "fixed", "open_majors"):
        final = "delivered_with_findings" if open_majors or counts["medium"] or counts["minor"] else "clean"
        # "Nothing found" by a reviewer that ran no command is not evidence.
        if final == "clean" and any(not review.get("ran") for review in reviews):
            final = "reviewed_without_execution"
    else:
        final = {"gate_failed": "gate_failed", "gate_failed_on_base": "gate_failed_on_base", "review_pending": "review_pending",
                 "no_reviewer": "not_reviewed", "fix_needed": "fix_needed"}.get(outcome, "not_delivered")
    deviation = None
    if open_majors:
        deviation = "open majors after the fix round, for the operator: " + "; ".join(
            f"{m['id']} {m['location']} ({m['said']})" for m in open_majors)
        deviation = deviation if len(deviation) <= 600 else deviation[:599] + "…"
    return {"outcome": outcome, "final": final, "counts": counts, "open_majors": open_majors,
            "left": left, "findings_left": findings_left, "rounds": len(reviews),
            "deviation": deviation}


def out_of_scope(scope):
    """Whether files outside the card were seen: no fix round runs before that is decided."""
    return bool(scope and scope["outside"])


def with_scope(c, scope, review):
    """`c` with the files the card did not name.

    They never pass for a delivery: a review that ran, or that no reviewer could
    do, ends `scope_violation`. A failed gate or a pending review keeps its name.
    """
    if not out_of_scope(scope):
        return c
    c = {**c, "scope": scope_error(scope)}
    if c["outcome"] in ("reviewed", "no_reviewer"):
        c.update(outcome="scope_violation", final="not_delivered",
                 findings_left=review_left(review) if review else [])
    return c


def final_lines(c, fix, error=""):
    """The first lines of a summary: the final state, the majors still open,
    and the mediums and minors left for the batch's cleanup card."""
    final, counts = c["final"], c["counts"]
    if final == "delivered_with_findings":
        n = len(c["open_majors"])
        text = (f"delivered with findings recorded: {n} open major{'' if n == 1 else 's'}"
                + (" (for you to decide)" if n else "") + f", {counts['medium']} medium, {counts['minor']} minor")
        if fix:
            text += "; the one fix round ran and no other follows"
    elif final == "clean":
        text = ("clean: the fix round closed every major and nothing else was found" if fix
                else "clean: the review found nothing")
    elif final == "reviewed_without_execution":
        text = ("reviewed without execution: the fix round closed every major, but a reviewer ran no command" if fix
                else "reviewed without execution: the reviewer ran no command, so finding nothing is not evidence")
    elif final == "gate_failed":
        text = "gate failed after the fix round" if fix and fix.get("state") == "gate_failed" else "gate failed"
    elif final == "gate_failed_on_base":
        text = ("gate failed on the base too, in the same tests: the card did not break it; repair the base, "
                "then run the card again")
    elif final == "review_pending":
        text = "review pending: no reviewer had quota or a free slot"
    elif final == "fix_needed":
        text = f"fix needed: {counts['major']} major(s) the orchestrator has to fix"
    elif final == "not_reviewed":
        text = "not reviewed: no reviewer could read the work"
    else:
        text = f"not delivered ({c['outcome']})"
    lines = [f"- final: {text}"]
    if c.get("scope") or c["outcome"] == "scope_violation":
        lines.append(f"- scope: {c.get('scope') or error or (fix or {}).get('error') or ''}")
    for m in c["open_majors"][:10]:
        said = m["line"]
        repeated = f"major | {m['id']} | {m['location']} | "
        if said.startswith(repeated):
            said = said[len(repeated):]
        lines.append(f"- open major {m['id']} | {m['location']} | {m['said']} | {said}")
    if len(c["open_majors"]) > 10:
        lines.append(f"- {len(c['open_majors']) - 10} more open majors: see open_majors in the pipeline record")
    if c["left"]:
        left = "; ".join(c["left"])
        lines.append("- mediums and minors recorded (one cleanup card at the end of the batch): "
                     + (left if len(left) <= 300 else left[:299] + "…"))
    return lines


def fix_step_lines(fix, gate):
    """The summary lines of the fix round's steps."""
    if not fix:
        return []
    line = f"- fix round: {fix.get('profile') or 'no executor'} | {fix.get('state')}"
    for key in ("error", "note"):
        if fix.get(key):
            line += f" | {fix[key]}"
    if fix.get("card"):
        line += f" | card: {fix['card']}"
    lines = [line]
    result = fix.get("gate")
    if result and result.get("ran"):
        said = f"timed out (exit {result['exit']})" if result["timed_out"] else f"exit {result['exit']}"
        lines.append(f"- gate after the fix: `{gate}` | {said} | {result['duration_s']}s | log: {result['log']}")
        lines += gate_note_lines(result, "gate after the fix")
    return lines


def reviews_summary(first, first_file, fix, c, lines):
    """Append the reviews to the summary: the first review's finding lines and,
    after a fix round, the follow-up review's answers and new findings. The last
    line is always the TOTAL the runner computed for what is left."""
    total = "TOTAL major={major} medium={medium} minor={minor}".format(**c["counts"])
    followup = fix.get("review") if fix else None
    if not followup:
        if first:
            review_summary(first, first_file, lines, closing=total)
        return
    majors = fix.get("majors", [])
    review_summary(first, first_file, lines, closing="- first review: " + first["total_line"],
                   reserve=5 + len(majors) + min(len(followup["findings"]), 10))
    lines.append("Follow-up review of the fix commits:")
    verdicts = fix.get("verdicts") or {}
    for m in majors:
        word, reason = verdicts.get(m["id"], ("not answered", ""))
        lines.append(f"- {m['id']}: {word}" + (f" | {reason}" if reason else ""))
    review_summary(followup, fix["review_file"], lines, closing=total)


def fix_record(fix):
    """The fix round as the pipeline record carries it."""
    gate = fix.get("gate") or {}
    review = fix.get("review")
    rec = {"profile": fix.get("profile"), "state": fix.get("state"), "failure": fix.get("failure"),
           "base": fix.get("base"), "head": fix.get("head"), "auto_committed": fix.get("auto_committed", False),
           "card": fix.get("card"), "gate_exit": gate.get("exit"), "gate_timed_out": gate.get("timed_out", False),
           "gate_duration_s": gate.get("duration_s", 0), "reviewer_profile": fix.get("reviewer"),
           "verdicts": {key: word for key, (word, _) in (fix.get("verdicts") or {}).items()},
           "new_findings": {key: review["counts"][key] for key in COUNTED} if review else None,
           "gate_failure": gate_failure(gate), "error": fix.get("error"), **gate_record_fields(gate)}
    return {key: value for key, value in rec.items() if value is not None}

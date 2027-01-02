import re

from delegate_lib.severity_data import (
    AGAINST_SOURCE, ANOTHER_FINDING, ANSWER_RE, A_QUOTE, COUNTED, FINDINGS_RE,
    FINDING_ID_RE, FINDING_LINE_RE, QUOTE_MARKS, RAN_LINE_RE, SEVERITY_RUBRIC, STATUS_RE, TOTAL_RE,
)
from delegate_lib.config import (
    RAN_COMMAND_CHARS,
)


def compute_severity(answers, table=None):
    """The class of one finding from its six answers, by the first matching
    row of SEVERITY_RUBRIC["table"]: major, medium, minor, pre-existing or
    merged; None when no row matches. The answers are not checked here
    (answer_problems does that): dup matches as "another finding" and card as
    "a quote" for any value other than "none" and "against-source"."""
    table = SEVERITY_RUBRIC["table"] if table is None else table
    seen = dict(answers)
    if "dup" in seen and seen["dup"] != "none":
        seen["dup"] = ANOTHER_FINDING
    if seen.get("card", "none") not in ("none", AGAINST_SOURCE):
        seen["card"] = A_QUOTE
    for i, row in enumerate(table):
        if all(seen.get(key) in values for key, values in row["when"].items()):
            if "lowers" in row:
                below = compute_severity(answers, table[i + 1:])
                return row["result"] if below == row["lowers"] else below
            return row["result"]
    return None


def answer_problems(answers):
    """Why a finding's answers cannot be classified: a missing answer, a word
    outside the rubric's list (compared exactly, never guessed), a dup that is
    neither "none" nor a finding id, or a reach that does not fit the kind.
    Whether a dup merges is decided over the whole answer (classify_findings)."""
    words = SEVERITY_RUBRIC["answers"]
    problems = []
    for key, allowed in words.items():
        if key not in answers:
            problems.append(f"{key} is missing")
            continue
        value = answers[key]
        if key == "dup":
            ok = value == "none" or bool(FINDING_ID_RE.fullmatch(value))
        elif key == "card":
            ok = value == "none" or (value.lower() != "none" and any(ch.isalnum() for ch in value))
        else:
            ok = value in allowed
        if not ok:
            problems.append(f"{key}={value} is not an allowed answer")
    kind, reach = answers.get("kind"), answers.get("reach")
    if kind in words["kind"] and reach in words["reach"]:
        if kind in SEVERITY_RUBRIC["reach_kinds"] and reach == "-":
            problems.append(f"kind={kind} needs reach " + ", ".join(w for w in words["reach"] if w != "-"))
        elif kind not in SEVERITY_RUBRIC["reach_kinds"] and reach != "-":
            problems.append(f"kind={kind} takes reach=-")
    return problems


def card_answer(value):
    """A card answer without its quote marks; an empty quote is "none"."""
    value = value.strip()
    closer = QUOTE_MARKS.get(value[:1])
    if closer and len(value) > 1 and value.endswith(closer):
        value = value[1:-1].strip()
    return "none" if value in ("", "none") else value


def answers_summary(answers, dup_not_merged=None):
    """The answers of a finding in the summary: the ones that are not the
    default, then kind, reach and proof."""
    bits = []
    for key, default in (("origin", "diff"), ("dup", "none"), ("card", "none")):
        if key in answers and answers[key] != default:
            if key == "card":
                text = answers[key]
                # A quote kept with its marks is shown as the reviewer wrote it.
                bits.append(f"card={text}" if text[:1] in QUOTE_MARKS else f'card="{text}"')
            elif key == "dup" and dup_not_merged:
                bits.append(f"dup={answers[key]} (not merged: {dup_not_merged})")
            else:
                bits.append(f"{key}={answers[key]}")
    bits += [f"{key}={answers[key]}" for key in ("kind", "reach", "proof") if key in answers]
    return " ".join(bits)


def read_answers(parts):
    """(file:line, answers, what is wrong) of a finding line in the rubric's format:
    `F01 | file:line | origin=… | dup=… | card=… | kind=… | reach=… | proof=… | what | proof`."""
    i, location = 0, ""
    if parts and not ANSWER_RE.match(parts[0]):
        location, i = parts[0], 1
    answers = {}
    while i < len(parts):
        match = ANSWER_RE.match(parts[i])
        if not match or match.group(1) in answers:
            break
        key, value = match.group(1), match.group(2).strip()
        i += 1
        if key == "card":
            closer = QUOTE_MARKS.get(value[:1])
            if closer:
                # A quote may hold a "|": it runs to its closing mark. The first
                # part may be the opening mark alone.
                while (not (len(value) > 1 and value.endswith(closer))
                       and i < len(parts) and not ANSWER_RE.match(parts[i])):
                    value += " | " + parts[i]
                    i += 1
                text = card_answer(value)
                # A quoted text is a quote whatever it says: when its words are
                # a reserved answer, the marks are kept so it is never read as
                # the bare word. An empty quote is no card at all.
                value = (value if text in ("none", AGAINST_SOURCE) and value[1:-1].strip()
                         else text)
            else:
                value = card_answer(value)
        answers[key] = value
    return location, answers, parts[i] if i < len(parts) else ""


def finding_dup_target(findings, i):
    """The finding id this finding's dup points to, or None."""
    dup = findings[i]["answers"].get("dup", "none")
    return dup if dup != "none" and FINDING_ID_RE.fullmatch(dup) else None


def finding_dup_circular(findings, first, i):
    """Whether this finding's dup chain goes round and names it again."""
    seen, dup = set(), finding_dup_target(findings, i)
    while dup in first and dup not in seen:
        if dup == findings[i]["id"]:
            return True
        seen.add(dup)
        dup = finding_dup_target(findings, first[dup])
    return False


def finding_dup_reason(findings, first, i, no_command=False):
    """Why this finding's dup merges nothing, or None when it does merge. The
    finding the dup points to is classified with the same `no_command` as this
    one, so its cached severity follows the same proof rule."""
    dup = finding_dup_target(findings, i)
    if dup is None:
        return None
    if dup == findings[i]["id"]:
        return "names itself"
    if dup not in first:
        return "no such finding"
    if finding_dup_circular(findings, first, i):
        return "circular"
    if classify_finding(findings, first, first[dup], no_command) == "merged":
        return f"{dup} is merged itself"
    return None


def classify_finding(findings, first, i, no_command=False):
    """Set the severity and problems of one finding, and return the severity.
    With `no_command`, a finding that answered `proof=shown` is classified as
    if it answered `proof=none`, its answers kept as the reviewer wrote them,
    and it records that the review reported no command. A finding classified
    on the way (the target of a dup) gets the same rule."""
    finding = findings[i]
    if "severity" in finding:
        return finding["severity"]
    finding["severity"] = "unclassified"  # never merged into while it is being decided
    answers, problems = finding["answers"], answer_problems(finding["answers"])
    no_proof = no_command and answers.get("proof") == "shown"
    severity_answers = dict(answers, proof="none") if no_proof else answers
    dup = finding_dup_target(findings, i)
    if not problems and dup is not None:
        reason = finding_dup_reason(findings, first, i, no_command)
        if reason:
            severity_answers = dict(severity_answers, dup="none")
            finding["dup_not_merged"] = reason
    severity = None if problems else compute_severity(severity_answers)
    if severity is None and not problems:
        problems = ["no row of the table matches these answers"]
    if no_proof:
        problems = problems + ["proof=shown but the review reported no command"]
    if problems:
        finding["problems"] = problems
    finding["severity"] = severity or "unclassified"
    return finding["severity"]


def classify_findings(findings, no_command=False):
    """Set "severity" (and "problems", "dup_not_merged") on each finding of a
    rubric-format answer, each a dict with "id" and "answers".

    A dup merges a finding only into another finding of the same answer that
    is not merged itself. A dup that names the finding itself, names no
    finding of the answer, goes round in a circle (F01 -> F02 -> F01) or
    points to a merged finding merges nothing: that finding is classified by
    its other answers, and its answers are kept as given. With `no_command`,
    every `proof=shown` is classified as `proof=none`."""
    first: dict = {}
    for i, finding in enumerate(findings):
        first.setdefault(finding["id"], i)
    for i in range(len(findings)):
        classify_finding(findings, first, i, no_command)


def computed_summary(finding, what):
    """The summary line of a classified finding: its severity first."""
    fields = [finding["severity"], finding["id"], finding["location"],
              answers_summary(finding["answers"], finding.get("dup_not_merged"))]
    if finding.get("problems"):
        fields.append("; ".join(finding["problems"]))
    return " | ".join(fields + [what])


def reviewer_finding(fid, parts, line):
    """(record, summary line) of an old-format line, `R01 | major | file:line | …`,
    whose severity the reviewer chose. The line is shown as written."""
    label = parts[0] if parts else ""
    severity = label.lower() if label.lower() in COUNTED else "unclassified"
    finding = {"id": fid, "location": parts[1] if len(parts) > 1 else "", "severity": severity}
    if severity == "unclassified":
        finding["problems"] = [f"severity {label or '(empty)'} is not major, medium or minor"]
    return finding, line


def parse_ran(lines):
    """(commands, why) from the answer's `RAN` lines: the commands the reviewer
    says it ran, each cut at RAN_COMMAND_CHARS, and the reason a `RAN none`
    line gives. commands is None when the answer has no `RAN` line at all,
    which is not a failure: it only says the reviewer reported nothing."""
    commands, why = None, None
    for line in lines:
        match = RAN_LINE_RE.match(line)
        if not match:
            continue
        if commands is None:
            commands = []
        if match.group(1):
            why = why or match.group(2).strip()
            continue
        command = match.group(2).split("|")[0].strip()
        if command:
            commands.append(command[:RAN_COMMAND_CHARS])
    return commands, why


def finding_rows(lines):
    """(findings, statuses) of an answer: each finding as (id, parts, raw line),
    and the word a reviewer gave an earlier finding (`F04 | fixed | …`) by id."""
    rows, statuses = [], {}
    for line in lines:
        match = FINDING_LINE_RE.match(line)
        if not match:
            continue
        parts = [part.strip() for part in match.group(2).split("|")]
        while parts and not parts[-1]:
            parts.pop()
        status = STATUS_RE.match(parts[0]) if parts else None
        if status and not any(ANSWER_RE.match(part) for part in parts):
            statuses[match.group(1)] = status.group(1).lower()
        else:
            rows.append((match.group(1), parts, line))
    return rows, statuses


def finding_lines(text):
    """(id, raw line) of each finding line of an answer, in order, read as
    parse_review reads them (never a second reading of the format)."""
    return [(fid, line) for fid, _, line in finding_rows(text.splitlines())[0]]


def ran_lines(text):
    """The raw `RAN` lines of an answer, in order."""
    return [line for line in text.splitlines() if RAN_LINE_RE.match(line)]


def renumber_finding_line(line, new_id):
    """A finding line with `new_id` in place of the id it carries, its leading
    decoration kept."""
    match = FINDING_LINE_RE.match(line)
    if not match:
        return line
    return line[:match.start(1)] + new_id + line[match.end(1):]


def rename_dup(line, old_id, new_id):
    """A finding line whose `dup=` answer names `old_id` now naming `new_id`."""
    return re.sub(r"(?<!\w)(dup\s*=\s*)" + re.escape(old_id) + r"(?!\w)",
                  lambda match: match.group(1) + new_id, line)


def parse_review(text):
    """The runner's reading of a reviewer's answer.

    An answer in the format of severity-rubric.md (a FINDINGS line, or finding
    lines that carry answers) has each severity computed from the answers:
    severity_source "computed". An old-format answer (`R01 | major | …` and a
    TOTAL line) keeps the reviewer's labels: severity_source "reviewer". Either
    way the counts come from the finding lines, never from a number the
    reviewer wrote: FINDINGS <n> or TOTAL only says the answer is complete
    (FINDINGS above 0 needs at least one finding line), and findings_mismatch
    says when it disagrees with the lines. A finding
    that cannot be classified is "unclassified" and counted as medium.
    """
    lines = text.splitlines()
    rows, statuses = finding_rows(lines)
    marks = [int(m.group(1)) for m in map(FINDINGS_RE.match, lines) if m]
    totals = [dict(zip(COUNTED, map(int, m.groups()))) for m in map(TOTAL_RE.match, lines) if m]
    computed = bool(marks) or any(ANSWER_RE.match(part) for _, parts, _ in rows for part in parts)
    findings, summary = [], []
    ran, ran_none = parse_ran(lines)
    if computed:
        texts = []
        for fid, parts, _ in rows:
            location, answers, what = read_answers(parts)
            findings.append({"id": fid, "location": location, "answers": answers})
            texts.append(what)
        # A review that reported no command proves nothing: every proof=shown
        # is classified as proof=none, so no unproven major opens a fix round.
        classify_findings(findings, no_command=not ran)
        summary = [computed_summary(finding, what) for finding, what in zip(findings, texts)]
    else:
        for fid, parts, line in rows:
            finding, summary_line = reviewer_finding(fid, parts, line)
            findings.append(finding)
            summary.append(summary_line)
    counts = dict.fromkeys(("major", "medium", "minor", "pre_existing", "merged", "unclassified"), 0)
    for finding in findings:
        counts[finding["severity"].replace("-", "_")] += 1
        if finding["severity"] == "unclassified":
            counts["medium"] += 1
    claimed: object = None
    if marks:
        claimed = marks[-1]
        mismatch = claimed != len(findings)
    elif totals:
        claimed = totals[-1]
        mismatch = claimed != {key: counts[key] for key in COUNTED}
    else:
        claimed, mismatch = None, False
    # The last FINDINGS line decides, a TOTAL line only for the old format.
    # FINDINGS above 0 with no finding line the runner can read is not a clean
    # review: it is incomplete, like an answer without its closing line.
    complete = (marks[-1] == 0 or bool(rows)) if marks else bool(totals)
    review: dict[str, object] = {
        "severity_source": "computed" if computed else "reviewer",
        "complete": complete,
        "findings": findings, "counts": counts, "findings_mismatch": mismatch,
        "summary_lines": summary,
        "total_line": "TOTAL major={major} medium={medium} minor={minor}".format(**counts),
        "ran": ran, "ran_none": ran_none, "statuses": statuses,
    }
    if mismatch:
        review["findings_claimed"] = claimed
    return review

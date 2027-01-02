import re
from typing import TypedDict

# The last line of an old-format review, where the reviewer chose each severity.
TOTAL_RE = re.compile(r"^[ \t`*]*TOTAL major=(\d+) medium=(\d+) minor=(\d+)[ \t`*]*$")
# The last line of a review in the format of severity-rubric.md.
FINDINGS_RE = re.compile(r"^[ \t`*]*FINDINGS (\d+)[ \t`*]*$")
# A finding line, with leading markdown decoration tolerated as TOTAL_RE does:
# `F01 |`, `- F01 |`, `**F01** |`, `` `F01` | ``.
FINDING_LINE_RE = re.compile(r"^\W*([FR]\d+)[\s`*_]*\|(.*)$")
# A status of an earlier finding (`F04 | fixed | what shows it`), not a finding.
STATUS_RE = re.compile(
    r"^[\W_]*((?:(?:not|partially|still|already) )?(?:fixed|open|resolved|unresolved|addressed|unaddressed"
    r"|closed|verified|confirmed))[\W_]*$", re.IGNORECASE)
FINDING_ID_RE = re.compile(r"[FR]\d+")
# The line where the reviewer says what it ran, with the same tolerance for
# markdown decoration: `RAN | <command> | <result>`, or `RAN none | <why>`.
RAN_LINE_RE = re.compile(r"^\W*RAN[\s`*_]*(none)?[\s`*_]*\|(.*)$")

# severity-rubric.md, the file every review prompt ends with, as data. The
# reviewer never writes a severity: it answers six questions per finding and
# compute_severity applies this table. The document and this structure must
# say the same thing; tests/delegate-runner-severity.test.js reads the document
# and compares. To tune the rubric, change both.
ANOTHER_FINDING = "another finding"  # dup: the id of another finding of the review
A_QUOTE = "a quote"                  # card: a quote of the requirement not delivered
AGAINST_SOURCE = "against-source"    # card: the card contradicts the source it names


class SeverityRow(TypedDict, total=False):
    """One row of the table: the answers it matches, and what it gives."""
    when: dict[str, tuple[str, ...]]
    lowers: str
    result: str


class SeverityRubric(TypedDict):
    """The rubric as data: the allowed words, the kinds that take reach, the table."""
    answers: dict[str, tuple[str, ...]]
    reach_kinds: tuple[str, ...]
    table: tuple[SeverityRow, ...]


SEVERITY_RUBRIC: SeverityRubric = {
    # The allowed words of each answer, in the order the reviewer gives them.
    "answers": {
        "origin": ("diff", "base"),
        "dup": ("none", ANOTHER_FINDING),
        "card": ("none", AGAINST_SOURCE, A_QUOTE),
        "kind": ("access", "data", "behaviour", "test-void", "test-gap",
                 "doc-false", "doc-loose", "upkeep", "style"),
        "reach": ("none", "edge", "normal", "-"),
        "proof": ("shown", "none"),
    },
    # Only these kinds answer reach; every other kind answers "-".
    "reach_kinds": ("access", "data", "behaviour"),
    # The first row whose answers all match gives the result. The row with
    # "lowers" applies the rows below it and replaces that result when it is
    # the "lowers" value.
    "table": (
        {"when": {"origin": ("base",)}, "result": "pre-existing"},
        {"when": {"dup": (ANOTHER_FINDING,)}, "result": "merged"},
        {"when": {"card": (AGAINST_SOURCE,)}, "result": "medium"},
        {"when": {"proof": ("none",)}, "lowers": "major", "result": "medium"},
        {"when": {"card": (A_QUOTE,)}, "result": "major"},
        {"when": {"kind": ("access", "data"), "reach": ("normal", "edge")}, "result": "major"},
        {"when": {"kind": ("access", "data"), "reach": ("none",)}, "result": "medium"},
        {"when": {"kind": ("behaviour",), "reach": ("normal",)}, "result": "major"},
        {"when": {"kind": ("behaviour",), "reach": ("edge",)}, "result": "medium"},
        {"when": {"kind": ("behaviour",), "reach": ("none",)}, "result": "minor"},
        {"when": {"kind": ("test-void",)}, "result": "major"},
        {"when": {"kind": ("doc-false",)}, "result": "major"},
        {"when": {"kind": ("test-gap", "upkeep")}, "result": "medium"},
        {"when": {"kind": ("doc-loose", "style")}, "result": "minor"},
    ),
}
COUNTED = ("major", "medium", "minor")
ANSWER_RE = re.compile(r"^(" + "|".join(SEVERITY_RUBRIC["answers"]) + r")\s*=(.*)$", re.S)
QUOTE_MARKS = {'"': '"', "'": "'", "“": "”", "‘": "’", "«": "»", "`": "`"}

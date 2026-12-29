from pathlib import Path
from typing import TYPE_CHECKING, NamedTuple, Optional
import argparse
import re
import subprocess

from delegate_lib.core import (
    usage_error,
)

if TYPE_CHECKING:
    from delegate import severity_rubric_path


class DiffInput(NamedTuple):
    """The diff to attach: its git range and the pathspecs left out of it."""
    range: Optional[str] = None
    exclude: Optional[list] = None


def fenced(content):
    fence = "`" * max(3, 1 + max((len(run) for run in re.findall(r"`+", content)), default=0))
    return f"{fence}\n{content}" + ("" if content.endswith("\n") else "\n") + f"{fence}\n"


def read_attachment(filename):
    path = Path(filename)
    # The basename is interpolated into the prompt outside any fence. A newline
    # or other control character would inject prompt structure, so refuse it.
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in path.name):
        usage_error(f"attachment name contains control characters: {str(path)!r}")
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        usage_error(f"cannot attach {filename}: {exc}")


def diff_exclude_arg(text):
    """A pathspec for --diff-exclude: not empty and on one line."""
    if not text.strip() or any(ord(ch) < 32 or ord(ch) == 127 for ch in text):
        raise argparse.ArgumentTypeError("a pathspec on one line, such as package-lock.json or 'dist/*'")
    return text


def check_diff_range(diff_range):
    """Refuse a range git could read as an option, or that is not one."""
    if not re.fullmatch(r"[^.\s-][^\s]*\.{2,3}[^.\s-][^\s]*", diff_range) or diff_range.startswith("-"):
        usage_error("--diff-range must be <base>...<head> or <base>..<head>")


def compose_prompt(card, attachments, diff, cwd, before_diff=""):
    content = Path(card).read_text(encoding="utf-8")
    diff_range, diff_exclude = diff.range, diff.exclude
    if diff_range:
        # Standalone runs get the same placeholder substitution as pipeline.
        content = content.replace("{{DIFF_RANGE}}", diff_range)
    card_bytes = len(content.encode("utf-8"))
    attached, attached_bytes = [], 0
    for filename in attachments or []:
        path = Path(filename)
        attachment = read_attachment(filename)
        attached.append(path.name)
        attached_bytes += len(attachment.encode("utf-8"))
        content += f"\n## Attached: {path.name}\n" + fenced(attachment)
    if before_diff:
        # A review method sits after the attachments and before the diff; with
        # no diff it ends the card, where the checks section and the rubric
        # follow.
        content += "\n" + before_diff
    diff_bytes = 0
    diff_decoded_replaced = False
    failure = None
    if diff_range:
        check_diff_range(diff_range)
        # The whole tree (":/"), less each excluded pathspec, read from cwd.
        pathspecs = [":/", *(f":(exclude){p}" for p in diff_exclude)] if diff_exclude else []
        result = subprocess.run(["git", "-C", cwd, "diff", "--no-ext-diff", diff_range, "--", *pathspecs],
                                capture_output=True)
        if result.returncode:
            usage_error("cannot read --diff-range: " + result.stderr.decode("utf-8", errors="replace").strip())
        diff_bytes = len(result.stdout)
        try:
            diff = result.stdout.decode("utf-8")
        except UnicodeDecodeError:
            diff = result.stdout.decode("utf-8", errors="replace")
            diff_decoded_replaced = True
        if diff_decoded_replaced:
            content += ("\n> Note: the diff contains bytes that are not valid UTF-8; "
                        "they appear as U+FFFD in this prompt.\n")
        left_out = f" (left out: {', '.join(diff_exclude)})" if diff_exclude else ""
        content += f"\n## Diff {diff_range}{left_out}\n" + fenced(diff)
        if not diff_bytes:
            failure = "empty_diff"
    sizes = {"diff_bytes": diff_bytes, "diff_decoded_replaced": diff_decoded_replaced,
             "attached": attached, "attached_bytes": attached_bytes,
             "card_bytes": card_bytes, "prompt_bytes": len(content.encode("utf-8"))}
    if diff_range and diff_exclude:
        sizes["diff_excluded"] = list(diff_exclude)
    return content, sizes, failure


def read_severity_rubric():
    """The rubric every review prompt ends with; a review is refused without it."""
    path = severity_rubric_path()
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        usage_error(f"the severity rubric is missing: {path}; a review needs it beside "
                    "delegate.py (reinstall atomic-skills)")
    except (OSError, UnicodeError) as exc:
        usage_error(f"cannot read the severity rubric {path}: {exc}")
    if not text.strip():
        usage_error(f"the severity rubric is empty: {path}")
    return text if text.endswith("\n") else text + "\n"

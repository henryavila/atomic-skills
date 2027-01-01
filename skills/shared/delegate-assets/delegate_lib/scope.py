"""The files a card may touch, as the runner checks them after the commit.

A card's file rules are not trusted to the executor or the reviewer: the
runner reads the files the commits changed and compares each one with the
patterns the pipeline was given, using the same `fnmatch.fnmatchcase` matching
`workstream add --files` uses for collisions (`*` also matches `/`).
"""
import fnmatch

from delegate_lib.core import git_bytes


def split_patterns(values):
    """Each file pattern on its own: one value may hold several, with commas."""
    values = [values] if isinstance(values, str) else values or []
    return [part.strip() for value in values for part in str(value).split(",") if part.strip()]


def _matches(path, patterns):
    return any(fnmatch.fnmatchcase(path, pattern) for pattern in split_patterns(patterns))


def scope_violations(cwd, base, allowed, forbidden):
    """The changed files of `base..HEAD`, split by the card's patterns.

    `changed` is every path `git diff --name-only -z` prints, a deleted or renamed
    file counted by the path git prints; without `-z` git would quote a name
    with an accent, and no pattern would match it. `outside` lists the changed files no
    allowed pattern matches, and is empty when `allowed` is empty. `forbidden`
    lists the changed files a forbidden pattern matches. Both lists are sorted.
    """
    output = git_bytes(cwd, "diff", "--name-only", "-z", f"{base}..HEAD")
    changed = [name for name in output.decode("utf-8", errors="replace").split("\0") if name]
    outside = [] if not allowed else [path for path in changed if not _matches(path, allowed)]
    matched_forbidden = [path for path in changed if _matches(path, forbidden)]
    return {"changed": changed, "outside": sorted(outside), "forbidden": sorted(matched_forbidden)}


def scope_error(result):
    """The one-line reason a scope check ends a pipeline or a fix round."""
    parts = []
    for key, label in (("outside", "files outside the card"),
                       ("forbidden", "forbidden files changed")):
        names = result.get(key) or []
        if names:
            parts.append(f"{label}: " + ", ".join(names[:10]) + (", …" if len(names) > 10 else ""))
    return "; ".join(parts)

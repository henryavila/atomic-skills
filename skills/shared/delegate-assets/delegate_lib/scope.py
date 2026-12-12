"""The files a card may touch, as the runner checks them after the commit.

A card's file rules are not trusted to the executor or the reviewer: the
runner reads the files the commits changed and compares each one with the
patterns the pipeline was given, using the same `fnmatch.fnmatchcase` matching
`workstream add --files` uses for collisions (`*` also matches `/`).
"""
import fnmatch

from delegate_lib.core import git


def _matches(path, patterns):
    return any(fnmatch.fnmatchcase(path, str(pattern).strip())
               for pattern in patterns if str(pattern).strip())


def scope_violations(cwd, base, allowed, forbidden):
    """The changed files of `base..HEAD`, split by the card's patterns.

    `changed` is every path `git diff --name-only` prints, a deleted or renamed
    file counted by the path git prints. `outside` lists the changed files no
    allowed pattern matches, and is empty when `allowed` is empty. `forbidden`
    lists the changed files a forbidden pattern matches. Both lists are sorted.
    """
    output = git(cwd, "diff", "--name-only", f"{base}..HEAD")
    changed = [line for line in output.splitlines() if line]
    outside = [] if not allowed else [path for path in changed if not _matches(path, allowed)]
    matched_forbidden = [path for path in changed if _matches(path, forbidden)]
    return {"changed": changed, "outside": sorted(outside), "forbidden": sorted(matched_forbidden)}

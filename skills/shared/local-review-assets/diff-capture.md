# Argument & diff capture — review-code (lazy asset)

review-code reads this first (its Step 1). Execute it to find what is reviewed,
then return to the skill. The diff shape algorithm below is authoritative — do not
paraphrase or shortcut it.

**Outputs:**
- `DIFF_RANGE` — the committed range under review, or empty for uncommitted work.
- `DIFF_FILE` — only when `DIFF_RANGE` is empty: the file that holds the diff of the uncommitted work, captured once.
- `CAPTURED_FILES` — the modified-file list.
- `SCOPE` — set when {{ARG_VAR}} was a scope keyword (`wip` | `branch` | `all`) or empty.
- `DESTRUCTIVE` — the deterministic destructive-diff signal of the skill's Step 3.

## Argument & diff capture contract

Parse {{ARG_VAR}} BEFORE any prompt or diff command. Split it into
`git_ref` + optional flags. Tokens starting with `--` are flags; the value of a
space-form flag (`--reviewers 2`, `--review-route <profiles>`) is consumed with
it and never becomes `git_ref`:

| Flag | Effect |
|---|---|
| `--mode=delegate` | Accepted, no effect: it is the only mode. |
| `--reviewers=N` | Delegated review by N reviewers of different families (default 1). |
| `--review-route=<profiles>` | Delegated review with this review route instead of the configured one. |
| `--workstream=<id>` | The operator's yes is the route this workstream approved. |
| `--allow-dirty` | Include working-tree changes in the review of the ref that is checked out; refused for any other ref. |

`--mode=local`, `--mode=both` (and the older `codex`, `grok`, `claude`, `agy`, `both-*`, `external-both`) are refused, never mapped: say "review-code only delegates now; drop `--mode` (add `--reviewers 2` for two families)" and stop.
`--max-iterations` is refused too: say "there is one review and at most one fix; drop `--max-iterations`" and stop.

`git_ref` is every remaining non-flag token. It may be a git ref, a scope
keyword (`wip` | `branch` | `all`), or empty — keyword and empty forms are
handled by **Scope resolution** below, never by guessing a ref.

**Non-interactive abort.** Without a TTY, every interactive prompt in
this skill is unavailable — do NOT invoke {{ASK_USER_QUESTION_TOOL}} in
background. Abort instead when, non-interactively:
- `git_ref` is empty: "review-code invoked without TTY and without a
  ref/scope; pass a git ref or `wip`|`branch`|`all` explicitly."
- no `--workstream`: the reviewers need the operator's yes; print the
  `--show-route` table and stop.

### Scope resolution (run before ref validation)

If `git_ref` is a scope keyword or empty, resolve the review scope here
instead of validating a ref:

| Keyword | Scope | Capture command |
|---|---|---|
| `wip` | Uncommitted changes (staged + unstaged + untracked) | `git diff HEAD`; then for each untracked file (`??` in `git status --porcelain`) append `git diff --no-index /dev/null <file>` (`--no-index` exits 1 on differences — expected) |
| `branch` | Commits on HEAD vs the default base | `git diff $(git merge-base <base> HEAD)..HEAD` |
| `all` | Branch commits + uncommitted changes | `git diff $(git merge-base <base> HEAD)` — worktree vs merge-base; the single-ref form is intentional here |

`<base>`: the branch named by `git symbolic-ref refs/remotes/origin/HEAD`,
else `main`, else `master` (first that passes `git show-ref`). If no base
resolves or `git merge-base` returns nothing (detached/disjoint history),
`branch` and `all` are unavailable — say so instead of improvising.

**Empty `git_ref` (interactive picker):**

1. Detect what exists:
   - `git status --porcelain` → D = count of dirty + untracked files.
   - `git rev-list --count $(git merge-base <base> HEAD)..HEAD` → C =
     commits ahead of base.
2. Offer ONLY scopes that exist, via {{ASK_USER_QUESTION_TOOL}}
   ("What should be reviewed?"):
   - D > 0 → "Uncommitted changes (D files)" → `wip`
   - C > 0 → "Branch vs <base> (C commits)" → `branch`
   - C > 0 and D > 0 → "Everything since <base> (C commits + D files)" → `all`
3. D == 0 and C == 0: abort with "Nothing to review: working tree clean
   and no commits ahead of <base>. Pass an explicit git ref."
4. No TTY: non-interactive abort above — never guess a scope.

With `SCOPE` resolved: skip ref-validation steps 1-3 and 5 (the capture
command comes from the table above); apply step 4 (dirty-tree policy —
scope-aware) and steps 6-8 unchanged.

### Ref validation

1. **Detect ref shape (test in order, triple-dot FIRST):**
   - If `git_ref` contains `...` (triple-dot): RANGE; separator = `...`.
   - Else if `git_ref` contains `..` (double-dot): RANGE; separator = `..`.
   - Else: SINGLE ref.

   Triple-dot detection MUST come first. If you test `..` first and use
   it as the split separator, `'main...HEAD'.split('..')` returns
   `['main', '.HEAD']` (with a leftover dot). Order matters.

2. **Validate:**
   - SINGLE: {{BASH_TOOL}}: `git rev-parse --verify <git_ref>` exits 0.
   - RANGE: split on the DETECTED separator (do NOT split on `..` when
     the separator was `...`). Validate each non-empty endpoint with
     `git rev-parse --verify <endpoint>`. Empty endpoint (e.g. `..HEAD`
     or `HEAD..`) is shorthand for `HEAD` — valid.

   Why conditional: `git rev-parse --verify` rejects revision-range
   syntax — passing `main..HEAD` raw fails even when both endpoints
   exist.

3. **For SINGLE, distinguish COMMIT vs BRANCH (deterministic):**
   - If `git show-ref --verify --quiet refs/heads/<git_ref>` exits 0 → SINGLE BRANCH.
   - Else if `git show-ref --verify --quiet refs/remotes/<git_ref>` exits 0 → SINGLE BRANCH (remote-tracking).
   - Else if `git cat-file -t <git_ref>` outputs `commit` → SINGLE COMMIT.
   - Else if `git cat-file -t <git_ref>` outputs `tag` → resolve via `git rev-parse <git_ref>^{commit}` and treat as SINGLE COMMIT.
   - Else abort: "Cannot classify `<git_ref>` as branch or commit; refusing to guess."
   - **Ambiguity rule:** if `git_ref` matches BOTH a local branch and a commit SHA (rare), prefer BRANCH and warn the user. Surface in the ask-the-user-for-base prompt (step 5).

4. **Dirty-tree policy** (scope-aware):
   - `SCOPE ∈ {wip, all}`: the working tree IS the review subject.
   - Committed subject (`branch`, explicit ref/range) with a dirty tree: go on
     and ask nothing. The runner reads the tip of the range in a temporary
     checkout, so the edits neither reach the reviewer nor shift its `file:line`.
     Tell the user in one line that the uncommitted changes are not reviewed.
   - With `--allow-dirty`: the working tree is part of the subject, and it belongs
     to `HEAD`. Let `<tip>` be the commit, the branch, or the right side of the
     range (`HEAD` for `branch`). When `git rev-parse "<tip>^{commit}"` is not the commit of `HEAD`,
     refuse: say "`--allow-dirty` reviews the working tree, which belongs to
     HEAD, not to `<git_ref>`; check it out or drop the flag" and stop. Otherwise capture
     `git diff <start>`, where `<start>` is the left side of the `DIFF_RANGE` of
     step 6 (for a `...` range, `git merge-base` of its two sides).

5. **Pick the right diff command per shape** (`git diff <ref>` is NOT uniform):
   - **SINGLE COMMIT:** `git show --format= --patch <git_ref>` (equivalent: `git diff <git_ref>^!`) — patch of THAT commit alone.
   - **SINGLE BRANCH:** use {{ASK_USER_QUESTION_TOOL}} to ask **"Which base should we diff `<git_ref>` against?"** with options derived from `git symbolic-ref refs/remotes/origin/HEAD` (default branch) and `main` / `master` if they exist (dedupe). Once base is chosen, run `git diff $(git merge-base <base> <git_ref>)..<git_ref>`. DO NOT use `HEAD` as one side: when the user is checked out on the branch being reviewed (`HEAD` resolves to the branch tip), `merge-base <branch> HEAD == <branch>` and the diff is empty. If `git merge-base` returns nothing (disjoint history), abort and re-ask.
   - **RANGE:** `git diff <git_ref>` — already correct.
   - **NEVER use `git diff <single-ref>` raw for ref shapes:** it diffs
     the WORKTREE against the ref, leaking unrelated local edits into the
     review. The one sanctioned use is scope `all`, where the worktree IS
     the review subject (see Scope resolution).

6. **Set the input of the review, once.**
   - Committed subject → `DIFF_RANGE`: `<git_ref>^..<git_ref>` for a single
     commit, `<merge-base>..<git_ref>` for a branch, `<git_ref>` for a range. The
     runner reads the diff itself.
   - Uncommitted work (`wip`, `all`, `--allow-dirty`) → leave `DIFF_RANGE` empty
     and write the output of the scope-table command (of step 4 for `--allow-dirty`) to
     `DIFF_FILE="$(mktemp "$TMPDIR/review-code.XXXXXX")"` (plain `mktemp` when
     `TMPDIR` is unset). Delete the file when the review ends.

7. {{BASH_TOOL}}: `git diff --name-only` using the same shape-specific
   (or scope) command → list of modified files (`CAPTURED_FILES`); for
   `wip`/`all`, append untracked file names from `git status --porcelain`.
   If empty: abort with "No changes in ref".

8. {{BASH_TOOL}}: pipe the diff (`git diff "$DIFF_RANGE"`, or `DIFF_FILE`) to `wc -c`. If > 50000 bytes: use
   {{ASK_USER_QUESTION_TOOL}} to ask **"Diff is N bytes (large). Continue
   review or abort?"** with options `Continue` / `Abort`.

## Destructive-diff signal

A predominantly **destructive** diff — a delete/drop/mass-delete — is the
diff class where a review most often false-greens: the cost of a missed
regression is high, and the bug is an *absence*. Compute this signal from the same
diff; it is deterministic, not a judgement call:

`DESTRUCTIVE` is true when **any** of these holds over the captured range:
- a whole source/class/model file is **deleted** (`git diff --diff-filter=D
  --name-only <range>` is non-empty for a non-test, non-doc file), OR
- the diff contains a schema/data drop token — `DROP TABLE`, `DROP COLUMN`,
  `dropColumn`, `dropIfExists`, `Schema::drop`, `->drop(`, `DELETE FROM`,
  `TRUNCATE`, `->truncate(`, `rm -rf`, or a migration whose net effect is a
  removal, OR
- removal-shaped churn: deleted lines dominate (deletions ≥ 3× additions)
  AND ≥ 50 lines are removed.

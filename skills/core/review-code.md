Perform an adversarial review of the code changes at {{ARG_VAR}}
(a git ref — branch, single commit, or commit range — or a scope
keyword: `wip`, `branch`, `all`; empty → interactive scope picker)
looking for logic bugs, race conditions, error handling gaps,
schema/migration inconsistencies, and missing tests. The review has one path:
reviewers of other model families, chosen by the review route of the `delegate`
skill's runner, read the diff; you verify what they found; confirmed majors
become one fix. Family rule, quota, cooling and the severity rubric come from
`delegate.py review`, never from this skill.

## Iron Law

NO APPROVAL WITHOUT EVIDENCE.
- Every finding is a rubric line with `file:line` and its answers; the runner computes the severity. A finding the runner left `unclassified` is verified by hand before it counts.
- A finding counts as real only after you opened the cited `file:line`.

NO INTENT IN THE BRIEFING.
Intent narrative poisons reviewers by up to -93pp detection rate
([arXiv 2603.18740](https://arxiv.org/abs/2603.18740)). The reviewer gets only
the runner's review card, the diff and the rubric. Pass nothing else to
`delegate.py review`: no notes, no commit messages, no user request.

THE REVIEW CHANGES NO CODE.
You do not review the diff yourself in place of a reviewer, and you do not edit
the product code while you triage. A fix is a card of its own (Step 5).

## Step 1 — Argument and diff capture

{{READ_TOOL}} `skills/shared/local-review-assets/diff-capture.md` and execute it.
It parses {{ARG_VAR}} (flags + `git_ref` / scope keyword), refuses the removed
modes, resolves the scope, validates the ref shape and sets `DIFF_RANGE` (a
committed range) or `DIFF_FILE` (uncommitted work, captured once), plus
`CAPTURED_FILES` and the deterministic `DESTRUCTIVE` signal.

## Step 2 — Surface-review dedup (`review-dedup`, fail-para-RE-revisar)

Consult the **surface-review ledger** so the same surface is not reviewed twice by
the same reviewer under parallel worktrees. The ledger is the pure module
`scripts/review-ledger.js` over `.atomic-skills/status/last-review.json`; this
skill NEVER re-implements the match logic, it defers to that module.

1. **Fingerprint the surface** from `DIFF_RANGE`:
   - `commitSha` = the tip SHA of the range (`git rev-parse <tip>`). Uncommitted
     work has no commit: leave it empty, which forces a review, never a skip.
   - `patchId` = `git diff <range> | git patch-id --stable | awk '{print $1}'`
     (stable under squash/rebase — the SHA may be rewritten, the patch-id holds).
2. **Skip with POSITIVE proof only.** For each reviewer that would run (Step 3),
   call `alreadyReviewed(content, { commitSha, patchId }, mode)` with `mode` =
   `delegate:<reviewer profile>`. When it is **true** for every one of them,
   announce `review-dedup: skipped — surface already reviewed by <profiles>
   (<commitSha|patchId>).` and END. Old `local` records stay readable; they never
   skip a delegated review.
3. **Fail-para-RE-revisar.** A pointer / absent / malformed `last-review.json` is
   read by the module as "nothing reviewed", so the review RUNS.
4. **Record after a verdict** with
   `recordReview(content, { commitSha, patchId, mode, reviewedAt, reviewFile })` —
   append-only, one record per reviewer per surface. **Do NOT unilaterally flip a
   project's `last-review.json` format:** where a project keeps the legacy
   single-pointer shape, the write-back waits until that project migrates it
   (`recordReview` on a legacy pointer starts a fresh ledger).

## Step 3 — Reviewers and the yes

`AUTHOR_FAMILY` is the family of the model that wrote the diff — yours when you
wrote it (`anthropic` for Claude, `openai` for Codex, `gemini` for Gemini). The
runner skips its reviewers.

Run the command of Step 4 with `--show-route` in place of `--confirmed`
(inside a workstream, `--workstream <id> --show-route`): it launches nothing and prints the reviewers that would run (profile, family, model,
usable now) and the ones left out (author family, cooling, not offered). Then:

- **Inside a workstream** (`--workstream <id>`): the operator already said yes to
  the route with `workstream approve`. Ask nothing. When `approval.covered` is
  false, show `approval.reason` and stop: the operator approves a route first.
- **Outside one:** show the reviewers as one table and ask
  {{ASK_USER_QUESTION_TOOL}} `approve / edit / cancel`. Never run without an
  explicit yes in this conversation. A cheap reviewer (`claude-review`,
  `claude-haiku-review`) needs its own yes (`--allow-claude-review` or
  `--cheap-review-grant <scope>`).

The default is one reviewer; `--reviewers=N` asks for N of different families.
When `DESTRUCTIVE` is true, say so and suggest `--reviewers 2`: a diff that
deletes or drops hides its bug in what is no longer there.

## Step 4 — Run and read the outcome

```bash
python3 {{ASSETS_PATH}}/delegate.py review --kind code --id <short-id> --cwd "$(git rev-parse --show-toplevel)" \
  (--diff-range "$DIFF_RANGE" | --artifact "$DIFF_FILE") \
  --author-family "$AUTHOR_FAMILY" [--reviewers N] [--review-route <profiles>] \
  (--workstream <id> | --confirmed)
```

It prints one JSON object, also appended to the delegate audit log. Run it in the
background when the host can wake you at its end. A committed range is read at its
tip: when the checkout is on another commit or has edits, the runner reviews a
temporary checkout (`isolated: true`) and never touches your files.

- exit 0, `outcome: reviewed` → `review_file` holds every reviewer's findings
  merged (a repeated `file:line` once) and `counts` the computed severities.
  `error` is set when fewer than N reviewers could run: say so.
- exit 1, `review_pending` → every reviewer is out of quota: report `error` and
  stop; the user re-runs later. `no_reviewer` or `empty_diff` → report `error`
  and stop. Never fall back to a reviewer of `AUTHOR_FAMILY`.
- exit 2 → the runner refused the input or a reviewer before launching: report
  its message word for word.

## Step 5 — Triage, then at most one fix

1. **Triage.** For each line `F<nn> | file:line | … | <what> | <proof>` in
   `review_file`, majors first: {{READ_TOOL}} the cited `file:line`, {{GREP_TOOL}}
   its callers, and classify it as real, false positive (with the reason) or
   already handled. Change nothing.
2. **Record.** Real mediums and minors are recorded, not fixed here. Inside a
   workstream every finding is a loose end until someone closes it.
3. **Fix the confirmed majors, once.** No confirmed major → go to Step 6.
   - Uncommitted work must be committed by its author before the fix: a fix card
     starts from a commit.
   - Write ONE `fix` card with the confirmed majors (`file:line`, what is wrong,
     the test that must fail first) and run it through `atomic-skills:delegate`.
     When the operator's standing instructions name the orchestrator as the
     implementer, write the fix yourself from that same card.
   - Run the host gate yourself. The implementer's report is a claim.
   - Review the fix commits only, once: Step 4 with their range and the family
     that wrote them. A `pipeline` run already did this review; do not repeat it.
   - What is still open after that review is recorded and shown to the user. There
     is no second round.

The fix is bound by `docs/kb/code-quality-gates.md`: **G1** read-before-claim,
**G2** no soft language in fix descriptions and commit messages, **G3** a test
that fails without the fix, **G4** fixtures sampled from a real source, **G7** no
new helper below three sites.

## Step 6 — Persist and close

`mkdir -p .atomic-skills/reviews/` and save
`.atomic-skills/reviews/<YYYY-MM-DD-HHMM>-<ref-slug>.md` with the JSON result
(reviewers, counts, skipped), the findings, the triage and, when there was a fix,
its card, commits, gate and follow-up review, ending with:

```
## Self-review against code-quality gates
- G1 read-before-claim: source lines read for each finding and each fix / N/A.
- G2 soft-language: scanned fix descriptions; 0 occurrences (or list with rewrites).
- G3 anti-tautology: for each new test assertion, the mutation that breaks it / N/A.
- G4 fixture realism: for each new fixture, the real source it was sampled from / N/A.
- G7 anti-premature-abstraction: no new helper unless 3+ sites required it / N/A.
```

Then present:

```markdown
### Analysis Summary

**Ref/scope:** {{ARG_VAR}} (or the resolved scope when the picker ran)
**Reviewers:** <profiles from the JSON `reviewers`>
**Skipped:** <author family / cooling / not offered> (when any)
**Files reviewed:** [N]
**Counts:** major: X, medium: Y, minor: Z, pre-existing: W

| # | Finding | Severity | Reviewer | File:line | Triage | Action |
|---|---------|----------|----------|-----------|--------|--------|
| 1 | <summary> | major | codex-review | src/bar.ts:88 | real | fixed in <commit> |
| 2 | <summary> | medium | codex-review | src/foo.ts:42 | real | recorded |

**Review saved at:** `.atomic-skills/reviews/<file>.md`
**Final status:** Code approved / with caveats / Escalated to user
```

## Severity → Action

The severities are the runner's:

- **major:** confirmed → fixed before merge, through the one fix card.
- **medium**, **minor:** recorded, for one cleanup later.
- **pre-existing:** was there before the diff; recorded, not part of the fix.

## Red Flags

- "This finding seems ok, I don't need to open the file"
- "This finding is a one-line fix, I'll just apply it while I triage"
- "One more review round and it will be clean" (one review, one fix, one follow-up)
- "I'll add context to help the reviewer" (intent leakage)
- "Every other reviewer is out of quota, I'll review it with my own family" (the runner refuses; report `review_pending`)
- "I'll call the reviewer's CLI myself, it's faster than the runner" (no family rule, no quota, no log)
- "The approval does not name this reviewer, but the user would say yes" (the runner refuses; they approve a route)
- "The implementer says the tests pass" (run the gate)

If you thought any of the above: STOP. Go back to the step you were skipping.

## Rationalization

| Temptation | Reality |
|------------|---------|
| "Looks fine" | Prove with `file:line` or it's not verification |
| "No findings, so the diff is perfect" | Say who reviewed and what they ran; a clean review is one reviewer's answer |
| "I already know what the code does, I can review it" | That knowledge is the contamination — a reviewer of another family derives intent from the code |
| "The import probably resolves" | Sensible names are how bugs hide. Run {{GREP_TOOL}} to confirm |
| "The mediums are quick, I'll fix them too" | They widen the diff nobody reviewed. Record them |

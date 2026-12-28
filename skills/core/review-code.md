Perform an adversarial analysis of the code changes at {{ARG_VAR}}
(a git ref — branch, single commit, or commit range — or a scope
keyword: `wip`, `branch`, `all`; empty → interactive scope picker)
looking for logic bugs, race conditions, error handling gaps,
schema/migration inconsistencies, and missing tests. Step 0 picks a mode:
`local` (a clean-context agent of the host), `delegate` (reviewers of other
model families, chosen by the review route of the `delegate` skill's runner),
or `both` (local, then delegate). The delegated review is the same mechanism a
`delegate` pipeline uses: family rule, quota, cooling and the severity rubric
come from `delegate.py review`, never from this skill.

## Iron Law

NO APPROVAL WITHOUT EVIDENCE.
- Local mode: each finding MUST cite `file:line`. Bug claims without `file:line` are rejected.
- Delegated mode: every finding is a rubric line with `file:line` and its answers; the runner computes the severity. A finding the runner left `unclassified` is verified by hand before it counts.

NO INTENT IN THE BRIEFING (local + delegated).
Intent narrative poisons reviewers by up to -93pp detection rate
([arXiv 2603.18740](https://arxiv.org/abs/2603.18740)).
- **Local review** runs in a separate agent with clean context via
  {{INVESTIGATOR_TOOL}}. The agent receives only the diff and file list —
  no conversation history, no commit messages, no user intent.
- **Delegated review** sends only the runner's review card, the diff and the
  rubric. Pass nothing else to `delegate.py review`: no notes, no
  attachments with intent.
- **Both:** neither reviewer sees the other's findings. Never attach local
  findings, fix descriptions or iteration counts to the delegated review.

## Mindset

Read the diff as if the author were wrong. Your role is to find bugs,
not to confirm the change is clean. If you finish without findings, it's
more likely you missed something than the diff being perfect — re-read
the checklist and force a second pass.

## Argument & diff capture

Before Step 0, {{READ_TOOL}} `skills/shared/local-review-assets/diff-capture.md`
and execute it. It parses {{ARG_VAR}} (flags + `git_ref` / scope keyword),
resolves the scope, validates the ref shape, applies the dirty-tree policy, and
materializes `CAPTURED_DIFF` + `CAPTURED_FILES` ONCE — plus `SCOPE`, the
{{GIT_REF}} label, and the deterministic `DESTRUCTIVE` signal. Step 0 and both
review phases consume those outputs; never re-run `git diff`.

## Step 0 — Pick review mode

Skip the picker if `--mode=` was supplied (accepted values: `local|delegate|both`).
The removed modes `codex`, `grok`, `claude`, `agy`, `both-*` and `external-both`
are refused: say "the review envelope was replaced by the delegate; use
`--mode=delegate` (add `--reviewers 2` for two families)" and stop.

Otherwise ask with {{ASK_USER_QUESTION_TOOL}}: **Both** (default), **Delegate**,
**Local**. When `DESTRUCTIVE` is true, prepend: *"⚠ This diff is predominantly
destructive (deletes/drops). A same-model local-only pass frequently misses
orphaned-data / dangling-reference regressions — a delegated reviewer is
strongly advised."* Without a TTY and without `--mode=`, abort as
diff-capture.md says.

Why {{ASK_USER_QUESTION_TOOL}}: the template var resolves per IDE (Claude native multi-choice; other hosts get a descriptive string). Hardcoding a host-specific tool name breaks other IDEs.

---

## Step 0.5 — Surface-review dedup (`review-dedup`, fail-para-RE-revisar)

Before running a pass, consult the **surface-review ledger** so the same surface is
not re-reviewed in the same mode under parallel worktrees. The ledger is the pure
module `scripts/review-ledger.js` (F7/T-001) over
`.atomic-skills/status/last-review.json`; this skill NEVER re-implements the
match logic, it defers to that module.

1. **Fingerprint the surface** from the captured range (deterministic, from Step 6):
   - `commitSha` = the tip SHA of the reviewed range (e.g. `git rev-parse <git_ref>`
     for a ref/range; for `wip`/`all` the working tree has no commit → leave empty,
     which forces RE-review, never a skip).
   - `patchId` = `git diff <range> | git patch-id --stable | awk '{print $1}'`
     (stable under squash/rebase — the SHA may be rewritten, the patch-id holds).
2. **Per-mode skip with POSITIVE proof only.** For EACH pass about to run
   (`local` and/or `delegate:<reviewer profile>`), read the ledger content
   from `.atomic-skills/status/last-review.json` and call
   `alreadyReviewed(content, { commitSha, patchId }, mode)`. If it returns **true**,
   SKIP that pass and announce: `review-dedup: <mode> pass skipped — surface
   already reviewed (<commitSha|patchId>).` The dedup is **per mode**: a
   `local` hit does NOT skip a delegated pass and vice-versa. In `both`, evaluate
   local and delegated independently; if every scheduled pass is already-reviewed,
   report up-to-date and END.
3. **Fail-para-RE-revisar.** Skip ONLY on a positive `alreadyReviewed`. A pointer /
   absent / malformed `last-review.json` is read by the module as "nothing reviewed"
   (it returns false), so the pass RUNS — indeterminacy never skips a review.
4. **Record after a pass completes** (a verdict was produced): append a ledger record
   with `recordReview(content, { commitSha, patchId, mode, reviewedAt, reviewFile })` —
   append-only (prior lines preserved → `merge=union`-safe per F5), one record per mode
   per surface, never overwriting earlier entries. The persisted review file (Step
   "Persist") supplies `reviewFile`. **Do NOT unilaterally flip a project's
   `last-review.json` format:** where a project still keeps the legacy single-pointer
   shape, the record-back-write waits until that project migrates the pointer.
   Until then the skip-read above is the only active dedup effect (safe, since a
   pointer reads as "nothing reviewed"). `recordReview` on a legacy pointer starts
   a fresh ledger, so the flip happens the first time the write-back is enabled.

This dedup is the code review ledger (`review-code` local + delegated reviewers).

---


---

## Flow per mode

### Flow A — local (`mode == local`)

Argument & diff capture → Step 0 → Prepare briefing → spawn **Local review agent**
(below) → receive findings → **Triage + fix** (below). END.

### Flow B — delegate (`mode == delegate`)

Argument & diff capture → Step 0 → **Delegated review** (below) → **Triage + fix**
of its findings. END.

### Flow C — both (`mode == both`)

1. **LOCAL PHASE** — Flow A on `CAPTURED_DIFF`. Track fix descriptions for the
   review file only, never for the delegated review.
2. **DELEGATED PHASE** — Delegated review on the SAME `CAPTURED_DIFF`.
   **Invariant:** the reviewed material is byte-identical across phases. If local
   fixes mutated the tree, `git stash` before the delegated review and
   `git stash pop` after it; the runner refuses a reviewer that changes the tree.

END.

---

## Local review agent (modes: local, both)

The local review runs in a **separate agent with clean context** to
prevent intent leakage from the conversation. The operator prepares a
sealed briefing; the agent reviews and returns findings; the operator
triages and applies fixes.

**Rationale:** reviewing in the same context window that discussed the
change causes confirmation bias — the reviewer "knows" what the code
should do and validates intent instead of verifying behavior. A clean
context forces the reviewer to derive intent from the code itself.

### Step 1 — Prepare briefing (operator)

1. {{READ_TOOL}} `skills/shared/local-review-assets/briefing-template.txt`.
2. {{READ_TOOL}} `skills/shared/local-review-assets/anti-framing-directive.txt`.
3. Substitute placeholders in the template:
   - `{{ANTI_FRAMING_DIRECTIVE}}` ← contents of anti-framing-directive.txt
   - `{{GIT_REF}}` ← the git ref being reviewed (for keyword scopes, the
     neutral label from Scope resolution)
   - `{{CAPTURED_FILES_LIST}}` ← newline-separated list from `CAPTURED_FILES`
   - `{{DIFF}}` ← `CAPTURED_DIFF`
4. The substituted briefing is the agent's prompt. It contains NO
   conversation context, NO commit messages, NO user intent.

### Step 2 — Spawn review agent

Invoke {{INVESTIGATOR_TOOL}} with:
- **description:** `Adversarial code review of <git_ref>`
- **prompt:** the substituted briefing from Step 1

The agent operates in a clean context: no conversation history, no
knowledge of why the change was made, no prior findings. It reads files
and greps callers using its own tools.

**Fallback:** if {{INVESTIGATOR_TOOL}} is unavailable (IDE does not
support agent spawning), run the checklist inline in the current context.
Log a warning: "Local review running in shared context — isolation
degraded." Apply the checklist items from the briefing template directly.

### Step 3 — Triage + fix (operator)

Parse the agent's output. For each finding:

1. **Verify** — {{READ_TOOL}} the cited `file:line`. Confirm the finding
   is real, not a hallucination or stale reference.
2. **Classify** — real bug / false positive / already handled.
3. **Act:**
   - Real bug with obvious fix → apply via {{REPLACE_TOOL}}.
   - Ambiguous finding → present to user: `apply / edit / skip`.
   - False positive → record as dismissed with reason.

**Verification loop (max `--max-iterations`, default 3):**
- After applying fixes: {{READ_TOOL}} each modified file from the beginning.
- Verify fixes did not introduce new problems and no finding was missed.
- If new bugs found: fix and loop.
- If clean: loop ends.
- **Convergence rule (plateau detection):** after each iteration, count remaining CRITICAL + MAJOR findings. If the count did NOT decrease compared to the previous iteration (plateau or increase), STOP immediately and escalate to the user: "Findings plateaued at N CRITICAL + M MAJOR after K iterations. Fix-review loop is not converging — manual review needed." Do NOT continue looping when findings are not converging — additional iterations produce churn without progress.
- If `--max-iterations` reached and still problems: STOP and escalate.

---

---

## Delegated review (modes: delegate, both)

The runner is `python3 {{ASSETS_PATH}}/delegate.py`. Its rules (family, quota,
cheap reviewer, the operator's yes) are the `delegate` skill's; do not restate
or bend them here.

1. **Author family.** `AUTHOR_FAMILY` is the family of the model that wrote the
   diff — yours when you wrote it (`anthropic` for Claude, `openai` for Codex,
   `gemini` for Gemini). Its reviewers are skipped by the runner.
2. **Reviewer table + yes.** Run the command of step 4 with `--show-route` in place
   of `--confirmed`: it launches nothing and prints the reviewers that would run
   (profile, family, model, usable now) and the ones left out (author family,
   cooling, not offered). Show them as one table. Default is one
   reviewer (`--reviewers 1`); `--reviewers=N` from the arguments asks for N
   families. Ask {{ASK_USER_QUESTION_TOOL}} `approve / edit / cancel`. Never run
   without an explicit yes in this conversation. A cheap reviewer
   (`claude-review`, `claude-haiku-review`) needs its own yes
   (`--allow-claude-review` or `--cheap-review-grant <scope>`).
3. **Input.** `DIFF_RANGE` set (diff-capture.md) → `--diff-range "$DIFF_RANGE"`.
   `DIFF_RANGE` empty (working-tree changes): write `CAPTURED_DIFF` to
   `/tmp/review-code-<ts>.diff` and pass `--artifact <that file>`.
4. **Run.**
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py review --kind code --id <short-id> --cwd "$(git rev-parse --show-toplevel)" \
     (--diff-range "$DIFF_RANGE" | --artifact /tmp/review-code-<ts>.diff) \
     --author-family "$AUTHOR_FAMILY" [--reviewers N] [--review-route <profiles>] --confirmed
   ```
   It prints one JSON object (also appended to the delegate audit log).
5. **Read the outcome.**
   - exit 0, `outcome: reviewed` → `review_file` holds every reviewer's findings
     merged (a repeated `file:line` once) and `counts` the computed severities.
     `error` is set when fewer than N reviewers could run: say so.
   - exit 1, `review_pending` → every reviewer is out of quota: report `error`
     and stop; the user re-runs later. `no_reviewer` or `empty_diff` → report
     `error` and stop. Never fall back to a reviewer of `AUTHOR_FAMILY`.
   - exit 2 → the runner refused the input or a reviewer before launching:
     report its message word for word.
6. **Triage.** For each line `F<nn> | file:line | … | <what> | <proof>` in
   `review_file`: verify `file:line` with {{READ_TOOL}}, classify (real / false
   positive / already handled) and act as in **Step 3 — Triage + fix** above.
   Majors first. Then suggest the user run the tests.
7. **Persist.** `mkdir -p .atomic-skills/reviews/` and save
   `.atomic-skills/reviews/<YYYY-MM-DD-HHMM>-<ref-slug>.md` with the JSON
   result (reviewers, counts, skipped), the findings and the triage.

## Severity → Action

- **Blocker / critical:** breaks prod / data loss / security breach / bug hitting users in normal use — MUST be fixed before merge.
- **Major:** real bug with workaround — fix if possible.
- **Minor:** small issue; rare edge case — record, no required action.

## Code-quality gates (review lens)

When triaging findings and applying fixes, the code you write is bound by `docs/kb/code-quality-gates.md` — apply **G1** (read-before-claim), **G2** (soft-language ban in fix descriptions/commit messages), **G3** (anti-tautology in tests), **G4** (fixture realism, 60-second sample rule), and **G7** (premature-abstraction ban; three-site floor). See the KB for the definitions + good/bad examples; the self-review block below is where they shape the review output.

## Self-review against gates

Before reporting the review as complete, append a `## Self-review against
code-quality gates` block:

```
- G1 read-before-claim: for each fix, pasted source lines before/after the edit / N/A.
- G2 soft-language: scanned fix descriptions for ban list; 0 occurrences (or list with rewrites).
- G3 anti-tautology: for each new test assertion, named the mutation that breaks it.
- G4 fixture realism: for each new fixture, cited the real source it was sampled from / N/A.
- G7 anti-premature-abstraction: no new helper introduced unless 3+ sites required it.
```

In any mode with a delegated leg (`delegate`/`both`), the block goes into the
review file under `.atomic-skills/reviews/<…>.md` under "Fixes applied in this
session". Silent skipping is forbidden.

## Red Flags

- "This finding seems ok, I don't need to cite file:line"
- "The diff is clear, I don't need to verify callers"
- "I've already read the diff mentally, I don't need to use {{READ_TOOL}}"
- "This bug is minor, I can ignore it"
- "I finished without finding anything — the diff is perfect"
- "I'll skip the reread, my corrections are right"
- "I'll skip callers, just the diff is enough"
- "The migration is reversible, I don't need to check"
- "I'll re-run `git diff` for the delegated review — close enough" (both — breaks the byte-identical invariant)
- "I'll attach the local findings to the delegated review — the reviewer deserves context" (both)
- "I'll run the local review in my current context — spawning an agent is overkill" (breaks sealed envelope)
- "I'll include a summary of the user's request in the agent briefing — it needs context" (intent leakage into local review)
- "I'll add architectural context to help the delegated reviewer"
- "Every other reviewer is out of quota, I'll review it with my own family" (the runner refuses; report `review_pending`)
- "I'll call the reviewer's CLI myself, it's faster than the runner" (no family rule, no quota, no log)

If you thought any of the above: STOP. Go back to the step you were skipping.

## Rationalization

| Temptation | Reality |
|------------|---------|
| "Looks fine" | Prove with `file:line` or it's not verification |
| "I've already verified mentally" | Mental verification doesn't count — execute {{READ_TOOL}} |
| "This item doesn't apply" | Record explicitly as N/A with justification |
| "The diff is small, it doesn't need all this" | Small diffs hide simple bugs in obvious places |
| "It's already 3 iterations, I'll approve" | If there are still problems, escalate — don't approve with defects |
| "The import probably resolves" | Sensible names are how bugs hide. Run {{GREP_TOOL}} to confirm |
| "I already know what the code does, reviewing in a fresh context is wasteful" | That knowledge IS the contamination — the agent must derive intent from code, not from you |
| "The reviewer will figure it out from context" | Review card + diff + rubric: facts only |
| "The local pass already found everything, the delegated one is a formality" (both) | Empirically family-different reviewers catch disjoint findings — see [arXiv 2603.12123](https://arxiv.org/abs/2603.12123) |

## Closing

Present the summary in this format. Sections marked `(local/both)` only
appear when a local leg ran; `(delegated)` when the runner reviewed.

```markdown
### Analysis Summary

**Ref/scope:** {{ARG_VAR}} (or the resolved scope when the picker ran)
**Mode:** local | delegate | both
**Reviewers:** <profiles from the JSON `reviewers`> (delegated) | local
**Skipped:** <author family / cooling / not offered> (delegated, when any)
**Files reviewed:** [N]
**Passes (local):** [N] (local/both only)
**Counts (local):** blocker: X, critical: Y, major: Z, minor: W (local/both only)
**Counts (delegated):** major: X, medium: Y, minor: Z, pre-existing: W (delegated only)

| # | Finding | Severity | Reviewer | File:line | Action |
|---|---------|----------|----------|-----------|--------|
| 1 | <summary> | critical | local | src/foo.ts:42 | applied |
| 2 | <summary> | major | codex-review | src/bar.ts:88 | applied |

**Review saved at:** `.atomic-skills/reviews/<file>.md` (delegated)
**Final status:** Code approved / with caveats / Escalated to user
**Suggestion:** run `npm test` if fixes were applied.
```

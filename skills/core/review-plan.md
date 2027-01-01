Perform an adversarial review of the plan {{ARG_VAR}} looking for
internal errors, gaps, and inconsistencies. There are two modes: the delegated
review (default), where reviewers of other model families, chosen by the review
route of the `delegate` skill's runner, read the plan, its source artifacts and
its initiatives; and `ground-truth` (plan↔code premises + silent-code impacts),
which is code-tree scoped. Family rule, quota, cooling and the severity rubric
come from `delegate.py review`, never from this skill.

## Iron Law

NO APPROVAL WITHOUT EVIDENCE.
- Every finding of a delegated review is a rubric line with `file:line` and its answers; the runner computes the severity. In `ground-truth` no runner runs: you classify by `ground-truth-review.md`, with the plan line and the code evidence. A finding the runner left `unclassified` is verified by hand before it counts.
- A finding counts as real only after you opened the cited plan line, and the line of the source or initiative it names.

NO INTENT IN THE DELEGATED REVIEW.
The reviewer receives the runner's review card, the plan, its source artifacts and
the rubric ONLY. Intent narrative poisons the reviewer by up to -93pp
detection rate ([arXiv 2603.18740](https://arxiv.org/abs/2603.18740)): no notes,
no steelman, no findings of your own.

## Mindset

Do NOT defend the plan — facilitate the critique. The reviewer is never of the
plan author's family (self-preference bias:
[arXiv 2410.21819](https://arxiv.org/abs/2410.21819)). When source artifacts are
attached they are the source of truth — the plan is the interpretation, and
interpretations lose details, oversimplify, or add things nobody asked for.

## Argument contract

Parse {{ARG_VAR}} BEFORE any prompt or file read. Split it into `plan_path` +
flags. Tokens starting with `--` are flags; the value of a space-form flag
(`--reviewers 2`, `--review-route <profiles>`) is consumed with it and never
becomes `plan_path`:

| Flag | Effect |
|---|---|
| `--mode=ground-truth` | Plan↔code ground-truth only (Flow E). `--mode=gt` is its alias. |
| `--mode=delegate` | Accepted, no effect: it is the default. |
| `--reviewers=N` | Review by N reviewers of different families (default 1). |
| `--review-route=<profiles>` | Use this review route instead of the configured one. |
| `--workstream=<id>` | The operator's yes is the route this workstream approved. |
| `--no-cross-ref` | Skip Step 1; review the plan without source artifacts. Implied for `ground-truth`. |
| `--cross-ref=path1,path2,...` | Skip the Step 1 question; attach these artifacts. |
| `--artifacts=path1,path2,...` | Alias for `--cross-ref=` (compat with v2.x). |
| `--no-initiatives` | Skip Step 2; plan structure only without task-level depth. |

`--mode=local`, `--mode=both` (and `internal`, `codex`, `grok`, `claude`, `agy`, `both-*`, `external-both`) are refused, never mapped: say "review-plan only delegates now; drop `--mode` (add `--reviewers 2` for two families), or use `--mode=ground-truth`" and stop.

`plan_path` is the remaining non-flag token. Strip trailing whitespace. Do
NOT pass unparsed {{ARG_VAR}} to {{READ_TOOL}} (avoids "docs/plan.md --mode=gt").

### Target resolution (plan_path → a real plan file)

Resolve `plan_path` (a file path | a plan **slug** | empty = the active plan)
into a real `plan.md` via the 4-step ladder (readable file → slug → active plan →
abort) in {{READ_TOOL}}
`skills/shared/review-plan-assets/review-plan-target-resolution.md`.
Do NOT re-implement plan discovery here.

**Without a TTY** (a hook or a background session) do NOT invoke
{{ASK_USER_QUESTION_TOOL}}: a delegated review then needs `--workstream` for the
yes and `--cross-ref=` or `--no-cross-ref` for the sources; when one is missing,
name it and abort. `--mode=ground-truth` asks nothing.

**When `mode == ground-truth`:** skip Step 1, run Step 2 (initiatives help
premises), then go to **Flow E**.

## Step 1 — Source artifacts (cross-ref)

1. {{READ_TOOL}} the plan file at `plan_path`. Parse its frontmatter and
   **auto-seed `detected_artifacts` from provenance, BEFORE the prose scan**:
   for each `references[]` entry, and for a `supersedes` link, resolve its
   path — when it points to a readable local file, add it to
   `detected_artifacts`; when it is a URL (or unresolvable), record it in
   `links_seen` (same LOCAL PATH / URL rule as step 2). Rationale: a plan that
   already declares what it `references` or `supersedes` should get those
   artifacts cross-checked without the user re-listing them by hand — the
   frontmatter IS the source-document manifest. This seed is an auto-resolution,
   not an override: the manual `--cross-ref=` / `--no-cross-ref` flags still win
   (step 3 short-circuit), and the prose scan below still augments it.

2. **Then** scan the plan prose for sections matching `^##? (Source Documents|References|Artifacts|Inputs|Originated From|Based On)` (regex case-insensitive) and APPEND any new tokens to the already-seeded `detected_artifacts` (the prose scan is never dropped — provenance seeds, prose augments; de-dup by resolved path). Under each, extract bullet/link tokens and CLASSIFY each one:
   - **LOCAL PATH** (relative or absolute filesystem path that resolves to a readable file): keep in the `detected_artifacts` list.
   - **URL** (anything matching `^https?://` or `^//`): DO NOT include in `detected_artifacts`. Record in `links_seen` shown to the user as "URL artifacts not auto-fetched — provide local copies if you want cross-ref coverage."
   - **AMBIGUOUS** (e.g. bare repo identifier, ticket ref like `JIRA-123`): treat as URL — not auto-fetched.

   Rationale: cross-ref mode's Iron Law requires line-number evidence from each cited artifact. URLs cannot be opened by {{READ_TOOL}} and have no stable line numbers.

3. **Short-circuit:** `--no-cross-ref` → no source. `--cross-ref=...` or
   `--artifacts=...` → exactly the listed paths. Otherwise ask with
   {{ASK_USER_QUESTION_TOOL}} "Should this review cross-reference external
   artifacts?": **Plan only**; **Detected artifacts** (ONLY when step 2 found ≥1
   local artifact; show the list, the user can add or remove paths); **Another
   list** (the user gives the paths).
4. Every chosen artifact goes to the runner as one `--source <path>`. The
   reviewer checks coverage, acceptance criteria, phase gates, dependencies,
   schema/API and UX against it.

## Cross-ref HARD-GATE (only when a source is attached)

<HARD-GATE>
This skill corrects the PLAN, NEVER the source artifacts.
If you find an error in the artifact: record it as "artifact divergence"
and ask the user how to resolve it. DO NOT edit artifacts.
</HARD-GATE>

## Step 2 — Auto-discover initiative files

Skip this step entirely if `--no-initiatives` was supplied. Otherwise
{{READ_TOOL}} `skills/shared/review-plan-assets/plan-initiative-depth.md` §
*Initiative discovery* and follow it to build `initiative_map` from the plan's
`phases:`. When it is non-empty, the **Initiative HARD-GATE** below activates and
the reviewer gets the initiatives in the composite file of Step 3.

## Initiative HARD-GATE (only when initiative_map is non-empty)

<HARD-GATE>
This skill corrects the PLAN file, NEVER the initiative files.
Initiative files are the source of truth for task-level detail.
If a plan phase contradicts its initiative: fix the plan phase, not the
initiative.
If an initiative task has problems: record as finding with
`initiative-file:line` and hand it to the user.
DO NOT use {{REPLACE_TOOL}} on initiative files.
</HARD-GATE>

## Step 3 — Delegated review

The runner is `python3 {{ASSETS_PATH}}/delegate.py`. Its rules (family, quota,
cheap reviewer, the operator's yes) are the `delegate` skill's; do not restate
or bend them here.

1. **Author family.** `AUTHOR_FAMILY` is the family of the model that wrote the
   plan — yours when you wrote it (`anthropic` for Claude, `openai` for Codex,
   `gemini` for Gemini). The runner skips its reviewers.
2. **Artifact.** `plan_path`. It must have at least 10 lines; the runner refuses
   otherwise. When `initiative_map` is non-empty, write a composite file at
   `mktemp "$TMPDIR/review-plan.XXXXXX"` (plain `mktemp` when `TMPDIR` is unset)
   and use it instead: the full plan first, so its line numbers are the plan
   file's, then one block per phase, ordered by phaseId:
   ```
   ---INITIATIVE <phaseId>: <slug> (file: <path from the repository root>)---
   <the YAML frontmatter of the initiative file, word for word>
   ---END INITIATIVE <phaseId>---
   ```
   The frontmatter holds what the reviewer checks (tasks, exit gates, scope,
   `subPhaseCount`); do not shorten it. Delete the file when the review ends.
3. **Reviewers and the yes.** Run the command below with `--show-route` in place
   of `--confirmed` (inside a workstream, `--workstream <id> --show-route`): it launches nothing and prints the reviewers that would run
   (profile, family, model, usable now) and the ones left out (author family,
   cooling, not offered).
   - **Inside a workstream** (`--workstream <id>`): the operator already said yes
     to the route with `workstream approve`. Ask nothing. When `approval.covered`
     is false, show `approval.reason` and stop.
   - **Outside one:** show them as one table and ask {{ASK_USER_QUESTION_TOOL}}
     `approve / edit / cancel`. Never run without an explicit yes in this
     conversation. A cheap reviewer (`claude-review`, `claude-haiku-review`)
     needs its own yes (`--allow-claude-review` or `--cheap-review-grant <scope>`).
4. **Run.**
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py review --kind plan --id <short-id> --cwd "$(git rev-parse --show-toplevel)" \
     --artifact <plan_path or the composite file> [--source <artifact>]... --author-family "$AUTHOR_FAMILY" \
     [--reviewers N] [--review-route <profiles>] (--workstream <id> | --confirmed)
   ```
   It prints one JSON object, also appended to the delegate audit log.
5. **Read the outcome.**
   - exit 0, `outcome: reviewed` → `review_file` holds every reviewer's findings
     merged (a repeated `file:line` once) and `counts` the computed severities.
     `error` is set when fewer than N reviewers could run: say so.
   - exit 1, `review_pending` → every reviewer is out of quota: report `error`
     and stop; the user re-runs later. `no_reviewer` → report `error` and stop.
     Never fall back to a reviewer of `AUTHOR_FAMILY`.
   - exit 2 → the runner refused the input or a reviewer before launching:
     report its message word for word.

## Step 4 — Triage, then edit the plan once

1. **Triage.** For each line `F<nn> | file:line | … | <what> | <proof>` of
   `review_file`, majors first: {{READ_TOOL}} the plan line (and the source or
   initiative line it names) and classify it as real, false positive (with the
   reason) or already handled.
2. **Accept.** Show the real findings as one table, each with the change you
   propose, and ask the user which ones to apply.
3. **Edit once.** The plan is a document, so you edit it yourself, one time, with
   the accepted findings and nothing else. Sources and initiative files are never
   edited (the HARD-GATEs above). A divergence the user keeps on purpose becomes
   an "alignment note" in the plan.
4. **No second review of the edit.** {{READ_TOOL}} the edited sections once to
   check that they say what was accepted. What was not accepted is recorded.
5. **Persist.** `mkdir -p .atomic-skills/reviews/` and save
   `.atomic-skills/reviews/<YYYY-MM-DD-HHMM>-<plan-slug>.md` with the JSON result
   (reviewers, counts, skipped), the findings, the triage and the gate block below.

Then go to **Closing**.

### Flow E — ground-truth only (`mode == ground-truth` | `gt`)

**Specialized review type** (not a subset of “internal consistency”). Owns
plan↔code Directions A+B only. Full procedure:
{{READ_TOOL}} `skills/shared/review-plan-assets/ground-truth-review.md`.

1. {{READ_TOOL}} the plan; when `initiative_map` non-empty, {{READ_TOOL}} each
   initiative (task descriptions / paths are the premise source).
2. Run **items 21–22** (below) only: no cross-ref, no delegated review.
3. Apply plan fixes for critical/significant phantom premises and undisposed
   direct impacts (never edit initiative files — Initiative HARD-GATE).
4. **Persist** (required — the receipt this mode's detector checks):
   - `## Ground-truth review` section with **content floor**: Status +
     `**Scanned:**` + ### A + ### B (table rows or explicit none) + `**Counts:**`
   - Under `## Reviews`, write/refresh (idempotent by prefix):
     `- ground-truth: <status> | mode=ground-truth | fp=<12-hex> | premises=N | impacts=K @ <sha|uncommitted> (<ISO UTC>)`
     - `mode=ground-truth` attributes Flow E
     - `fp=` is the plan substance fingerprint (plan + phase initiatives;
       excludes Reviews/Ground-truth sections and volatile frontmatter). Stale
       after plan/task edits → re-run Flow E.
5. Prove:
   ```bash
   node "$(cat "$HOME/.atomic-skills/package-root" 2>/dev/null || echo .)/scripts/find-plans-missing-ground-truth.js" <plan_path>
   ```
   Non-zero ⇒ incomplete/thin/stale — do not declare done. CLI prints
   `current fp=` on failure — use it to stamp `fp=`. Empty/no-product-code repo
   still requires `complete-empty-repo` (silence is not a pass).
6. Closing summary: **Mode:** `ground-truth`; include Ground-truth counts + fp;
   **Reviewers:** `host` (this mode runs no reviewer). END.

#### Ground-truth items (21–22) — `--mode=ground-truth` only

21. **Direction A — plan premises vs code:** extract existence premises (paths,
    modules, APIs, "existing X", commands); GLOB/GREP/READ each. Phantom or
    false premise = finding. Outputs the plan **creates** are not existence
    premises.
22. **Direction B — code present, plan silent:** inventory blast radius for
    constraints/dual paths/hooks/data the plan never models; classify
    direct/indirect impact; require disposition (task/gate/oos/accepted).

Full procedure + empty-repo rules + section template:
{{READ_TOOL}} `skills/shared/review-plan-assets/ground-truth-review.md`.

---

## Severity → Action

The severities of a delegated review are the runner's (`ground-truth` uses its own, in Flow E):

- **major:** blocks the implementation, or a missing requirement — fixed in the plan before it runs, unless the user keeps it on purpose.
- **medium**, **minor:** proposed in the same table; the user decides.

## Code-quality gates (audit lens)

After the reviewer answered, run these searches on the plan
(`docs/kb/code-quality-gates.md`) and add what they find to the triage table:

- **G1 read-before-claim** — does every plan claim about existing code have pasted source lines next to it? Inferences-from-name are MAJOR findings.
- **G2 soft-language ban** — grep the plan for `should|probably|may|typically|usually|I think|it seems|in theory|tends to`. Each occurrence that is NOT marked `unverified:` is a finding. Cite line number.
- **G6 reference-or-strike** — every assertion in the plan body or task descriptions must carry `verified_by:` or `unverified:`. Bare assertions are findings. Cite line number.

Never put these results in the review input.

## Self-review against gates

Before reporting the review as complete, append a `## Self-review against
code-quality gates` block:

```
- G1 read-before-claim: ran grep against the plan looking for unsourced claims; found N (cited at lines …) / 0.
- G2 soft-language: ran the ban-list grep; found M occurrences (cited at lines …) / 0.
- G6 reference-or-strike: counted K total assertions in the plan body + tasks; J have `verified_by:`, L have `unverified:`, R bare (FINDINGS at lines …).
- Initiatives: discovered N/M, sent to the reviewer in the composite file / N/A.
- Ground-truth: N/A in the delegated review — use Flow E (`--mode=ground-truth`). When mode=ground-truth: Status=<…>; mode=ground-truth in Reviews line; detector exit 0.
```

After a delegated review the block goes into the review file under
`.atomic-skills/reviews/<…>.md`. `ground-truth` writes no review file: put the block
in your reply. Silent skipping is forbidden.

## Red Flags

- "This finding seems ok, I don't need to open the plan line"
- "I'll edit the artifact to make it consistent with the plan" (HARD-GATE violation)
- "I'll edit the initiative file to fix this task" (HARD-GATE violation)
- "I'll leave that artifact out, it isn't relevant" (the user chose it: attach it)
- "I'll attach project memory to help the reviewer"
- "I'll write an intent steelman so the reviewer understands better"
- "I'll shorten the initiative blocks, the reviewer gets the idea" (the task checks need the whole frontmatter)
- "The plan changed, let me review it again until it is clean" (one review, one edit)
- "Every other reviewer is out of quota, I will review it with my own family" (the runner refuses; report `review_pending`)
- "Repo has no code / is greenfield — skip ground-truth" (still write complete-empty-repo + A/B none)
- "The delegated receipt is enough for ground-truth" (Flow E receipt is `- ground-truth:` + the section)
- "I'll only put ground-truth in chat / reviews/*.md" (plan body section + Reviews line are the gate)

If you thought any of the above: STOP. Go back to the step you were skipping.

## Rationalization

| Temptation | Reality |
|------------|---------|
| "Seems consistent" | Prove with line numbers or it's not verification |
| "The plan is simple, it doesn't need all this" | Simple plans have simple bugs that cause rework |
| "The file probably exists, the name makes sense" | Sensible names are how bugs hide. Run {{GLOB_TOOL}} to confirm |
| "Intentional divergence, no need to document" | If it's not documented, it's not intentional |
| "Editing the artifact is faster" | HARD-GATE: never edit artifacts |
| "I'll fix the initiative file directly, it's faster" | HARD-GATE: never edit initiative files — record the finding |
| "The reviewer will figure it out from context" | Review card, plan, sources and rubric: facts only |
| "Empty repo — skip ground-truth" | Write complete-empty-repo with scan evidence |
| "The delegated review already ran, ground-truth is optional" | Different axis; run `--mode=ground-truth` (Flow E); its detector reads only the `- ground-truth:` line |

## Closing

The review output uses the `### Analysis Summary` template in
`skills/shared/review-plan-assets/plan-initiative-depth.md` § *Closing template*.
{{READ_TOOL}} it, write the receipt it asks for, and present the summary in that format.

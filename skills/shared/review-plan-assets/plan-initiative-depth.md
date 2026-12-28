# review-plan — initiatives & closing (lazy asset)

review-plan reads the relevant section of this file at the moment each step
runs, keeping the skill body small. Three lazy sections:

- **Initiative discovery** — finds the materialized initiative files (`initiative_map`).
  Read when `--no-initiatives` was NOT supplied. The task-level checks themselves
  are in the reviewer's card, `review-plan-card.md` § *When the plan carries
  initiative blocks*.
- **Closing template** — the `### Analysis Summary` output format. Read at the close.
- **Review receipt** — the line the review leaves in the plan.

The procedures below are authoritative — do not paraphrase or shortcut them.

## Initiative discovery

Initiative discovery is structural — it expands the plan into its
constituent task-level detail. It is orthogonal to cross-ref (which checks
external artifacts like PRDs/specs). Both can be active simultaneously.

Skip this step entirely if `--no-initiatives` was supplied.

1. {{READ_TOOL}} the plan file. Parse its YAML frontmatter
   for a `phases:` array and a `slug:` field.

2. If the frontmatter has no `phases:` key, or `phases` is empty: set
   `initiative_map = {}` and skip the rest of this section. This plan has no
   phase structure (standalone or flat plan).

3. Derive the initiative directory from `plan_path`, layout-aware:
   - **Nested** (`plan_path` = `.atomic-skills/projects/<id>/<slug>/plan.md`):
     the phase initiatives are in the sibling `phases/` dir
     (`.atomic-skills/projects/<id>/<slug>/phases/`).
   - **Legacy flat** (`plan_path` = `.atomic-skills/plans/<slug>.md`): look for the
     sibling `.atomic-skills/initiatives/` directory.
   If the resolved directory does not exist: set `initiative_map = {}`, record a
   minor finding ("No phase-initiative directory found — plan phases have no
   materialized initiatives"), and skip the rest.

4. For each phase in `phases:`, find its matching initiative file:
   - {{GREP_TOOL}} the resolved phase-initiative directory for files containing
     `parentPlan: <slug>` (the plan's slug from frontmatter).
   - Among matches, filter for files that also contain `phaseId: <phase.id>`.
   - This is schema-driven (uses the actual linking fields set when the
     plan was materialized), not slug-derivation-dependent.
   - If multiple files match the same phaseId: use the first match and
     record a minor finding ("Duplicate initiative files for phase <id>").

5. Build `initiative_map`: a mapping of `phaseId → { path, slug, title,
   tasks[], exitGates[], scope? }`. For each matched file:
   - {{READ_TOOL}} the initiative file.
   - Parse its YAML frontmatter to extract: `slug`, `title`, `tasks[]`,
     `exitGates[]`, `scope?`.
   - Index the tasks by id for cross-phase reference.

6. Report discovery results (no user prompt — this is automatic):
   - "**Initiative discovery:** Found N/M initiative files for M phases."
   - For each discovered initiative: `<phaseId>: <slug> (K tasks)`
   - For each phase with NO matching initiative: record as a structural
     finding (severity: **significant**) — "Phase <id> (<title>) has no
     materialized initiative file."

## Closing template

**First — receipt (materialized plans only):** before presenting the summary,
write the `## Reviews` line per § *Review receipt* below.

Present the summary in this format:

```markdown
### Analysis Summary

**Mode:** delegate | ground-truth
**Sources:** none | <artifacts list> (delegate only)
**Ground-truth:** complete | complete-empty-repo | complete-with-findings — premises=N impacts=K | detector exit 0 (ground-truth only)
**Initiatives discovered:** N/M phases (list any missing) | skipped (--no-initiatives) | N/A (no phases)
**Reviewers:** <the JSON `reviewers`> | host (ground-truth)
**Counts:** major: X, medium: Y, minor: Z

| # | Finding | Severity | Source | Reviewer | Plan:line | Initiative:line | Artifact:line | Action |
|---|---------|----------|--------|----------|-----------|-----------------|---------------|--------|
| 1 | <summary> | major | cross-ref | codex-review | plan.md:108 | — | prd.md:42 | applied |
| 2 | <summary> | medium | initiative | codex-review | plan.md:45 | init-f0.md:18 | — | recorded |

Source: `plan` = finding in plan file only; `initiative` = finding
involving initiative file(s); `cross-ref` = finding involving external
artifact(s).

**Alignment notes added:** [N] (when sources were attached)
**Reviews saved at:** `.atomic-skills/reviews/<file>.md` (delegate only)
**Final status:** Plan approved / with caveats / Escalated to user
```

## Review receipt (materialized plans only)

Before presenting the Closing summary, leave a **receipt** — but ONLY when
`plan_path` is a materialized plan file (nested
`.atomic-skills/projects/<id>/<slug>/plan.md` or legacy flat
`.atomic-skills/plans/<slug>.md`). The `## Self-review against code-quality gates`
block is an attestation by the author, NOT proof that a review ran; this line says
who reviewed and where the answer is. Skip it for any other markdown file.

Maintain a `## Reviews` section in the plan body, appended after `## Self-review
against code-quality gates` (or at end-of-body if that block is absent). Write ONE
line per review channel; **re-running a channel UPDATES its existing line, never
duplicates** (match by the `- delegated (` / `- ground-truth:` prefix). Older
`- internal:`, `- codex:` and `- cross-model (<provider>):` lines stay as history:

```markdown
## Reviews

- ground-truth: <complete | complete-empty-repo | complete-with-findings> | mode=ground-truth | fp=<12-hex> | premises=N | impacts=K @ <commitSha | uncommitted> (<ISO-8601 UTC>)
- delegated (<reviewers>): <no major | N major(s), M applied> @ <commitSha | uncommitted> (<ISO-8601 UTC>) — reviews/<file>.md
```

- **Delegated review:** write/refresh the `- delegated (<reviewers>):` line, where
  `<reviewers>` is the JSON `reviewers` of `delegate.py review`, comma-separated.
  Stamp the commit with {{BASH_TOOL}}
  `git rev-parse --short HEAD 2>/dev/null || echo uncommitted` and the time with
  `date -u +%Y-%m-%dT%H:%M:%SZ`. A review that did not run leaves no line.
- **Ground-truth (Flow E only):** only
  `review-plan --mode=ground-truth` (alias `--mode=gt`) writes/refreshes
  the `- ground-truth:` line **with `mode=ground-truth` + `fp=<hex>`** **and** the
  `## Ground-truth review` section (Status + Scanned + ### A + ### B + Counts —
  content floor) per `skills/shared/review-plan-assets/ground-truth-review.md`. Empty
  repos use `complete-empty-repo`. Prove with
  `node …/scripts/find-plans-missing-ground-truth.js <plan_path>` exit 0.
  Re-running updates the existing line, never duplicates. A missing, thin, or
  stale receipt fails the detector, whatever the other lines say. Missing
  `mode=` / `fp=` / thin section / stale substance all fail the detector.

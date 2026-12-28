# `atomic-skills:review-plan` — Adversarial, by Another Model Family

> **Iron Law:** `NO APPROVAL WITHOUT EVIDENCE.`

**Adversarial plan review by another model family, plus a ground-truth mode**

A plan reviewed by its own author inherits every blind spot that wrote it — the gaps read as completeness from the inside. `review-plan` hands the plan to a reviewer of another model family, picked by the delegate runner, that can't see your intent. It surfaces the unhandled edge case, the optimistic assumption, and the silent dependency *before* execution turns them into rework — and never approves without cited evidence.

## Purpose

Adversarially review an implementation plan before it runs, through the delegate runner, by a reviewer of another model family — hunting for gaps, missing edge cases, and optimistic assumptions, and approving only on cited evidence. Optionally checks the plan against its source PRD/spec. The ground-truth mode checks its premises against the code.

## Usage

**When to use:**
- You finished writing a plan and want a structural review
- Significant plan about to enter execution
- Cross-model bug hunt against self-preference bias
- Plan was derived from a PRD/spec and you want coverage verification

**When NOT to use:**
- Plan is still brainstorming (not structured yet)
- Trivial plan (skip review entirely)
- No delegate reviewer of another family can run (`--mode=ground-truth` needs none)
- Post-ship residual / intent-vs-delivered system audit (use audit-delivery — hard on phase-done)

## Reference

**Arguments:**

| Name | Kind | Required | Description |
|------|------|----------|-------------|
| `plan-path` | positional | required | Path to the plan markdown file under review. |
| `--mode` | option | optional | ground-truth (alias gt) runs the plan↔code Flow E, required before implement, instead of the delegated review. |
| `--reviewers` | option | optional | Number of delegated reviewers, each of a different model family (default 1). |
| `--review-route` | option | optional | Delegate review route to use instead of the configured one (comma-separated profiles). |
| `--workstream` | option | optional | Take the yes to the reviewers from the route this workstream approved. |
| `--no-cross-ref` | flag | optional | Skip the cross-ref question; review the plan without source artifacts. |
| `--cross-ref` | option | optional | Comma-separated list of artifact paths to cross-reference against. Skips the picker. |
| `--artifacts` | option | optional | Alias of --cross-ref (compat with v2.x). |

**Examples:**
- `/atomic-skills:review-plan docs/plans/migration.md` — Reviewer of another model family; asks which source artifacts to attach
- `/atomic-skills:review-plan docs/plans/migration.md --cross-ref=docs/prd.md --reviewers=2` — Two reviewers of different families check the plan against its PRD
- `/atomic-skills:review-plan docs/plans/migration.md --mode=ground-truth` — Plan↔code ground-truth (A+B) — mandatory before implement; alias --mode=gt

## Metadata

**Output artifacts:** `.atomic-skills/reviews/YYYY-MM-DD-HHMM-<slug>.md (delegated review)`

**Dependencies:** `git`, `python3`

**Related:** `review-code`, `audit-delivery`, `delegate`

**Tags:** `review`, `planning`, `adversarial`, `cross-model`, `ground-truth`

**Version added:** `2.0.0`

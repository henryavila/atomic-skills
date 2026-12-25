# `atomic-skills:review-plan` — Adversarial (Local + Delegate)

> **Iron Law:** `NO APPROVAL WITHOUT EVIDENCE.`

**Adversarial plan review with local/ground-truth/delegate/both modes**

A plan reviewed by its own author inherits every blind spot that wrote it — the gaps read as completeness from the inside. `review-plan` runs adversarial passes that actively hunt for what's missing: a fast local self-loop, a reviewer of another model family picked by the delegate runner that can't see your intent, or both. It surfaces the unhandled edge case, the optimistic assumption, and the silent dependency *before* execution turns them into rework — and never approves without cited evidence.

## Purpose

Adversarially review an implementation plan before it runs — locally (fast, cheap), through the delegate runner by a reviewer of another model family, or both (default: local first, then the delegated review of the cleaned plan) — hunting for gaps, missing edge cases, and optimistic assumptions, and approving only on cited evidence. Optionally cross-references the plan against its source PRD/spec.

## Usage

**When to use:**
- You finished writing a plan and want a structural review
- Significant plan about to enter execution (both mode recommended)
- Cross-model bug hunt against self-preference bias (delegate or both)
- Plan was derived from a PRD/spec and you want coverage verification

**When NOT to use:**
- Plan is still brainstorming (not structured yet)
- Trivial plan (skip review entirely)
- No delegate reviewer of another family can run (use --mode=local)
- Post-ship residual / intent-vs-delivered system audit (use audit-delivery — hard on phase-done)

## Reference

**Arguments:**

| Name | Kind | Required | Description |
|------|------|----------|-------------|
| `plan-path` | positional | required | Path to the plan markdown file under review. |
| `--mode` | option | optional | Force a review mode (local, ground-truth/gt, delegate, both, or the v2.x alias internal). Skips the Step 0a picker. ground-truth is specialized plan↔code Flow E (required before implement). |
| `--reviewers` | option | optional | Number of delegated reviewers, each of a different model family (default 1). |
| `--review-route` | option | optional | Delegate review route to use instead of the configured one (comma-separated profiles). |
| `--no-cross-ref` | flag | optional | Skip the Step 0b cross-ref picker; force internal-only. |
| `--cross-ref` | option | optional | Comma-separated list of artifact paths to cross-reference against. Skips the picker. |
| `--artifacts` | option | optional | Alias of --cross-ref (compat with v2.x). |

**Examples:**
- `/atomic-skills:review-plan docs/plans/migration.md` — Interactive picker — chooses mode + cross-ref
- `/atomic-skills:review-plan docs/plans/migration.md --mode=local` — Force local-only self-loop (consistency — not ground-truth)
- `/atomic-skills:review-plan docs/plans/migration.md --mode=ground-truth` — Plan↔code ground-truth (A+B) — mandatory before implement; alias --mode=gt
- `/atomic-skills:review-plan docs/plans/migration.md --mode=both` — Local then a reviewer of another family through the delegate

## Metadata

**Output artifacts:** `.atomic-skills/reviews/YYYY-MM-DD-HHMM-<slug>.md (delegate/both modes)`

**Dependencies:** `git`, `python3`

**Related:** `review-code`, `audit-delivery`, `delegate`

**Tags:** `review`, `planning`, `adversarial`, `cross-model`, `ground-truth`

**Version added:** `2.0.0`

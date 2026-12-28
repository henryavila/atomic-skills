# `atomic-skills:review-code` — Adversarial, by Another Model Family

> **Iron Law:** `NO APPROVAL WITHOUT EVIDENCE.`

**Adversarial code review by another model family**

Reviewing your own diff in the same context that wrote it inherits every blind spot and rationalization. `review-code` hands the diff to a reviewer of another model family, through the delegate runner, stripped of commit messages and intent so framing can't suppress findings. Every finding cites file:line and gets a computed severity; no evidence, no approval.

## Purpose

Adversarially review code changes — a git ref (branch, commit, range), a scope keyword (wip = uncommitted work, branch = merge-base..HEAD, all = both), or no argument for an interactive scope picker — with reviewers of other model families picked by the delegate runner's review route. The findings are verified against the code, confirmed majors go into one fix card with one follow-up review, and the rest is recorded.

## Usage

**When to use:**
- You finished a coherent code change
- You just implemented something and it is still uncommitted (wip scope)
- Significant change about to merge
- Critical path (auth, payments, data integrity) — add --reviewers=2

**When NOT to use:**
- Nothing to review (clean tree, no commits ahead of base)
- Trivial change already heavily reviewed
- No delegate reviewer of another family can run
- You need intent-vs-delivered / half-migration proof (use audit-delivery — hard on phase-done; not a substitute for deliveryAuditGate)

## Reference

**Arguments:**

| Name | Kind | Required | Description |
|------|------|----------|-------------|
| `git-ref` | positional | optional | Git ref (branch, commit, a..b / a...b) or scope keyword: wip (uncommitted), branch (merge-base..HEAD), all (both). Empty → interactive scope picker. |
| `--reviewers` | option | optional | Number of delegated reviewers, each of a different model family (default 1). |
| `--review-route` | option | optional | Delegate review route to use instead of the configured one (comma-separated profiles). |
| `--workstream` | option | optional | Take the yes to the reviewers from the route this workstream approved. |
| `--allow-dirty` | flag | optional | Include working-tree changes in the review of the ref that is checked out; refused for any other ref. |

**Examples:**
- `/atomic-skills:review-code` — No argument — picks the scope (wip/branch/all)
- `/atomic-skills:review-code wip` — Review uncommitted work
- `/atomic-skills:review-code main..HEAD --reviewers=2` — Two reviewers of different model families
- `/atomic-skills:review-code branch --workstream=SHOP` — Use the reviewers the workstream already approved

## Metadata

**Output artifacts:** `.atomic-skills/reviews/YYYY-MM-DD-HHMM-<slug>.md`

**Dependencies:** `git`, `python3`

**Related:** `review-plan`, `fix`, `hunt`, `audit-delivery`, `delegate`

**Tags:** `review`, `code`, `adversarial`, `cross-model`

**Version added:** `2.0.0`

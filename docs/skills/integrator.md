# `atomic-skills:integrator` — One Integration PR per Repository, Gated and Queued

> **Iron Law:** `NO QUEUE LABEL WITHOUT A GREEN GATE, AND NO PULL REQUEST CLOSED UNLESS ITS HEAD IS IN THE BASE BRANCH.`

**Merge ready PRs into one gated, reviewed integration PR for the queue**

Pull requests that leave the CI queue with a conflict sit for hours with no owner, and every loose PR burns its own CI run. `integrator` gives each repository one owner after the PR is opened: it merges the ready ones into one integration branch, resolves and regenerates, runs the gate, has another model family review what it edited, and labels one draft PR for the queue. It keeps nothing in the conversation, closes an original only when its head is in the base branch, and never merges, publishes or pushes to the base branch.

## Purpose

Run one integration round per call, deciding only from GitHub: handle the open integration pull request by its labels, or build the next one from the pull requests marked ready, gate it, review it and queue it. Everything specific to a repository is read from its `.ci-queue/integrador.md`.

## Usage

**When to use:**
- A repository with an integrator file has pull requests marked ready for integration
- The CI queue gave the integration pull request back as failed or in conflict
- The integration pull request reached the base branch and its originals need closing
- Running the integrator on an interval in a session of its own

**When NOT to use:**
- The repository has no .ci-queue/integrador.md (copy the example first)
- Implementing a task or opening its pull request (the implementer does that)
- Merging into the base branch or publishing (the CI queue and the operator do that)

## Reference

**Arguments:**

| Name | Kind | Required | Description |
|------|------|----------|-------------|
| `pr` | positional | optional | A pull request number to look at first; the round still runs whole. |

**Examples:**
- `/atomic-skills:integrator` — Run one round: read GitHub, act on the integration PR or build the next one
- `/loop 20m /atomic-skills:integrator` — Keep the integrator running in its own session (Claude Code)

## Metadata

**Dependencies:** `git`, `gh`, `python3`

**Related:** `delegate`, `quality-gate`, `progress`

**Tags:** `integration`, `ci`, `git`, `core`

**Version added:** `2.10.0`

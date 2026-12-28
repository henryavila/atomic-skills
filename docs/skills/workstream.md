# `atomic-skills:workstream` — Operator Control Surface

> **Iron Law:** `THE OPERATOR SPEAKS; THE AGENT RECORDS; THE RUNNER DECIDES.`

**Operator panel, decisions, triage and /batch handoff over workstream CLI**

Without a dedicated operator surface, decisions, untriaged inbox prompts, and new demands stay buried inside orchestrator prose or require raw CLI flags. `workstream` gives the owner one thin, read-first surface over `delegate.py workstream` — it never fabricates consent, never runs pipelines or approves routes itself, defaults new demands to `--next` while a leva is open, and hands off explicitly to `/atomic-skills:batch` only when the operator asks to start the next leva.

## Purpose

Present the workstream status panel and operator queue, capture explicit operator replies with single-use message ids, triage inbox items, add demands, and hand off explicitly to /atomic-skills:batch without acting as an orchestrator.

## Usage

**When to use:**
- You want to inspect the workstream panel, open decisions, operator tasks, or untriaged inbox messages
- You want to answer a workstream decision, triage inbox items, or add a demand
- You want to reword an open decision, change the workstream policy, or see every open workstream at once
- You want to check leva readiness and hand off explicitly to /atomic-skills:batch
- You want to close completed items or explicitly close the workstream

**When NOT to use:**
- Orchestrating cards, writing execution cards, running pipelines, or approving routes (use delegate and batch)
- Running a standalone delegated task with no workstream (use delegate)
- Deciding what architecture or product approach to build (use brainstorm)

## Reference

**Arguments:**

| Name | Kind | Required | Description |
|------|------|----------|-------------|
| `flow` | positional | optional | Optional flow: status (default panel + operator queue), decide, triage, add, edit (an open decision), policy, wait-ci, start (handoff to /batch), or close. |
| `--workstream` | option | optional | Explicit workstream id when fixed worktree/branch resolution does not select it. |

**Examples:**
- `/atomic-skills:workstream` — Show the workstream panel and operator queue without starting a leva
- `/atomic-skills:workstream start` — Check leva readiness and hand off explicitly to /atomic-skills:batch

## Metadata

**Dependencies:** `git`, `python3`

**Related:** `delegate`, `batch`, `progress`

**Tags:** `orchestration`, `workstream`, `operator`, `core`

**Version added:** `2.10.0`

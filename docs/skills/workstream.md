# `atomic-skills:workstream` — Operator Control Surface

> **Iron Law:** `THE OPERATOR SPEAKS; THE AGENT RECORDS; THE RUNNER DECIDES.`

**The one place the operator is asked: decisions, leva approval, pull requests**

Without a dedicated operator surface, decisions, untriaged inbox prompts, and new demands stay buried inside orchestrator prose or require raw CLI flags. `workstream` gives the owner one thin, read-first surface over `delegate.py workstream`: it never fabricates consent and never runs pipelines. One yes to the batch table opens the leva and approves its route, and `/atomic-skills:batch` runs it without asking again.

## Purpose

Present the workstream status panel and operator queue, capture explicit operator replies with single-use message ids, triage inbox items, add demands, approve a leva and its route, and answer each pull request, so no other skill has to ask the operator.

## Usage

**When to use:**
- You want to inspect the workstream panel, open decisions, operator tasks, or untriaged inbox messages
- You want to answer a workstream decision, triage inbox items, or add a demand
- You want to reword an open decision, change the workstream policy, or see every open workstream at once
- You want to create a workstream, or approve the next leva and its route
- A pull request waits for a push, a merge or a cleanup
- You want to close completed items or explicitly close the workstream

**When NOT to use:**
- Orchestrating cards, writing execution cards or running pipelines (use delegate and batch)
- Running a standalone delegated task with no workstream (use delegate)
- Deciding what architecture or product approach to build (use brainstorm)

## Reference

**Arguments:**

| Name | Kind | Required | Description |
|------|------|----------|-------------|
| `flow` | positional | optional | Optional flow: init, status (default panel + operator queue), decide, triage, add, edit (an open decision), policy, start (approve and open a leva), pr (push, merge, cleanup), wait-ci, or close. |
| `--workstream` | option | optional | Explicit workstream id when fixed worktree/branch resolution does not select it. |

**Examples:**
- `/atomic-skills:workstream` — Show the workstream panel and operator queue without starting a leva
- `/atomic-skills:workstream start` — Show the batch table, take the yes, open the leva, approve its route and run it

## Metadata

**Dependencies:** `git`, `python3`

**Related:** `delegate`, `batch`, `progress`

**Tags:** `orchestration`, `workstream`, `operator`, `core`

**Version added:** `2.10.0`

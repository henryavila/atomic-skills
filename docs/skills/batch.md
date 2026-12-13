# `atomic-skills:batch` — One Leva at a Time, Opened on a Yes and Closed on Evidence

> **Iron Law:** `NO LEVA STARTS WITHOUT THE OWNER'S YES AND NONE CLOSES WITHOUT THE CHECK; AT THE END, STOP.`

**Open a leva on a yes, close it on evidence, then stop for /clear**

## Purpose

Bound the orchestrator's work to one closed set of cards, opened on the owner's yes and closed only on checked evidence, so a fresh session can take the next one from the living state.

## Usage

**When to use:**
- Starting the next leva of a front after /clear, from its living state file
- Resuming an open leva in a new session
- Closing a leva: every card has a verdict, the package PR is open and nothing runs in the background

**When NOT to use:**
- One card on its own, with no front and no living state (use delegate)
- Choosing what the front should build (use brainstorm)
- Merging the package PR or deciding for the owner

## Reference

**Arguments:**

| Name | Kind | Required | Description |
|------|------|----------|-------------|
| `step` | positional | optional | open (default: show the table, record the start, wait for the yes) or close (check the end and close). |

**Examples:**
- `/atomic-skills:batch` — Read the living state, show the table of the next leva and wait for the yes
- `/atomic-skills:batch close` — Check the end of the open leva, record it and stop with the fixed line

## Metadata

**Dependencies:** `git`, `python3`

**Related:** `delegate`, `progress`

**Tags:** `orchestration`, `delegation`, `core`

**Version added:** `2.7.0`

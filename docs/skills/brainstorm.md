# `atomic-skills:brainstorm` — Divergent DESIGN front-half

> **Iron Law:** `NO PLAN WITHOUT AN APPROVED DESIGN.`

**Interview, research, debate, then a critic-gated design.md; or only the debate**

The failure this prevents is premature convergence — locking onto the first workable approach and writing it up as "the design". `brainstorm` widens before it narrows: it runs a user **Interview**, a repo **research-digest**, always runs its debate step, lets the user ratify, writes a sectioned `design.md`, and gates it with `lint-design` plus a fresh independent critic — never panel consensus. `lint-design` always requires **Context**, **Non-goals**, **Interview**, **Decisions**, and **Chosen approach** (real content, not empty/TODO); **Blast radius** is required only for migrations. Detail lives in `skills/shared/brainstorm-assets/`. PLAN refuses to start without that approved, lint-clean design.

## Purpose

Drive an open idea to a committed, section-linted, critic-approved design.md — diverging across real alternatives before converging — so the plan that follows is built on a deliberate decision, not the first approach that happened to work. Multi-phase always runs B0 Interview → B0b research-digest → B1 debate → B2 user ratify → B3 write + `lint-design` → B4 critic → B5 handoff (no skip ladder; assets under `brainstorm-assets/`). Section lint requires Context, Non-goals, Interview, Decisions, and Chosen approach on every design (Blast radius migration-only). The deliverable is the approved design.

## Usage

**When to use:**
- Starting a multi-phase plan whose approach is not yet decided
- You need a committed design.md before decomposing into tasks
- You want Interview + research + debate recorded before PLAN
- You only want opposing views on an open question (brainstorm debate)

**When NOT to use:**
- An ad-hoc or single-task change (triage exempts it from DESIGN)
- The design is already committed and critic-approved
- Retroactive capture of a pre-lifecycle plan (`project adopt` — no DESIGN gate)

## Reference

**Arguments:**

| Name | Kind | Required | Description |
|------|------|----------|-------------|
| `goal` | positional | optional | The problem/goal to design. If omitted, the skill asks interactively. When its first word is debate, only the debate runs, on the topic that follows. |
| `--solo` | flag | optional | Debate only: one model plays every voice, for hosts without subagents. |
| `--model` | option | optional | Debate only: run every voice on this model. |
| `--roster` | option | optional | Debate only: roster file or directory of persona files instead of auto-detection. |
| `--context` | option | optional | Debate only: shared background file for every voice. |

**Examples:**
- `/atomic-skills:brainstorm "self-host the project lifecycle"` — Run the DESIGN front-half and land a critic-approved design.md
- `/atomic-skills:brainstorm` — Skill asks for the problem, goal, project-id, and slug interactively
- `/atomic-skills:brainstorm debate "split the monolith now or after launch?"` — Only the debate: independent voices, presented unblended, no design.md

## Metadata

**Dependencies:** `git`

**Related:** `review-plan`, `workstream`

**Tags:** `design`, `brainstorming`, `lifecycle`, `core`

**Version added:** `2.2.0`

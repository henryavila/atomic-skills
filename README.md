<p align="center">
  <img src="assets/header.png" alt="Atomic Skills — Small. Specific. Capable." width="100%" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@henryavila/atomic-skills"><img src="https://img.shields.io/npm/v/@henryavila/atomic-skills.svg?label=npm&color=cb3837&logo=npm" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@henryavila/atomic-skills"><img src="https://img.shields.io/npm/dm/@henryavila/atomic-skills.svg?color=blue" alt="npm downloads" /></a>
  <a href="https://github.com/henryavila/atomic-skills/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@henryavila/atomic-skills.svg?color=success" alt="license" /></a>
</p>

[PRODUCT_START]: #
## What it is

Battle-tested skill prompts that make AI coding agents follow through — each skill encodes one hard-won workflow behind Iron Laws and HARD-GATEs so "the agent should do X" becomes "the agent will not proceed without X."

## What it is not

- A copy-paste prompt pack or chat snippet library
- A replacement for your IDE, model, or git workflow
- Ownership of your team's branching or release platform — persistence and release skills impose agent gates (PR-only on the default branch, npm stage+2FA, deterministic chooser) when those skills are invoked; they do not replace the repo's git workflow
- An engineering archive of plans, audits, or design notes
- A claim that every host adapter is day-to-day tested (only Claude Code, Cursor, Codex, and Grok Build are)

## Install

```bash
npx @henryavila/atomic-skills install
```

**Docs:** [https://atomic-skills.henryavila.com/](https://atomic-skills.henryavila.com/)
[PRODUCT_END]: #

User installs can opt into global delegation instructions with
`install --global-instructions`. Interactive installs show the exact block and
files before asking yes/no (default no, or yes when installed).
`install --yes` alone adds none and refreshes previously installed blocks.
Deleting an owned block by hand opts out: a later install without the flag leaves
it deleted and says so; `--global-instructions` writes it again.

`install --no-global-instructions` removes them. Project installs ignore these flags.
User installs may also opt into the workstream hooks (Claude Code only, off by default) with `install --workstream-hooks`;
`install --no-workstream-hooks` removes them.
Supported files are `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`,
`~/.config/opencode/AGENTS.md`, and `~/.gemini/GEMINI.md`; other selected agents
are named as skipped. Content outside the managed block is preserved, and
uninstall reverses only the owned block through the install journal.
Directory and instruction-file symlinks are resolved first; the installer writes
at their real destinations and preserves the links on update and removal.
Dangling links, loops, and wrong target types refuse only that instruction file.
Moving the same file behind a link (or back into a real directory) preserves
ownership. If the live destination changes to a file without the owned block,
removal refuses the journaled file and leaves both destinations untouched.
An unreadable owned destination leaves other agents' installs running; uninstall
I/O failures retain the journal and report how to retry.
`status` lists only journal-owned files where the block is present.
A broken owned marker stops installation because the engine cannot retain that
effect while updating other skills. Restore the missing marker line, or delete
the remaining marker line and the text, then run install again.
Portuguese installs use Portuguese; all other languages use English.

## Offline / local docs

Build the static product site from a checkout (no network after install):

```bash
npm run generate-site
```

Then open `site/dist/index.html` in a browser. Details: [`site/DEPLOY.md`](site/DEPLOY.md).

## Hosts

**Tested** (real sessions): Claude Code, Cursor, Antigravity, Codex, Grok Build.

**Theoretical** (install + adapters ship; not day-to-day QA): OpenCode, GitHub Copilot, and other profiles.

Support column in the table:

- **Tested** — install, discovery, invoke, and skill workflows exercised in real agent sessions.
- **Theoretical** — installer + adapter present; not verified in day-to-day use.

[IDES_TABLE_START]: #
| IDE | Profile | Directory | Format | Support |
|-----|---------|-----------|--------|---------|
| Claude Code | `claude-code` | `.claude/commands/atomic-skills/` | Command (slash) | Tested |
| Cursor | `cursor` | `.cursor/skills/atomic-skills/` | Markdown | Tested |
| Antigravity | `antigravity` | `.agent/skills/atomic-skills-<skill>/` | Markdown | Tested |
| Codex | `codex` | `.agents/skills/atomic-skills/` | Markdown | Tested |
| OpenCode | `opencode` | `.opencode/skills/atomic-skills/` | Markdown | Theoretical |
| GitHub Copilot | `github-copilot` | `.github/skills/atomic-skills/` | Markdown | Theoretical |
| Grok Build | `grok` | `.grok/plugins/atomic-skills/skills/` | Markdown | Tested |
[IDES_TABLE_END]: #

## Skills

Compact index (name · one-liner · Iron Law).

**Dual docs view (intentional):** the product docs site ([online](https://atomic-skills.henryavila.com/) or offline `site/dist/` via `npm run generate-site`) is the **canonical human product surface** (modules and long skill write-ups). Generated Markdown under [`docs/skills/`](docs/skills/) is a **secondary** offline / agent / GitHub-browsing reference, kept drift-checked by `npm run generate-skill-docs` (still part of `npm run check-docs`). Engineering archive paths (`docs/kb/`, `docs/design/`, plans, audits) are not product docs and are not published on the site.

[VERSION_NOTE_START]: #

[VERSION_NOTE_END]: #

[SKILLS_TABLE_START]: #
| | Skill | One-liner | Iron Law |
|-|-------|-----------|----------|
| 🔧 | [`fix`](docs/skills/fix.md) | Diagnose root cause → write test → fix → verify | `NO FIX WITHOUT ROOT CAUSE.` |
| 💾 | [`save-and-push`](docs/skills/save-and-push.md) | Scan for secrets, group commits, save learnings, push safely | `NO PUSH WITHOUT FRESH VERIFICATION.` |
| 🚀 | [`release`](docs/skills/release.md) | Chooser plans bump; ship GH Release; npm stage+2FA only | `NO BUMP WITHOUT THE CHOOSER.` |
| 🔍 | [`review-plan`](docs/skills/review-plan.md) | Adversarial plan review by another model family, plus a ground-truth mode | `NO APPROVAL WITHOUT EVIDENCE.` |
| 🔬 | [`review-code`](docs/skills/review-code.md) | Adversarial code review by another model family | `NO APPROVAL WITHOUT EVIDENCE.` |
| 📝 | [`prompt`](docs/skills/prompt.md) | Generate a self-contained prompt with exact paths and guardrails | `NO PROMPT WITHOUT CODEBASE ANALYSIS.` |
| 🎯 | [`hunt`](docs/skills/hunt.md) | Adversarial tests from the spec, not the code — depth over breadth | `NO HUNT WITHOUT BOUNDED SCOPE.` |
| 🚀 | [`parallel-dispatch`](docs/skills/parallel-dispatch.md) | Dispatch a task list to N parallel sessions with verified isolation | `NO LAUNCH WITHOUT MECHANICAL SCOPE ISOLATION.` |
| 👁️ | [`parallel-dispatch-audit`](docs/skills/parallel-dispatch-audit.md) | Verify each batch deliverable on disk; fix or escalate with evidence | `NO CONCLUSION WITHOUT EVIDENCE FROM DISK.` |
| 💡 | [`brainstorm`](docs/skills/brainstorm.md) | Interview, research, debate --gate, then critic-gated design.md | `NO PLAN WITHOUT AN APPROVED DESIGN.` |
| 🎨 | [`design-brief`](docs/skills/design-brief.md) | Generate DS + screens prompts for a design agent, contamination-free | `NEVER SILENCE BEHAVIOUR OR PHILOSOPHY — SILENCE IS FOR VISUAL FORM ONLY.` |
| 🎭 | [`debate`](docs/skills/debate.md) | Roundtable of independent subagent personas for divergent thinking | `NO SYNTHESIS WITHOUT INDEPENDENT VOICES.` |
| ✅ | [`verify-claim`](docs/skills/verify-claim.md) | No success claim without fresh verification — run it, cite it | `NO SUCCESS CLAIM WITHOUT FRESH VERIFICATION.` |
| 🧠 | [`init-memory`](docs/skills/init-memory.md) | Consolidate scattered memory into .ai/memory/ and wire it to the IDE | `NO DELETION WITHOUT CONFIRMED BACKUP.` |
| 📦 | [`audit-delivery`](docs/skills/audit-delivery.md) | Intent-vs-delivered system audit with residual hunt and reaudit gate | `NO DELIVERY CLAIM WITHOUT INTENT MATRIX + RESIDUAL HUNT + REAUDIT.` |
| 🤝 | [`delegate`](docs/skills/delegate.md) | The orchestrator writes the card and judges; cheap executors do the work | `THE ORCHESTRATOR CREATES AND VALIDATES; EXECUTORS ACT; NOTHING RUNS BEFORE THE USER CONFIRMS THE MODEL.` |
| 📊 | [`progress`](docs/skills/progress.md) | Derive project percentages from a committed map, merges and delegate runs | `NO PERCENTAGE WITHOUT A COMMITTED MAP AND GIT EVIDENCE.` |
| 🚧 | [`quality-gate`](docs/skills/quality-gate.md) | One gate, debt that only goes down, strong confirmed from outside | `A DIMENSION IS STRONG ONLY WHEN IT IS DECLARED, ENFORCED, FOLLOWED AND CONFIRMED FROM OUTSIDE.` |
| 📦 | [`batch`](docs/skills/batch.md) | Run the approved leva, close it on evidence, then stop for /clear | `NO LEVA STARTS WITHOUT THE OWNER'S YES AND NONE CLOSES WITHOUT THE CHECK; AT THE END, STOP.` |
| 🎛️ | [`workstream`](docs/skills/workstream.md) | The one place the operator is asked: decisions, leva approval, pull requests | `THE OPERATOR SPEAKS; THE AGENT RECORDS; THE RUNNER DECIDES.` |
| 🔀 | [`integrator`](docs/skills/integrator.md) | Merge ready PRs into one gated, reviewed integration PR for the queue | `NO QUEUE LABEL WITHOUT A GREEN GATE, AND NO PULL REQUEST CLOSED UNLESS ITS HEAD IS IN THE BASE BRANCH.` |
[SKILLS_TABLE_END]: #

[SKILL_DETAILS_START]: #

[SKILL_DETAILS_END]: #

[MODULES_START]: #

[MODULES_END]: #

## License

MIT · [npm](https://www.npmjs.com/package/@henryavila/atomic-skills) · [GitHub](https://github.com/henryavila/atomic-skills)

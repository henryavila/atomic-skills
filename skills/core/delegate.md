This skill is for the orchestrator. An agent holding a task or review card is the executor or reviewer: do the card’s work yourself, without opening this skill, delegating again or asking for confirmation.

The runner requires Python 3.9 or later on macOS or Linux.

Keep the orchestrator for the two things only it should do here — **create** the task card and **validate** the result — and hand every action (implementing, fixing, mechanical edits, scripted checks) to an external executor: OpenCode (`opencode`), Codex (`codex`), or Antigravity (`agy`). Every run is measured and appended to one audit log, so the skill can be judged and improved from data.

If {{ARG_VAR}} was provided, treat it as the task or list of tasks to delegate (ids, a plan file, or a description). If not, ask the user what to delegate.

## Iron Law

THE ORCHESTRATOR CREATES AND VALIDATES; EXECUTORS ACT; NOTHING RUNS BEFORE THE USER CONFIRMS THE MODEL.

Do not implement the task yourself "because it is small", and do not hand it to a subagent of your own model family. The one exception is a route the operator set to `orchestrator`: then you are its executor (see "When the route is `orchestrator`"), and the gate and the review of another family still decide. The model choice decides cost and quota, so the user approves it per batch. An executor's report is a claim, not evidence: only the gate you run on the host and the review decide.

<HARD-GATE>
About to edit product code yourself, or to hand it to a subagent of your own model family to implement or fix? STOP — write a card and delegate, unless the executor route of that card is `orchestrator`.
About to run an executor outside a workstream without having shown the batch table and received an explicit yes in this conversation? STOP.
About to run a card in a repository with an open workstream, without an open leva and its approved route? STOP — send the operator to `/atomic-skills:workstream start`. With them, run without asking again; the runner refuses a card the approval does not cover.
About to record `gate_host: pass` from the executor's own words? STOP — run the gate yourself or record `not_run`.
</HARD-GATE>

## Where the detail is

The rules here are enough to choose and to run the loop. Before you act on a subject below, read its file: options, refusals and record fields are only there.

| File | Read it when | What it holds |
|---|---|---|
| `{{ASSETS_PATH}}/delegate-routing.md` | you choose an executor, a reviewer or the cheap reviewer, a provider limit or a login stops one, or the user names Savant or Muse | roles, profile table, routing by role, quotas, peak hours, cheap reviewer grants, sandbox |
| `{{ASSETS_PATH}}/delegate-cards.md` | you prepare the batch table, a worktree or a card (steps 1 to 3) | table columns, worktree place, what a card must say, card size, CI gate |
| `{{ASSETS_PATH}}/delegate-pipeline.md` | before the first `pipeline` of the session, when the route is `orchestrator`, or when a pipeline ends in anything but `clean` | every step, `watch`, scope, gate, severity, outcomes, exit codes, pending review, verdict |
| `{{ASSETS_PATH}}/delegate-run.md` | you use standalone `run`, a run stalled, timed out or was lost, or you need `--resume` or `--milestone` | time limits, checkpoint and resume, orphans, output files, retries |
| `{{ASSETS_PATH}}/delegate-workstream.md` | the repository has an open workstream, or you use any `workstream` command | every command and refusal, hooks, levas, item types, card states |
| `{{ASSETS_PATH}}/delegate-log.md` | several orchestrators share the machine, a run waits for a slot, or you record usage, an exception or read `report` | slots, queues, long limits, `pause`, log records |
| `{{ASSETS_PATH}}/delegate-access.md` | a card needs network, git, a server or a command its executor may not have | access per role and CLI, `--access strict`, prompt size |
| `{{ASSETS_PATH}}/delegate-remote.md` | you pass `--host`, or use `remote-clean` or `remote-gc` | sync, failures, checkouts kept on the host, disk floor |
| `{{ASSETS_PATH}}/delegate-config.md` | you read or change a default route, or a config file is refused | layers, keys, `config` commands |
| `{{ASSETS_PATH}}/delegate-review.md` | `review-code` or `review-plan` needs its reviewer | the `review` command |

## Routing in short

- **Executor:** `hy4-flash` for every role and every card, then `flash`, `savant`, `codex`, `agy`. Do not retry a failed `hy4-flash`: switch. The operator's configuration can change the route, `orchestrator` included.
- **Reviewer:** never of the family that wrote the code. The model's family counts, not the CLI's, and it includes code you wrote yourself. `flash-review` reads `hy4-flash` work first and `hy4-flash-review` reads `flash` work first; then `savant-review`, `codex-review`, `agy-review`, `agy-sonnet-review`.
- **Cheap reviewer:** only when every default reviewer is out of quota, only with the operator's yes, and one only, never two on the same diff.
- **Muse** never by default: only when the user asked for it by name, after the warning, with `--allow-muse`.
- **Risk:** `--risk high` for a card that leaves a design decision open or touches concurrency, security, a migration, data, or a diff above 300 lines.
- **Review class:** `--review-class fidelity` for a screen against a design or a document against its source; `mechanical` for mechanical work; `logic` otherwise.
- Before every batch table run `python3 {{ASSETS_PATH}}/delegate.py route --role <role>` and `python3 {{ASSETS_PATH}}/delegate.py status`. They show who can run now, the limits in force and the warnings. Relay a login or install instruction word for word; do not run it yourself.
- On `provider_limit` do not retry that executor. A profile outside the approved route needs a new yes.

## The loop

1. **Batch table and confirmation.** Inside a workstream this step belongs to `/atomic-skills:workstream start`. With an open workstream and no open leva with an approved route, send the operator there and launch nothing; with one, skip the table and run. Outside any workstream, show one table and wait for an explicit yes:

   | # | Task | Role | Route | Review route | Cheap reviewer | When |
   |---|---|---|---|---|---|---|

   The yes covers every profile in the route and the one fix round per task. The user approves the whole batch at once: do not stop to ask between steps or rounds. A new batch needs a new yes.

2. **Isolate.** Commit your own work first. One worktree per task in `<repo>-delegate/<slug>`, cut from the integration branch, with its dependencies installed. Two executors never share a worktree.

3. **Write the card.** A bug opens `atomic-skills:fix` first: it finds the root cause and a test that fails, and the card carries both. Start from `{{ASSETS_PATH}}/card-template.md`, and the review card from `{{ASSETS_PATH}}/review-card-template.md`. One subject per card, at most five numbered requirements, a delivery of about 300 lines at most. State the rule by its result; name files, tests and what must not change. Never tell the reviewer which severity to give.

4. **Pipeline (executor, host gate, cross-family review)**, in one call:

   ```bash
   python3 {{ASSETS_PATH}}/delegate.py pipeline --id <ID> --task "<short title>" --role implement \
     --cwd <worktree> --card <card.md> --route hy4-flash,flash,savant,codex,agy \
     --gate "<gate shell command>" --review-card <review.md> \
     --review-route <every usable reviewer `route` prints> --review-class <class> \
     --files '<pattern>' --confirmed
   ```

   - In a workstream, run `pipeline --workstream <id> --item <item>` instead: it takes these values from the card and the approval.
   - Launch it as a background command and wait for it to end: do not poll `status` or the output files. Never detach inside the command (`nohup`, `&`, `disown`, `setsid`).
   - Never end your turn while a pipeline, run or pull request you depend on is still going, unless a background command will end when it does (`delegate.py watch` for several, or for a pull request).
   - Read `<ID>.summary.md` when it ends, not the full outputs. Exit 0 is `reviewed` or `fixed`; 3 is `paused`; anything else was not delivered clean.
   - A file outside `--files` ends as `scope_violation` after the gate and the review: read both, then decide whether the file stays. A `--forbidden-path` file stops it before the gate.
   - With the `orchestrator` route you write and commit the code in the worktree first; the same command then runs the gate and the review. On `fix_needed`, fix the majors only, commit, and run `pipeline --fix-done --id <ID>` once.
   - On `review_pending`, change nothing in the worktree and run `review-pending --id <ID> --confirmed` when a reviewer is back.

5. **Fix round.** One review per task and at most one fix round, run by the pipeline; you do not open one. Only a computed `major` opens it; ask for a new yes only for a profile outside the approved route. What is left is recorded and shown to the user, never looped. Collect mediums and minors into one cleanup card at the end of the batch, or leave them recorded.

6. **The verdict is recorded by the pipeline**, failures included. Use `record` only for a standalone `run` or to correct a verdict. `--gate-host` is what you observed; `--gate-claim` is what the executor said. After you check the majors in the code, record `--majors-confirmed` and `--majors-false`.

   **Done means the user sees it.** Before you call work done, look at the result where the user meets it: the open screen, the answer of the command they type, the file they receive, the version they install. A change with no such surface is checked at the output its caller reads. A green test, an exit 0, a merged pull request or a log line is an indirect sign: report it as what it is, never as the result. If you cannot look, say what nobody has seen yet and who can look.

7. **Hand off.** Push the branch and open the PR. Whether a green PR is merged without asking is the project's rule; ask when there is none.

Answer every `QUESTION |` line of an executor's report with a new card, or take it to the owner; never let one stand as a decision. When a batch ends, nothing stays armed: no `watch`, no background command, no new front.

**Always:** run `workstream next` at the start of a turn and after every action in a workstream, and register each new demand with `workstream add`. Never raise `DELEGATE_MAX_*` without the user's explicit approval. Never edit or delete lines of the audit log. Never record a cheap reviewer grant without the user's explicit yes in this conversation. The orchestrator reviews only on escalation: auth, money, data deletion, a migration, or when the user asks.

## What this skill does not do

- No plan, no phases, no state machine, no dashboard: a card, a run, a gate, a review, at most one fix round, a record.
- It does not choose the tasks. Bring a list. Cards that run at the same time have no file in common and do not use what the other changes; search for it before you start them together.
- It does not let an executor push, merge, touch another worktree, or run destructive git commands. Put that in every card.

## Red flags

- "It's a two-line change, I'll just do it." — That is how orchestrator usage creeps back. Card it; `hy4-flash` exists for this.
- "The executor says the tests pass." — Record that as `--gate-claim`. Run the gate.
- "The review found nothing." — Possible, but check who reviewed and that they read the diff range: a clean review from Muse is not evidence (it passed 32 of 39 diffs clean, and 12 of those had a major another reviewer found), which is why no route names it.
- "Muse is free right now, let it take this." — No route names Muse. It runs only when the user asked for it by name, after the warning, with `--allow-muse`.
- "Every reviewer is out of quota, I'll run Sonnet and Haiku to be safe." — One cheap reviewer, never two: `route --risk` picks it, and the runner refuses a route with both.
- "Hy4 flash failed, I'll run it again." — Do not retry `hy4-flash`; switch to `flash`, `savant`, `codex` (or follow the routing table); ask for a new yes if the fallback is outside the approved route.
- "Flash can review this, it's cheap." — It can, when another family wrote the code, and it is the first reviewer of Hy4 flash work. It is also the slowest reviewer (about an hour on a 600-line diff, against minutes for the others), so prefer `codex-review` when the author is not Codex and time matters; and in a review card for code that sends signals or manages process groups, forbid probes that signal processes — a Flash review run was killed by its own probe.
- "The documentation says it, so the code must do it." — Documentation written by an executor has stated flags, defaults and exit codes the code contradicts. Check every behavioural statement in a docs diff against the code; a contradiction is a `doc-false` finding.
- "The final grep is green." — A text check is evidence, not the target. If a check can only pass by renaming a field or rewording a line, stop and report; a reviewer must look for code or tests changed only to satisfy the card's own check.
- "I'll log it later." — The runner already wrote the `run` row, and a pipeline writes its verdict; an id without a verdict shows up in the report as "no verdict".
- "I'll keep this demand in mind." — Do not: add it with `workstream add`; the workstream, not your memory, is where you read what is next.
- "One more round will close it." — From the third round on, clean reviews do not get more frequent; more rounds only spend executor hours. The pipeline runs one fix round; an open major after it goes to the user.
- "I'll write another card for that finding." — After two new cards of yours on the same finding, the user decides, not a third card. This counts the cards you write, not the runner's one fix round per card: in a batch of 2026-12-11 one screen took 6 to 8 runs because the orchestrator kept writing new cards about it.

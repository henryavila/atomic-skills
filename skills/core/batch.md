A leva (batch) is one closed set of delegate cards that one orchestrator session runs inside a workstream that lasts. The owner approves it once, in `/atomic-skills:workstream start`, which shows the batch table, opens the leva and approves its route; this skill runs it, and it ends when every card has a verdict, the package pull request is open or merged and nothing runs in the background. Then the session gives the fixed line and stops; the owner runs `/clear` and calls `/atomic-skills:workstream start` for the next leva. Every rule of `atomic-skills:delegate` applies (cards, routes, gate, cross-family review, audit log); this skill only carries the approved leva to its close.

If {{ARG_VAR}} was provided, treat `close` as the close step and anything else as the run step. If not, run the leva the workstream says is open.

## Iron Law

NO LEVA STARTS WITHOUT THE OWNER'S YES AND NONE CLOSES WITHOUT THE CHECK; AT THE END, STOP.

The yes is the one `/atomic-skills:workstream start` recorded: it covers one leva, its cards, its route and its one fix round per card, and is not asked for again. The check is the runner's, not your reading: `workstream batch close` refuses while a card has no verdict, a card runs (even a dropped one), an event file cannot be read, or the package pull request of a leva opened with `--package-branch` is neither open nor merged. After the fixed line, the turn ends: no next leva, no new card, no `clear_session`.

<HARD-GATE>
About to launch a card with no open leva, or outside the approved route? STOP — send the owner to `/atomic-skills:workstream start`.
About to show the table again or ask for a yes to what `start` approved? STOP — run the card.
About to say the leva is over without `workstream batch close` printing `LEVA <n> FECHADA. Agora: /clear`? STOP — run the close and quote it.
About to start the next leva, or a finding from outside, in the same session after the fixed line? STOP — it goes to the next leva of the living state.
</HARD-GATE>

## The living state

The front keeps one living state file (the file the project reads first after a `/clear` or a compaction). The leva's card list, each card's state, the usage readings and the "next leva" section live there, not in a second file. `workstream batch open --state <path>` records its path, and the `SessionStart` hook prints it with the skill to call, this one for an open leva and `/atomic-skills:workstream start` after a closed one, whatever the session id is after the `/clear`.

The workstream's `--home` must be a worktree of its own for the orchestration, never the package branch: the runner commits one event per change there. Like every worktree of the flow it lives in `<repo>-delegate/<slug>` beside the primary tree, for example `/code/shop-delegate/ws`. `workstream init --create-home` cuts it there.

## Run

1. Read `python3 {{ASSETS_PATH}}/delegate.py workstream status --json` and `workstream next`.
   - **No open workstream** in this repository: a leva lives in one. Send the owner to `/atomic-skills:workstream init`, and stop.
   - **No open leva**, no `approval`, or `next` asks for `approve_route`: nothing was approved for these cards. Send the owner to `/atomic-skills:workstream start`, which shows the table, and stop. Never show the table, open the leva or approve the route from here.
   - **An open leva with its route approved**: go on. This is so in a new session after `/clear` too.
2. Read the living state file the leva names (`batch.state_file`); create it when the leva is the first one and the file is missing.
3. Run the cards as `atomic-skills:delegate` says, from what `next` prints, without a table and without a yes. A card whose executor route is `orchestrator` is written and committed by you, in its worktree, before its pipeline starts; when it ends as `fix_needed`, fix only the majors, commit and run the `pipeline --fix-done` line `next` prints. Such a card has no verdict until then, so the leva does not close. The runner refuses a card the approval does not cover, and `next` then asks for `approve_route`: send the owner to `/atomic-skills:workstream start` for it, and let the cards already running end. A card that ends `gate_failed_on_base` is not yours to fix: the base needs a card of its own.

What waits for the owner while the leva runs (a decision, a push, a merge) is answered in `/atomic-skills:workstream` (`decide`, `pr`), never by a question of this skill.

During the leva, a finding from outside its cards goes to the living state's "next leva" section, where it never blocks the close; an `inbox` item added now belongs to the leva, so `next` asks for its triage first and the close waits for it. `python3 {{ASSETS_PATH}}/delegate.py workstream batch usage --weekly-pct <n> [...]` records a reading between the two ends, and `status` and `next` say when the leva spent more than its budget. The budget never blocks anything: it tells you to stop adding.

## Close

1. Wait until nothing runs: no card pipeline, no background task, no `watch`. A `/clear` the owner types kills a background task, and the app's `clear_session` refuses a session that still has one, so the leva never ends with work in the background.
2. Update the living state file: each card's verdict, the package pull request and what goes to the next leva.
3. For a package in a project with a quality gate, run `workstream batch gate` on its final commit, as `{{ASSETS_PATH}}/workstream-checks.md` says. Then read the meter again and close:

   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream batch close --weekly-pct <n> [--context-pct <n>] [--context-tokens <n>] [--tokens <n>]
   ```

   It exits 1 and names the reasons while a card of the leva has no verdict, a card runs (a dropped card whose process is alive too), the package pull request is missing (`gh` is read here), no green `full` gate is on the final commit, or the debt rose. It checks the package pull request only for a leva opened with `--package-branch`, and says so when there is none: open every leva that produces code with it; a leva of decisions or reviews has no package. An unreadable event file refuses even `--force`: fix or restore it first. Fix the cause; `--force --message <id> --reason <why>` closes anyway, carries the leva's own open cards and records `forced`; only the owner asks for it, and `<id>` is the captured message where they did, used once. Items outside the leva that are not in a terminal state (a card whose run failed included) and untriaged inbox messages are carried to the next leva and printed.
4. Quote the last line it prints, `LEVA <n> FECHADA. Agora: /clear`, as the last line of your answer, and end the turn.

The `Stop` hook says the same thing without blocking: while a leva is open and nothing runs, it shows the leva's progress once per session, and the fixed line once when the check passes. It reads the package pull request only from what the last `status`, `next` or `batch close` stored.

With several queues in one project, give each queue its own session and leva, or `/clear` only after all of them closed.

## Reading subagents

A subagent that reads, audits or checks images for the leva runs on `model: sonnet` with a narrow brief (the files, the question, the answer's form), or is the same agent continued with `SendMessage`. The orchestrator's own model writes the cards, and the code of the cards whose route is `orchestrator`.

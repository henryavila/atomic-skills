A leva (batch) is one closed set of delegate cards that one orchestrator session runs inside a workstream that lasts. It starts with the batch table and the owner's yes, and it ends when every card has a verdict, the package pull request is open or merged and nothing runs in the background. Then the session gives the fixed line and stops; the owner runs `/clear` and calls this skill again for the next leva. Every rule of `atomic-skills:delegate` applies (cards, routes, gate, cross-family review, audit log); this skill only opens and closes the leva.

If {{ARG_VAR}} was provided, treat `close` as the close step and anything else as the open step. If not, open the next leva, or resume the one the workstream says is open.

## Iron Law

NO LEVA STARTS WITHOUT THE OWNER'S YES AND NONE CLOSES WITHOUT THE CHECK; AT THE END, STOP.

The yes covers one leva: its cards, its route and its one fix round per card. The check is the runner's, not your reading: `workstream batch close` refuses while a card has no verdict, a card runs (even a dropped one), an event file cannot be read, or the package pull request of a leva opened with `--package-branch` is neither open nor merged. After the fixed line, the turn ends: no next leva, no new card, no `clear_session`.

<HARD-GATE>
About to launch a card before the owner said yes to this leva's table in this conversation? STOP — show the table and wait.
About to say the leva is over without `workstream batch close` printing `LEVA <n> FECHADA. Agora: /clear`? STOP — run the close and quote it.
About to start the next leva, or a finding from outside, in the same session after the fixed line? STOP — it goes to the next leva of the living state.
</HARD-GATE>

## The living state

The front keeps one living state file (the file the project reads first after a `/clear` or a compaction). The leva's card list, each card's state, the usage readings and the "next leva" section live there, not in a second file. `workstream batch open --state <path>` records its path, and the `SessionStart` hook prints it with the hint to call this skill, for the open leva or the last one closed, whatever the session id is after the `/clear`.

The workstream's `--home` must be a worktree of its own for the orchestration, never the package branch: the runner commits one event per change there. Like every worktree of the flow it lives in `<repo>-delegate/<slug>` beside the primary tree, for example `/code/shop-delegate/ws`. `workstream init --create-home` cuts it there.

## Open

1. Read the living state file and `python3 {{ASSETS_PATH}}/delegate.py workstream next`. A leva already open is resumed: show its table again and go on from `next`, without a new `batch open`.
2. Pick the cards of the leva from the living state's "next leva" section and the items the last leva carried. Keep it small: each card has to reach a verdict in this session.
3. Show the batch table of `atomic-skills:delegate` with one row per card: task, role, model, executor (the route) and reviewer (the review route), plus the cheap reviewer when there is one. Read the weekly percentage and the context from the host's meter (`get_usage`).
4. Record the start and wait for the yes:

   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream batch open <n> --state <living state file> \
     [--package-branch <branch>] [--budget-tokens <n>] [--budget-weekly-pct <n>] [--item <id>]... \
     --weekly-pct <n> [--context-pct <n>] [--context-tokens <n>] [--tokens <n>]
   ```

   The items the last leva carried are adopted; `--item` adopts another open one. An item added while the leva is open belongs to it.
5. Stop the turn and wait for the owner's explicit yes. `/atomic-skills:workstream` is the owner's central surface and hands off explicitly here; in the orchestrator context, `/atomic-skills:batch` owns the batch table + yes, `workstream batch open`/`usage`/`close`, and registers the route with `workstream approve --message <id>` using the captured yes message (from hook or `workstream say`), then runs the cards as `atomic-skills:delegate` says (`/atomic-skills:workstream` never runs `approve` or `batch`).

During the leva, a finding from outside its cards goes to the living state's "next leva" section, where it never blocks the close; an `inbox` item added now belongs to the leva, so `next` asks for its triage first and the close waits for it. `python3 {{ASSETS_PATH}}/delegate.py workstream batch usage --weekly-pct <n> [...]` records a reading between the two ends, and `status` and `next` say when the leva spent more than its budget. The budget never blocks anything: it tells you to stop adding.

## Close

1. Wait until nothing runs: no card pipeline, no background task, no `watch`. A `/clear` the owner types kills a background task, and the app's `clear_session` refuses a session that still has one, so the leva never ends with work in the background.
2. Update the living state file: each card's verdict, the package pull request and what goes to the next leva.
3. Read the meter again and close:

   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream batch close --weekly-pct <n> [--context-pct <n>] [--context-tokens <n>] [--tokens <n>]
   ```

   It exits 1 and names the reasons while a card of the leva has no verdict, a card runs (a dropped card whose process is alive too), or the package pull request is missing (`gh` is read here). It checks the package pull request only for a leva opened with `--package-branch`, and says so when there is none: open every leva that produces code with it; a leva of decisions or reviews has no package. An unreadable event file refuses even `--force`: fix or restore it first. Fix the cause; `--force` closes anyway, carries the leva's own open cards and records `forced`, and only the owner asks for it. Items outside the leva that are not in a terminal state (a card whose run failed included) and untriaged inbox messages are carried to the next leva and printed.
4. Quote the last line it prints, `LEVA <n> FECHADA. Agora: /clear`, as the last line of your answer, and end the turn.

The `Stop` hook says the same thing without blocking: while a leva is open and nothing runs, it shows the leva's progress once per session, and the fixed line once when the check passes. It reads the package pull request only from what the last `status`, `next` or `batch close` stored.

With several queues in one project, give each queue its own session and leva, or `/clear` only after all of them closed.

## Reading subagents

A subagent that reads, audits or checks images for the leva runs on `model: sonnet` with a narrow brief (the files, the question, the answer's form), or is the same agent continued with `SendMessage`. The orchestrator's own model writes the cards.

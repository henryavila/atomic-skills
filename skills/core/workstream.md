This skill is the operator's single conversational surface over the workstream runner. It is a thin adapter: it reads JSON state from the runner, presents the panel and operator queue, and records what the operator says through the allowed workstream commands. It is the only place where the operator is asked: a workstream is created, a leva and its route are approved, and each push, merge and cleanup is answered here. `/atomic-skills:batch`, `/atomic-skills:delegate` and the review skills work inside the workstream and do not ask again for what was approved here.

If `{{ARG_VAR}}` was provided, inspect its first token:
- `init` — create a workstream: goal, done-when and home, after the operator confirms them.
- `status` (or absent `{{ARG_VAR}}`) — show the panel and operator queue only; start nothing.
- `decide` — present open decisions (question, options, recommendation), wait for the operator's literal reply, capture a fresh single-use message id (hook or `workstream say`), and record `workstream decide`.
- `triage` — show untriaged messages, `inbox` items, and loose ends, propose destinations, confirm, and run `workstream triage` (plus `workstream add` when creating an item).
- `add` — add an operator demand (`inbox`, `decision`, `operator_task`, or `wait`), defaulting to `--next` while a leva is open.
- `edit` — change the question, options or recommendation of a decision nobody answered yet.
- `policy` — show the policy (what the agent does alone, parallel cards, push, message storage) and change it with the operator's explicit yes.
- `start` — show the batch table, wait for the yes, open the leva and approve its route, then run `atomic-skills:batch`; or resume the open leva.
- `pr` — show what waits for the operator on each pull request and answer it with one yes per step.
- `wait-ci` — wait for the pull requests of delivered cards, only when the operator asks.
- `close` — mark items `done` or `drop` as requested, pre-check readiness, and run `workstream close` only on explicit owner request.
- Any other token (including `approve`, which is not accepted and is not a flow) — show the eleven valid flows (`init`, `status`, `decide`, `triage`, `add`, `edit`, `policy`, `start`, `pr`, `wait-ci`, `close`) as help and ask the operator what they want to do via {{ASK_USER_QUESTION_TOOL}}; never guess.

## Iron Law

THE OPERATOR SPEAKS; THE AGENT RECORDS; THE RUNNER DECIDES.

<HARD-GATE>
- Never run `pipeline`, `run`, `record`, `resume`, `kill`, `merge`, or `workstream batch usage/close`, and never select or switch a workstream by mutable session binding (never use `workstream bind`).
- Never run `workstream batch open` or `workstream approve` outside `start`, or before the operator's explicit yes to the table shown there.
- Never run `workstream advance` without `--message` and `--step`, outside `pr`, or before the operator's explicit yes to that one step of that one card.
- Never run `workstream decide`, `workstream approve` or `workstream advance` without an explicit operator message from this conversation and a fresh, single-use captured message id (from the hook or `workstream say`): never reuse an old, already consumed, or already triaged id, and never fabricate or invent a message id.
- In the no-hook path, pass only the literal text of the operator's current message to `workstream say --text`, and pass only the captured id to `--message`.
- Never run `workstream policy set` without the operator's explicit yes to the exact change in this conversation: the policy decides what the agent pushes and merges alone and whether the operator's words are committed.
- Never answer a decision for the operator; always show the question, options, and recommendation before deciding.
- Never edit events, `STATUS.md`, cards, or `inbox.jsonl` by hand; only the runner writes workstream state.
- Never start or continue a leva automatically or in the background; `start` runs only when the operator asks for it.
- Never pass `--force` or run `workstream close` without an explicit owner request; a runner refusal is the answer — show the refusal reason and stop without bypassing it.
- Always show the approved route (executor, review route, cheap reviewer, and any Muse or risk warning) in the panel; showing it approves nothing.
- If the first token of `{{ARG_VAR}}` is unknown (including `approve`), show the help list of valid flows and ask the operator; never guess.
</HARD-GATE>

## Workstream Resolution (Fixed Binding Only)

Workstream resolution is read-only and follows this fixed order:
1. Explicit `--workstream <id>` on the command.
2. The open workstream whose registered `home` is the current git worktree, else whose registered `branch` is checked out.
3. `ATOMIC_SKILLS_WORKSTREAM` environment variable, which `SessionStart` writes from the session binding.
4. A closed workstream whose `home` or `branch` matches in the same way.
5. The single open workstream when nothing above matches.

The `UserPromptSubmit` hook agrees with this order: with several workstreams open, a message goes to the open one of the folder it was typed in, then to the one the session is bound to. When there is neither, the hook prints one line saying the message was NOT captured: tell the operator, ask which workstream it belongs to and record it with `workstream say --workstream <id> --text "<literal message>"`.

If nothing matches and multiple workstreams are open, the runner exits 2 and lists the open workstream ids. Show that refusal directly without guessing; to target another workstream, run from its worktree or branch, or pass `--workstream <id>` explicitly on that command. Never use `workstream bind` to select or switch workstreams.

Step 4 matches a closed workstream, so it can still be read. Every write to it (`say`, `add`, `edit`, `triage`, `decide`, `policy set`, `approve`, `card`, `advance`, `done`, `drop`, `batch open|usage|close`) exits 2 with `workstream "<id>" is closed`: show the refusal and ask which open workstream the operator means, then pass `--workstream <id>`.

To discover all registered workstreams (open and closed) locally without calling `gh` or mutating state, use {{BASH_TOOL}}:

```bash
python3 {{ASSETS_PATH}}/delegate.py workstream list --json
```

To see every open workstream at once with how much waits for the operator in each, use `overview` (local facts, no `gh`, no message or item text):

```bash
python3 {{ASSETS_PATH}}/delegate.py workstream overview --json
```

Each `overview` entry adds `readable` (false when the `home` was removed or is on another branch; `operator` is then `null`, and a workstream closed before its home went away cannot be told apart) and `operator` (`decisions`, `operator_tasks`, `inbox_items`, `untriaged_messages` and `approve_route`, true when a ready card only waits for the route approval).

Each `list` entry returns `id`, `open`, `home`, `branch`, `goal`, `done_when`, `bound` (true only when the current worktree or branch matches the fixed binding), and `batch` (`{id, open, can_close}` or `null`).

## Panel and Operator Queue

When showing the panel (`status` or absent `{{ARG_VAR}}`), gather state with {{BASH_TOOL}} using only read commands:

```bash
python3 {{ASSETS_PATH}}/delegate.py workstream status --json [--workstream <id>]
python3 {{ASSETS_PATH}}/delegate.py workstream next --json [--workstream <id>]
python3 {{ASSETS_PATH}}/delegate.py workstream inbox --json [--workstream <id>]
```

Present the panel from those JSON outputs:

1. **Workstream & Route**: show `goal`, `done_when`, `home`, `unpushed`, `skipped_events`, and `loose_ends` from `status --json`. When `approval` is present, show the approved executor `route`, `review_route`, `allow_claude_review` (cheap reviewer), and `allow_muse` / risk notice — display only.
2. **Operator Queue** from `next --json`:
   - Top-level `operator` entries (`decision` with `item`, `title`, `options`, `recommendation`; and `operator_task` with `item`, `title`; note that top-level `operator` entries carry no `actor` field).
   - Top-level `action` when `action.actor == "operator"` (such as `approve_route`, answered in `start`, or `ci_no_pr`, `ci_green`, `ci_merged`, `ci_closed`, `ci_unknown` and `integrated`, answered in `pr`).
   - Treat `parallel` as agent-only actions (`actor: "agent"`).
   - Display `outside` strictly as information (items, loose ends, or `actor: "operator"` notices outside the open leva).
3. **Untriaged Messages & Inbox Items**: read message text (`id`, `at`, `session`, optional `source`, `text`) and untriaged `inbox` items from `workstream inbox --json` (use `--all` only when inspecting history). Do not rely on `status` or `next` plain text for message content.
4. **Leva Readiness** from `batch` (`status --json` / `next --json`): show `id`, `open`, verdict counts (`with_verdict` of `items`), `state_file`, `spent` vs `budget` (and `over_budget`), and `can_close` with `reasons`. Quote the fixed line `LEVA <n> FECHADA. Agora: /clear` only when the runner itself actually prints it (from `batch close` or the `Stop` hook); never construct or emit it on your own.

## Flows

### `init`

1. Ask for what the operator has not said yet: the goal (one sentence), the done-when (what proves it is finished) and a short id. Propose wording, never invent a goal.
2. Read `{{ASSETS_PATH}}/workstream-checks.md`. Show what will be recorded and wait for the operator to confirm it: id, goal, done-when, home, the reviewers of the plan and the project's quality gate (`init ... --show` prints both and creates nothing). The home is a worktree of its own, `<repo>-delegate/<id>` beside the primary tree on the branch `workstream/<id>`, cut from `origin/main`; when the project integrates elsewhere, show the ref and pass `--integration-ref`.
3. After the confirmation, run:
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream init <id> --goal "<goal>" --done-when "<done-when>" --create-home [--integration-ref <ref>]
   ```
   A refusal (the id, path or branch exists, or the ref names no commit here) creates nothing: show it and ask.
4. The workstream starts with `push manual` and no `agent_does`, so every push, merge and cleanup waits for the operator in `pr`; `policy` changes that. `init` opens no leva: say that `add` records demands and `start` begins the work.

### `status` (or absent `{{ARG_VAR}}`)

Run the panel reads above and display the panel plus the operator queue. Do not modify state or start a leva.

### `decide`

1. Read `next --json` and `status --json` to list open `decision` items.
2. Show each target decision's question (`title`), `options`, and `recommendation` before taking input.
3. Wait for the operator's explicit reply in this conversation (use {{ASK_USER_QUESTION_TOOL}} or wait for their message).
4. Obtain a fresh single-use message id for this reply:
   - If the `UserPromptSubmit` hook already captured the reply in this turn (`workstream <id>: captured as <m-id>; ...`), use that fresh `<m-id>`.
   - Otherwise (no hook), capture the operator's exact current message text via {{BASH_TOOL}}:
     ```bash
     python3 {{ASSETS_PATH}}/delegate.py workstream say --text "<literal operator reply>" [--workstream <id>]
     ```
5. Record the decision using that fresh single-use `<m-id>`:
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream decide <item> --answer "<answer>" --message <id> [--workstream <id>]
   ```
6. Re-read `workstream status --json` and `workstream next --json` and confirm the updated state (`decided` and `triaged`). If the runner refuses a reused or unknown id, report the refusal and wait for a new operator message.

### `triage`

1. Run `workstream inbox --json` (and `status --json` / `next --json` for open items and `loose_ends`) to inspect untriaged messages, `inbox` items, and loose ends.
2. Show the untriaged messages (with their local text) and `inbox` items, propose a destination for each id (`--no-demand`, `--covered-by <item>`, `--other-workstream <id>`, or creating a new workstream item), and confirm with the operator via {{ASK_USER_QUESTION_TOOL}}.
3. Once confirmed, run `workstream triage` (batching ids that share the same destination) and `workstream add` (following the open-leva `--next` rule below when creating a new item):
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream triage <id1> [<id2>...] --no-demand|--covered-by <item>|--other-workstream <id> [--workstream <id>]
   ```

### `add`

Add an operator-level demand (`inbox`, `decision`, `operator_task`, or `wait`); writing execution cards and attaching card files belong to the orchestrator. `--id` and `--title` are required on every `add`: choose a short id that no item of the workstream uses yet.

1. Check `workstream status --json` first to see whether a leva is open (`batch.open === true`).
2. **When a leva is open, pass `--next` by default** and tell the operator the item is queued for the next leva / backlog (placed under `outside` so it does not block `batch close`):
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream add <type> --id <id> --title "<title>" --next [--workstream <id>]
   ```
   (Include required type options such as `--text`, `--option`/`--recommendation`, or `--until-date`/`--until-item`/`--condition`, and `--origin <msg-id>` when converting a captured message.)
3. Omit `--next` to enter the currently open leva **only** when the operator explicitly asks to place the item in the current leva, after warning them that adding it to the current leva blocks `batch close` until resolved.
4. Hook-captured messages (`inbox.jsonl`) while a leva is open are not tied to the `--next` backlog option: they stay untriaged in the local inbox, may trigger a once-per-chain `Stop` hook block until triaged, and—if still untriaged when the leva closes—are carried forward as `carried_messages` (requiring triage before `workstream close`, so triage them promptly).

### `edit`

Only for a `decision` that is still open; an answered or dropped one is refused, and so is any other item type.

1. Show the current question, `options` and `recommendation`, and the wording that would replace them. Wait for the operator's explicit request or confirmation.
2. Record only what changes; `--option` replaces the whole list, so pass every option:
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream edit <decision> [--title "<question>"] [--option "<a>" --option "<b>"] [--recommendation "<text>"] [--workstream <id>]
   ```
3. Show the new question before taking an answer. The runner refuses a message said before the change as its answer: capture a new one.

### `policy`

1. Show `policy` from `workstream status --json`: `max_parallel`, `push` (`manual` or `always`), `store_messages`, `agent_does`, `plan_review` with its route, `quality_gate` and `gate_setup`. Without a request to change it, stop there.
2. State the exact change and its effect: `push always` lets the agent push and open pull requests, `merge_on_green_ci` lets it merge, `remove_integrated_worktree` lets it delete integrated worktrees and branches, and `store_messages true` commits the operator's words to the repository. Wait for the explicit yes.
3. Capture that yes as in `decide` (hook id or `workstream say`) and record only the keys that change; `--agent-does` replaces the whole list and `--no-agent-does` empties it:
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream policy set [--max-parallel <n>] [--push manual|always] [--store-messages true|false] [--agent-does <name>]... [--no-agent-does] [--plan-review required|off] [--plan-review-route <profiles>] [--quality-gate <command>|none] [--gate-setup <command>] --message <id> [--workstream <id>]
   ```

### `start`

Only when the operator explicitly asks to start or continue a leva. Read `workstream status --json` and `workstream next --json` first.

**A leva is open** (`batch.open === true`): show its readiness summary (`can_close`, `reasons`, `state_file`, `spent`/budget, verdicts). When `approval` covers the route of every card still to run, go to step 7 with no table and no new yes. When it does not (a card came in with another route), do steps 2 to 7 for those cards without `batch open`.

**No leva is open:**

1. List the cards of the next leva: the items the last leva carried, the ones that wait outside it and what the living state file calls the next leva. A card that is not registered yet, or has no route, is prepared first as `atomic-skills:delegate` says (worktree, `workstream add card`, `workstream card`); preparing launches nothing and needs no yes. With no card at all, say so and stop.
2. Have the plan reviewed before the table, as `{{ASSETS_PATH}}/workstream-checks.md` says: write the plan, run the review it prints, correct the cards once, record the review. It needs no yes.
3. Show the batch table, one row per card. The routes are the ones on the item; the model is that of the first profile of the route, and for the route `orchestrator` it is the model of the session that runs the leva ("Claude"):

   | # | Task | Role | Model | Executor route | Review route | Cheap reviewer |
   |---|---|---|---|---|---|---|

   Below it, show the leva number, the living state file (`batch.state_file` of the last leva, or the path you propose for the first one), the package branch and the budget when there are any, every warning a profile of the route carries, and the result of the plan review: what you changed and what stays for the operator. "Cheap reviewer" is `none` or a named profile; the yes covers it, or a Muse profile, only when the table names it.
4. Wait for the explicit yes to this table. Asking for `start` is not that yes, and a changed table needs a new one. Then get the message id as in `decide`: the hook's `<m-id>` for that reply, or `workstream say` with its literal text.
5. Open the leva, with the weekly percentage read from the host's meter (`get_usage`) and one `--item` per card or item of the table that the last leva did not carry:
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream batch open <n> --state <living state file> --weekly-pct <n> [--package-branch <branch>] [--budget-tokens <n>] [--budget-weekly-pct <n>] [--item <id>]... [--workstream <id>]
   ```
6. Approve the route with that same yes. The last approval replaces the earlier one, so name every executor and reviewer profile of every card of the leva, not only the new ones:
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream approve --message <id> --route <profiles> --review-route <profiles> [--allow-claude-review] [--allow-muse] [--waive-plan-review] [--workstream <id>]
   ```
   If the runner refuses, show the refusal and stop: no card runs. The leva stays open and the message stays usable; `start` resumes here.
7. Run `atomic-skills:batch` in this conversation, or tell the operator to run it in a separate orchestrator session. It finds the open leva and its approved route, runs the cards and closes the leva without asking again. Where that skill is not installed (it is Claude Code only), say so before step 4 and open nothing.

### `pr`

A captured message or another card can hide a pull request in `next`, so read the cards from `workstream status --json`: each delivered card has `state`, and in state `ci` also `ci`, `url` and `number`. Show one line per card and what it asks of the operator:

| `state` / `ci` | What to show and ask |
|---|---|
| `no_pr` | "push the branch and open the pull request?" On the yes, `advance`. |
| `ci_pending` | The checks are running: nothing to answer. Offer `wait-ci`. |
| `ci_failed` | The checks failed: the orchestrator fixes them. Nothing to answer. |
| `ci_green` | "merge the pull request?" On the yes, `advance`. |
| `merged` | Merged on the host: run `git -C <home> fetch`, read the status again and go on with the row `integrated`. If the card is still `merged`, show the integration ref and ask. |
| `integrated` | "remove the worktree and delete the branch?" On the yes, `advance`. |
| `closed` | Only the facts and the choices: reopen it on the host, drop the card with a reason, or write a new card. |
| `unknown` | Only the facts (`gh` did not answer, or answered something unexpected) and the choices: read again, or check `gh auth status`. |

When the policy lets the agent take a step alone (`push always`, `merge_on_green_ci`, `remove_integrated_worktree`), show the step as the orchestrator's and do not ask for it.

One yes answers one step of one card. Ask, wait for the explicit reply, get its message id as in `decide`, and run:
```bash
python3 {{ASSETS_PATH}}/delegate.py workstream advance <item> --message <id> --step <step> [--workstream <id>]
```
`<step>` is the one the operator said yes to: `opened_pr` for `no_pr`, `merged` for `ci_green`, `cleaned` for `integrated`. The runner reads the state again and never takes another step. Exit 2 means the state calls for no step or now for another one, or the message is unknown or used; exit 1 means the step failed and the message is still usable. Show either one and stop; never merge, push or delete by another path.

### `wait-ci`

Only when the operator asks to wait for the checks. It reads pull requests through `gh`, writes nothing and never merges.

```bash
python3 {{ASSETS_PATH}}/delegate.py workstream wait-ci [--timeout <seconds>] [--workstream <id>]
```

Exit 2 means a pending pull request settled: the changed cards are on stderr as `<item> <value> <url>`; show them. Exit 0 with no output means nothing was pending, the time ended or `gh` did not answer: read `workstream status --json` and show each card's `ci` instead of saying the checks passed. A merge is answered in `pr`.

### `close`

1. If the owner asks to mark specific items resolved first, run:
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream done <item> --note "<note>" [--workstream <id>]
   python3 {{ASSETS_PATH}}/delegate.py workstream drop <item> --reason "<reason>" [--workstream <id>]
   ```
   (`done` accepts `wait` and `operator_task`; `drop` closes any open item with a reason.)
2. Pre-check readiness with `workstream status --json` and `workstream inbox --json` so any open items, untriaged messages, or loose ends are visible.
3. Run `workstream close` **only** when the owner explicitly asks to close the workstream:
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream close [--workstream <id>]
   ```
4. If the runner exits 1 and lists open items, untriaged messages, or loose ends, show that refusal as the answer and stop; never bypass it.

## Privacy and Audit Trail

- **Messages** captured by hook or `workstream say` keep their text only in the local `inbox.jsonl`, outside the repository, by default (`policy.store_messages: false`): the events of `decide`, `approve` and `advance --message` commit only the message id and its SHA-256 hash. `policy.store_messages: true` commits the `text` on those events too and shows `approval.text` in `status --json`. Locally, message text is printed only by `workstream inbox`, `workstream say --json` and the `Stop` hook block reason (80 characters); `status` and `next` show ids and counts. `{{ASSETS_PATH}}/delegate-workstream.md` has the fields.
- **`inbox` items** created with `workstream add inbox --text` commit their `text` in `item_created` and expose it in `status --json` and `inbox --json`, while `status`/`next` plain text and hooks omit item `text`.
- `workstream say` combined with single-use `--message`, recorded `source`/session/timestamp, and the `<HARD-GATE>` above provides a procedural consent audit trail (the CLI cannot cryptographically prove a human typed `--text`).

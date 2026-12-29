This skill is the operator's single conversational surface over the workstream runner. It is a thin adapter: it reads JSON state from the runner, presents the panel and operator queue, records explicit operator decisions and demands through the allowed workstream commands, and hands off explicitly to `/atomic-skills:batch` when the operator asks to start or continue a leva.

If `{{ARG_VAR}}` was provided, inspect its first token:
- `status` (or absent `{{ARG_VAR}}`) — show the panel and operator queue only; start nothing.
- `decide` — present open decisions (question, options, recommendation), wait for the operator's literal reply, capture a fresh single-use message id (hook or `workstream say`), and record `workstream decide`.
- `triage` — show untriaged messages, `inbox` items, and loose ends, propose destinations, confirm, and run `workstream triage` (plus `workstream add` when creating an item).
- `add` — add an operator demand (`inbox`, `decision`, `operator_task`, or `wait`), defaulting to `--next` while a leva is open.
- `edit` — change the question, options or recommendation of a decision nobody answered yet.
- `policy` — show the policy (what the agent does alone, parallel cards, push, message storage) and change it with the operator's explicit yes.
- `wait-ci` — wait for the pull requests of delivered cards, only when the operator asks.
- `start` — show leva readiness and hand off explicitly to `/atomic-skills:batch` (in this conversation, or the operator runs `/atomic-skills:batch` in a separate orchestrator session).
- `close` — mark items `done` or `drop` as requested, pre-check readiness, and run `workstream close` only on explicit owner request.
- Any other token (including `approve`, which is not accepted and is not a flow) — show the nine valid flows (`status`, `decide`, `triage`, `add`, `edit`, `policy`, `wait-ci`, `start`, `close`) as help and ask the operator what they want to do via {{ASK_USER_QUESTION_TOOL}}; never guess.

## Iron Law

THE OPERATOR SPEAKS; THE AGENT RECORDS; THE RUNNER DECIDES.

<HARD-GATE>
- Never run `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, `merge`, `workstream batch open/usage/close`, or `workstream approve`, and never select or switch a workstream by mutable session binding (never use `workstream bind`).
- Never run `workstream decide` without an explicit operator message from this conversation and a fresh, single-use captured message id (from the hook or `workstream say`): never reuse an old, already consumed, or already triaged id, and never fabricate or invent a message id.
- In the no-hook path, pass only the literal text of the operator's current message to `workstream say --text`, and pass only the captured id to `workstream decide --message`.
- Never run `workstream policy set` without the operator's explicit yes to the exact change in this conversation: the policy decides what the agent pushes and merges alone and whether the operator's words are committed.
- Never answer a decision for the operator; always show the question, options, and recommendation before deciding.
- Never edit events, `STATUS.md`, cards, or `inbox.jsonl` by hand; only the runner writes workstream state.
- Never start or continue a leva automatically or in the background; only hand off to `/atomic-skills:batch` upon explicit operator request.
- Never pass `--force` or run `workstream close` without an explicit owner request; a runner refusal is the answer — show the refusal reason and stop without bypassing it.
- Always show the approved route (executor, review route, cheap reviewer, and any Muse or risk warning) in the panel without approving it.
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

Step 4 matches a closed workstream, so it can still be read. Every write to it (`say`, `add`, `edit`, `triage`, `decide`, `policy set`, `approve`, `card`, `done`, `drop`, `batch open|usage|close`) exits 2 with `workstream "<id>" is closed`: show the refusal and ask which open workstream the operator means, then pass `--workstream <id>`.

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

1. **Workstream & Route**: show `goal`, `done_when`, `home`, `unpushed`, `skipped_events`, and `loose_ends` from `status --json`. When `approval` is present, show the approved executor `route`, `review_route`, `allow_claude_review` (cheap reviewer), and `allow_muse` / risk notice — display only, never approve.
2. **Operator Queue** from `next --json`:
   - Top-level `operator` entries (`decision` with `item`, `title`, `options`, `recommendation`; and `operator_task` with `item`, `title`; note that top-level `operator` entries carry no `actor` field).
   - Top-level `action` when `action.actor == "operator"` (such as `approve_route`).
   - Treat `parallel` as agent-only actions (`actor: "agent"`).
   - Display `outside` strictly as information (items, loose ends, or `actor: "operator"` notices outside the open leva).
3. **Untriaged Messages & Inbox Items**: read message text (`id`, `at`, `session`, optional `source`, `text`) and untriaged `inbox` items from `workstream inbox --json` (use `--all` only when inspecting history). Do not rely on `status` or `next` plain text for message content.
4. **Leva Readiness** from `batch` (`status --json` / `next --json`): show `id`, `open`, verdict counts (`with_verdict` of `items`), `state_file`, `spent` vs `budget` (and `over_budget`), and `can_close` with `reasons`. Quote the fixed line `LEVA <n> FECHADA. Agora: /clear` only when the runner itself actually prints it (from `batch close` or the `Stop` hook); never construct or emit it on your own.

## Flows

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

1. Show `policy` from `workstream status --json`: `max_parallel`, `push` (`manual` or `always`), `store_messages` and `agent_does`. Without a request to change it, stop there.
2. State the exact change and its effect: `push always` lets the agent push and open pull requests, `merge_on_green_ci` lets it merge, `remove_integrated_worktree` lets it delete integrated worktrees and branches, and `store_messages true` commits the operator's words to the repository. Wait for the explicit yes.
3. Capture that yes as in `decide` (hook id or `workstream say`) and record only the keys that change; `--agent-does` replaces the whole list and `--no-agent-does` empties it:
   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream policy set [--max-parallel <n>] [--push manual|always] [--store-messages true|false] [--agent-does <name>]... [--no-agent-does] --message <id> [--workstream <id>]
   ```

### `wait-ci`

Only when the operator asks to wait for the checks. It reads pull requests through `gh`, writes nothing and never merges.

```bash
python3 {{ASSETS_PATH}}/delegate.py workstream wait-ci [--timeout <seconds>] [--workstream <id>]
```

Exit 2 means a pending pull request settled: the changed cards are on stderr as `<item> <value> <url>`; show them. Exit 0 with no output means nothing was pending, the time ended or `gh` did not answer: read `workstream status --json` and show each card's `ci` instead of saying the checks passed. Merging stays with the orchestrator.

### `start`

Only when the operator explicitly asks to start or continue the next leva:

1. Read `workstream status --json` and `workstream next --json` and show the leva readiness summary (`can_close`, `reasons`, `state_file`, `spent`/budget, verdicts).
2. Hand off explicitly to `/atomic-skills:batch` in this same conversation, or tell the operator they can run `/atomic-skills:batch` in a separate orchestrator session.
3. Stop there. `/atomic-skills:batch` runs in the orchestrator context and owns the batch table + explicit yes, `workstream batch open/usage/close`, and `workstream approve --message <id>` (using the captured yes message). This operator skill never executes `approve` or `batch` commands and never starts a leva automatically or in the background.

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

- **Messages** captured by hook (`source: "hook"`) or `workstream say` (`source: "cli"`) keep their text only in local `inbox.jsonl` outside the repository (`$ATOMIC_SKILLS_HOME/delegate/workstreams/<slug>/<id>/inbox.jsonl`) by default (`policy.store_messages: false`), whereas `policy.store_messages: true` commits `text` on `decided`/`approved` events under `.atomic-skills/workstreams/<id>/events/` and exposes `approval.text` in `workstream status --json`; locally, message text is printed only by `workstream inbox` (text/`--json`), `workstream say --json` (the captured message object), and the `Stop` hook block reason (truncated to 80 characters), while `status` and `next` show only untriaged message ids and counts.
- `policy.store_messages` defaults to `false`: `decide` and `approve` events commit only the message id and SHA-256 hash (`message` + `message_sha256` on `decided`, nested `message: {id, sha256}` on `approved`) and omit `text` unless `policy.store_messages` is `true` (when `true`, `text` is stored on the event).
- **`inbox` items** created with `workstream add inbox --text` commit their `text` in `item_created` and expose it in `status --json` and `inbox --json`, while `status`/`next` plain text and hooks omit item `text`.
- `workstream say` combined with single-use `--message`, recorded `source`/session/timestamp, and the `<HARD-GATE>` above provides a procedural consent audit trail (the CLI cannot cryptographically prove a human typed `--text`).

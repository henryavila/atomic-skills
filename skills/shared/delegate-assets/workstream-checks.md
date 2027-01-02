# The two checks of a workstream: the plan and the project's quality gate

Read this in `/atomic-skills:workstream init` and `start`, and in `/atomic-skills:batch` before closing a leva. The runner enforces both; this file says what you do.

## What `init` records

`workstream init ... --show` prints the policy it would record and creates nothing. Show it with the other facts; the one yes covers it.

- `plan_review: required`: a card runs only after its plan was reviewed. `plan_review_route` names the reviewers: the configured route of your family, without a cheap reviewer or Muse, or `--plan-review-route <profiles>`. With no route configured, `init` refuses and names the ways out: ask the operator which reviewers. `--plan-review off` only when the operator asks.
- `quality_gate`: `installed` (the gate script and the `qa/` tables are there), `partial` (`missing` names the files), `absent` or `declined`. Only `installed` is enforced. `--quality-gate "<command>"` names a gate script other than `bash scripts/qa.sh`; it must take `changed` and `full`.
- `gate_setup` (`--gate-setup "<command>"`, such as `npm ci`): prepares a fresh checkout, used when a failed gate is tried on the base.

With `partial` or `absent`, propose `/atomic-skills:quality-gate audit` as the first leva. A no is recorded with `--quality-gate none` and is not asked again. Once the regime is installed, change the policy to its command.

A workstream opened before these keys existed has neither check until its policy changes (`workstream policy set --plan-review required`, `--quality-gate "<command>"`).

## Review the plan, in `start`, before the table

1. Attach every card of the leva. The gate of a code card is one command: the project's gate in `changed` mode, then the card's own tests (`bash scripts/qa.sh changed && <tests>`). The runner warns about a card that leaves it out.
2. Write the plan and run the review command it prints, with nothing else writing in the workstream's home meanwhile:

   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream plan [--item <card>]... [--workstream <id>]
   ```

   Without `--item` it takes every card that waits for a review. The reviewers are the ones `init` showed, so no yes is asked.
3. Verify each finding. Correct the cards **once**: `workstream card <item> [--card <path>] [--review-card <path>] [--files <patterns>] [--deps <ids>] [--gate <command>]`. A missing card is added and gets a plan of its own.
4. Record the review. It keeps the hash of the cards as they are now, already corrected:

   ```bash
   python3 {{ASSETS_PATH}}/delegate.py workstream plan --reviewed <review id> [--changes "<what you changed, or why a major changed nothing>"] [--unresolved "<finding left to the operator>"]... [--workstream <id>]
   ```

   `--changes` is required when a card changed or the review left a major. Do not review the correction again.
5. Under the table, show the reviewer, the counts, what changed and each unresolved finding with its options (`plan_review` in `status --json`). One yes covers it all.

A card added or changed after step 4 waits again, alone: `plan_review.waiting` lists it, and the runner refuses it.

**No reviewer could run** (the review ends `no_reviewer`, pending or with an error): do not skip the step. Say so under the table and ask: wait, or run without the review. Only on the operator's yes to run without it, add `--waive-plan-review` to `workstream approve`; it covers the cards of the last plan as they are.

## The quality gate at the close of a leva

A leva opened with `--package-branch` in a project with an installed gate closes only when:

- the `full` mode is green on the **final commit** of the package. Run it in the worktree that has the package branch checked out, committed and with its dependencies:

  ```bash
  python3 {{ASSETS_PATH}}/delegate.py workstream batch gate [--gate-timeout <seconds>] [--workstream <id>]
  ```

  It takes as long as the suites do: run it in the background. A green CI replaces it only when it ran on that same commit; a pull request without checks does not count.
- the recorded debt (`qa/debt`) is not higher than when the leva opened. `status` shows both numbers.

Two cards green alone can be broken together, so this is not the gate of each card again.

## A gate that was red before the card

When a card's gate fails, the runner runs it once more on the commit where the work left the integration branch, in a checkout of its own. The summary says what it found:

- `green`: the failure is the card's. The outcome is `gate_failed`.
- same tests failing: the outcome is `gate_failed_on_base`. Do not fix it in this card: repair the base in a card of its own, then run this one again.
- `inconclusive`: the checkout lacked its dependencies, or failed for another reason. Read it as `gate_failed`, and declare `gate_setup` if the environment was missing.

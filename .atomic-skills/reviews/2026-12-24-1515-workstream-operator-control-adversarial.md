---
date: 2026-12-24T18:14:02Z
topic: workstream-operator-control
artifact: docs/plans/2026-12-18-workstream-operator-control.md
skill: review-plan
mode: external-delegate
reviewers:
  - flash-review (WSO-OP-R1: operator corrections, contradictions and design gaps)
  - flash-review (WSO-OP-R2: code premises, blast radius and dependency ordering)
  - flash-review (WSO-OP-R3: contracts, ambiguity, failure paths and tests)
provider: opencode-go
model: opencode-go/deepseek-v4.1-flash
same_family_remap: false
same_family_note: "Operator chose DeepSeek Flash for the review agents; this is same-family as the host/orchestrator, not a cross-model review."
final_verdict: needs_changes
counts_raw: {runs: 3, findings: 39, major: 14, medium: 6, minor: 19}
counts_final: {major: 10, medium: 3, minor: 8, total: 21}
counts_blind: {}
framing_delta: {}
schema_version: "1.1"
plan_sha256: 7159f1362c182bffad675cb08a57fe357449ae31382d78f679147fb134e22314
plan_status_seen: needs-revision
---

# Adversarial plan review — workstream-operator-control (delegate, 3 blind agents)

**Mode:** external-only adversarial plan review dispatched through `atomic-skills:delegate`
(`delegate.py run --role review --profile flash-review`), with three independent clean-context
runs and distinct focus lenses. No local findings, fix descriptions or prior-review narrative
were put in the briefings. Each run received the current plan, the operator's literal
corrections (`operator-corrections.txt`), and a review card with the review-plan checklist and
the runner's severity rubric.

**Plan status:** `needs-revision`; the plan was **not modified** by this review (triage only).
The worktree was clean at `ffeae3d9` before and after all three runs.

**Flake / gate notes:** `npm run validate-skills` (19 skills valid, schema v0.2) and
`npm run check-docs` exited 0; `node --test tests/delegate-runner-workstream-store.test.js
tests/delegate-runner-workstream-approve.test.js` passed 18/18; the soft-language grep for G2
returned 0 matches. `npm run test:delegate` was started by reviewers and moved to background;
it did not finish within the review window and is **not** used as proof of anything here.

## Blind runs

| Run | Focus | Duration | Exit / failure | Computed counts | Output |
|---|---|---|---|---|---|
| `WSO-OP-R1` | Operator corrections × plan, internal contradictions, decisions/flows/roles | 641 s | 0 / none | 4 major, 1 medium, 5 minor (10) | `~/.atomic-skills/delegate/out/atomic-skills/WSO-OP-R1.out.md` |
| `WSO-OP-R2` | Code ground truth, `verified_by`, blast radius, dependency/order | 573 s | 0 / none | 6 major, 2 medium, 6 minor (14) | `~/.atomic-skills/delegate/out/atomic-skills/WSO-OP-R2.out.md` |
| `WSO-OP-R3` | Contracts/ambiguity, failure paths, tests, G1/G2/G6 | 759 s | 0 / none | 4 major, 3 medium, 8 minor (15) | `~/.atomic-skills/delegate/out/atomic-skills/WSO-OP-R3.out.md` |

Raw total: 10 + 14 + 15 = **39 findings** (14 major, 6 medium, 19 minor). After merging
same-root-cause findings: **21 consolidated findings** (10 major, 3 medium, 8 minor).
0 findings were refuted; all 21 clusters were confirmed (two are partly mitigated by an
alternative clause and are marked below).

## Consolidated triage

| ID | Plan line(s) | Merged sources | Validation | Severity | Finding and evidence |
|---|---|---|---|---|---|
| C01 | L53, L79, L83, L164, L203, L229, L252 | R1-F01, R1-F02, R2-F01, R3-F03 | confirmed | major | The required central operator interaction (`iniciar próxima leva` / start) has no command, flow, owner or phase: `start` appears only in the pending-revision prose, the matrix and F3/flow 7 forbid the operator skill from `workstream batch open/usage/close` (L203), D4 is still approved (L229), and final acceptance says the leva flow is unchanged (L252). No handoff from the central point to the `/atomic-skills:batch` table + yes ritual is defined. `grep -n "start"` → only L79/L83; `skills/core/batch.md:18-37` runs `workstream batch open` inside `/batch`. |
| C02 | L43, L160, L166; `skills/core/batch.md:37` | R2-F14 (+ R1-F02 overlap) | confirmed | minor | Approval responsibility boundary is undecided: `batch.md:37` still tells the orchestrator to run `workstream approve` with the operator's yes, while P3 (L43) says the orchestrator does not decide/approve for the operator and F3 flow 3 (L160) assigns `approve` to the operator skill. F3/T-003 only adds a pointer line and leaves `batch.md:37` untouched. |
| C03 | L109, L155, L194-205 | R1-F03, R2-F02, R3-F02 | confirmed | major | Fixed workstream ↔ worktree/branch binding (corrections #2/#3) is not designed. F1 computes `bound` from session/env only; F3 tells the agent to choose among several open workstreams and call `workstream bind`; `write_binding` overwrites unconditionally (`ws_hooks.py:76-81`), `resolve_target` auto-binds a single candidate (`ws_hooks.py:97-101`), `resolve_workstream` ignores session bindings (`ws_cli.py:59-74`), `write_registry` stores only `home`/`created` (`ws_store.py:54-59`), and the verb matrix omits `bind`. Two workstreams can share a worktree and the binding remains mutable. |
| C04 | L82, L161-162, L201 | R1-F04, R2-F03, R3-F04 | confirmed | minor | Destination rule for new requests while a leva is open is explicitly left open, yet F3 flows add/triage `inbox` items without a rule. Existing `workstream add` stamps every new item with the open batch id (`ws_cli.py:153-155`); `next` scopes to batch members (`ws_next.py:339-357`); `batch.md:36,39` says an item added now belongs to the leva and an inbox item blocks the close. The plan needs the current-leva × next-leva/backlog decision. |
| C05 | L42, L134, L211 | R1-F05, R3-F08 | confirmed | major | Consent is forgeable and reusable in the plan as written: `say --text` lets any caller (including the agent) append arbitrary text as `source: "cli"`, and `decide`/`approve` accept any inbox message id without checking source, session, prior use or freshness (`ws_cli.py:287-351`). Existing tests approve twice with the same message id (`tests/delegate-runner-workstream-approve.test.js:223-235`). P2 and the risk table rely on the skill HARD-GATE alone. |
| C06 | L118, L161-162, L213, L232 | R1-F06 | confirmed | major | Privacy claim is false for inbox items: `workstream add inbox --text ...` stores `text` in the committed `item_created` event (`ws_items.py:46-50,221-236`; `ws_cli.py:153-156`; commit in `ws_store.py:219`), and `status --json` returns the full item including `text` (`ws_cli.py:464-478`). D7/risk table say inbox text is local only and status/next keep ids/counts. |
| C07 | L165, L236 | R1-F07, R2-F04, R3-F05 | confirmed | major | Version premise is stale: L165 says `package.json:3` is `2.8.2` and picks `version_added: 2.9.0` as the next minor, but `package.json:3` is already `2.9.0` (release `95e716ef`, `CHANGELOG.md:10`) and L236 says so. `version_added` must match the actual next release. Mechanical fix. |
| C08 | L156, L164 | R2-F05 | confirmed | major | F3/T-001 says `status`/`next` expose the leva's `linha fixa`, but `CLOSE_MESSAGE` is only printed by `batch close` (`ws_batch_cli.py:172`) and the `Stop` hook (`ws_batch_hook.py:93`); `batch_value` (`ws_batch.py:200-215`), `summary_lines` and `ws_render.py` have no fixed line. Flow 7 itself says the fixed line is cited only when the runner prints it. Mechanical fix. |
| C09 | L178, L218 | R1-F08, R2-F06, R3-F09 | confirmed | medium | Risk table promises an integration test covering `next --json` with an open and a closed leva and `outside` items, but F4/T-001 never opens/closes a leva and asserts no `outside` behavior. |
| C10 | L131, L137-141, L212 | R2-F07, R3-F10 | confirmed | medium | Missing tests for the capture contract: `say` writes no event/commit/repo; hook records `source: "hook"` and `say` records `source: "cli"`; legacy messages without `source` stay valid/untriaged; hook vs no-hook parity. Existing hook tests do not assert message `source` (grep only matches `SessionStart` payload fields). |
| C11 | L121 | R2-F08 | confirmed | major | The planned “no `gh` call” test is void: it points `DELEGATE_GH` at a missing/failing binary, but `_gh_list` catches `OSError`/`SubprocessError` and non-zero exit and returns `None` (`ws_pr.py:72-92`), so a real `gh` call would silently become `unknown` and the test would still pass. Needs a recording stub that asserts zero invocations. |
| C12 | L123, L144, L256-257 | R1-F09, R2-F09, R3-F11 | confirmed | minor | Leva 1 gates (`npm run test:delegate` + `npm test`) omit `scripts/qa.sh fast`, the only gate checking `qa/ceilings.tsv` (`file-lines 800` for Python) while `ws_cli.py` is 691 lines and F1/F2 add three subcommands. `qa.sh fast` appears only in general gates/Leva 2, so a ceiling breach merges before it is seen. |
| C13 | L47, L152, L165 | R2-F10 | confirmed | minor | Catalog sets `argument_hint` `[status|decide|approve|triage|close]` and optional args, but T-001 defines no behavior or mapping for `{{ARG_VAR}}`; `/atomic-skills:workstream status|decide|...` has no contract and T-005 cannot assert it. |
| C14 | L154, L168 | R2-F11, R3-F15 | confirmed | medium | Contract-test requirement is ambiguous: the body must mention `pipeline` in the HARD-GATE forbidden list (L154), while T-005 requires the test to assert the body “não menciona `pipeline` como ação permitida” with no markup/definition to distinguish a forbidden mention from a permitted one; no other forbidden verbs (`batch open/usage/close`, `advance`, `run`, `record`, `resume`, `kill`, `wait-ci`, merge) are checked. |
| C15 | L131 | R2-F12, R3-F07 | confirmed (partly mitigated) | major | T-001 calls `untriaged_line` the capture-line formatter, but `untriaged_line` only joins untriaged ids (`ws_hooks.py:151-159`; running it on one message prints `'m1'`); the full line `workstream <id>: captured as ...; untriaged: ...` is built by `prompt_output` (`ws_hooks.py:162-167`). Moving only `untriaged_line` is not enough; the alternative clause “ou expor um formatador” partly cures the gap. |
| C16 | L23, L156 | R2-F13 | confirmed | major | `next --json` premise is false: F3/L23 say `parallel` entries can have `actor: operator`, but `_parallel_candidates` only builds pipeline/draft actions (`actor: agent`, `ws_next.py:205-235`); `_approve_action` is returned separately and assigned to `action` (`ws_next.py:291-310`). No operator action ever appears in `parallel`. |
| C17 | L3, L83, L95, L99, L222-229 | R1-F10, R3-F01 | confirmed | minor | Decision-status contradiction: status and pending revision say D2/D4 and the interaction design are reopened and nothing may be implemented, while the `Decisões aprovadas` table still marks D1–D7 approved and F0's exit gate says D1–D7 answered (so F0 could pass without resolving the blocking corrections). |
| C18 | L140 | R3-F06 | confirmed | major | Planned test assertion misstates the approve event shape: L140 says `decide`/`approve` keep message id + `message_sha256`; `approve` stores nested `message: {id, sha256}` and has no top-level `message_sha256` (`ws_cli.py:337-343`; `tests/delegate-runner-workstream-approve.test.js:216-220`). `decide` has top-level `message` id + `message_sha256` (`ws_cli.py:303-308`). Mechanical fix. |
| C19 | L111, L116, L117, L131 | R3-F12 | confirmed | minor | Implementation contracts remain ambiguous: helper module placement (`ws_store.py` or `ws_session.py`; `ws_store.py` or `ws_inbox.py`; update lazy import vs re-export), `list.batch` described as three keys while `batch_value` returns a full summary (`ws_batch.py:200-215`), `inbox --json` does not say whether absent `source` is omitted or `null`, and one-line full-text output does not define newline flattening. |
| C20 | L55, L131 | R3-F13 | confirmed | minor | Scope contradiction: L55 puts “mudança dos hooks/instalador” outside MVP, but F2/T-001 changes the hook capture path (`source: "hook"`, moves capture helpers out of `ws_hooks.py`). Clarify that installer/hook registration is unchanged while the capture contract may change. |
| C21 | L108-110, L190 | R3-F14 | confirmed | minor | F1/T-001 already lists open and closed workstreams from the registry (registry entries are not removed on close), while F5 promises a historical `list --all` with no definition of what extra history it adds or why F1's default is not already history. |

**Merged/duplicate accounting:** 39 raw findings → 21 consolidated clusters; 18 raw findings
merged into another cluster; 0 refuted. Severities above are the highest computed severity in
each cluster (orchestrator triage status is shown in the Validation column).

## Blocking items for the plan rethink

1. **C01 — the central interaction point has no flow.** The operator's “iniciar próxima leva”
   action, its ownership, the handoff to `/atomic-skills:batch`, and the D2/D4 boundary are not
   designed; current plan rules forbid the operator skill from the batch commands and keep the
   leva flow unchanged.
2. **C03 — fixed worktree/branch binding is absent.** The plan still describes mutable
   session/env bindings and a selector; the implementation must record a one-time binding per
   worktree/branch, enforce one workstream per worktree/branch, support many open workstreams
   per repository, and resolve without mutating anything.
3. **C04 — routing of new requests while a leva is open is undecided.** Existing `add` stamps
   the open batch, so the current leva/next leva/backlog behavior cannot be implemented
   without an explicit decision.
4. **C05/C06 — consent and privacy guarantees are stronger than the design delivers.** `say`
   and `decide`/`approve` do not prevent reuse/forgery beyond the skill HARD-GATE, and inbox
   item text is committed in events and returned by `status --json`.
5. **C02 — who runs `workstream approve` and closes the leva is contradictory** between
   `batch.md:37`, P3 and F3. Resolve together with C01.

## Mechanical corrections to apply in the rewrite

- C07 version premise and `version_added`; C08 fixed-line claim; C15 capture-line helper
  (`prompt_output`/shared formatter); C16 `parallel`/`action` operator shape; C18 approve
  event shape; C12 add `scripts/qa.sh fast` to Leva 1 (and consider splitting `ws_cli.py`
  before it reaches the 800-line ceiling); C14 make the T-005 contract mechanically testable;
  C19 pin helper module/JSON contracts; C20 scope wording; C21 define or drop `list --all`.

## What held up

- G2 soft-language grep on the plan: 0 matches.
- `npm run validate-skills` → 19 skills valid (schema_version 0.2); `npm run check-docs` → exit 0.
- Existing workstream tests run by reviewers (`store` + `approve`) passed 18/18.
- The bulk of the plan's `verified_by:` citations matched the code except where corrected
  above; no reviewer disputed `docs/design/delegate-workstream.md` being outdated relative to
  the current code.

## Self-review against code-quality gates

- G1 read-before-claim: the plan's cited lines and the code claims that the reviewers flagged
  (version, approve/decide event shapes, `untriaged_line`, `_gh_list`, `next` parallel,
  `batch.md:37`, binding helpers) were re-read by the orchestrator; 0 unsupported findings.
- G2 soft-language: orchestrator reran the ban-list grep on the plan → 0 matches.
- G6 reference-or-strike: the plan's bare/incorrect assertions exposed by reviewers are folded
  into C07/C08/C15/C16/C18; the plan was not edited in this pass (needs-revision).
- G1/G6 note: F0/T-002 (design doc update) and the pending rethink remain; this review is
  triage input, not a plan rewrite.
- Initiative-depth: N/A (no YAML frontmatter / `phases:` key in the plan).
- Ground-truth: previous receipt remains in the plan (`fp=e499ab6e5506`); this review did not
  modify the plan, so the receipt is not stale from this pass. Re-run Flow E after the rewrite.

## Fixes applied in this session

- `docs/plans/2026-12-18-workstream-operator-control.md` revised to resolve all 21 consolidated
  findings (C01–C21): commits `e8d904f1`, `88c650f6`, `52032f5c` on `wso-plan-fix` (from
  `98083f66`), reviewed by `WSO-PLAN-FIX-REV2` (`hy4-flash-review`, 2 majors: F01 F4 test
  order, F02 contradictory inbox-text heading) and fixed in `52032f5c`; follow-up review
  `WSO-PLAN-FIX-FIX-REV` returned `FINDINGS 0`. Executor `flash` (DeepSeek V4.1 Flash),
  reviewer `hy4-flash-review` (Tencent Hy4 Flash), author family `deepseek`.
- Accepted the executor's two conservative open choices, both marked in the plan:
  `workstream add --next` with no open leva is a no-op creating an unbatched item, and
  single-use refusal covers any message id already in `triaged_ids(events)` (including prior
  `triage`).
- Host gate: `git diff --check` exit 0 and `bash scripts/qa.sh fast` exit 0 on `52032f5c`
  (run with ignored `node_modules`/`qa/.venv` symlinks from the primary checkout; the pipeline's
  first gate failed only because the fresh worktree lacked those dependencies). `npm run
  validate-skills`/`check-docs` were not altered by this docs change.
- Ground-truth receipt refreshed in the plan: `fp=c52cee13c6ac`, premises=48 (missing=0,
  false=0), impacts=12 (direct=6, indirect=6); detector `find-plans-missing-ground-truth.js`
  exit 0. At the time of that fix pass the plan status was `revised — aguardando re-aprovação
  explícita do operador` and Leva 1 remained blocked; the operator re-approved it in the next
  bullet.
- Operator re-approved the revised plan explicitly on 2026-12-24; plan status is now `approved`
  (execution starts with F0/T-002 and F0/T-003; Leva 1 starts after the operator approves its
  card/route table). Ground-truth receipt refreshed again for the approval edit:
  `fp=6b3c929dbd23`, premises=48 (missing=0, false=0), impacts=12 (direct=6, indirect=6),
  detector exit 0. No product code implemented yet.
- Raw fix/review outputs: `~/.atomic-skills/delegate/out/wso-plan-fix/` (`WSO-PLAN-FIX-REV2`,
  `WSO-PLAN-FIX-FIX`, `WSO-PLAN-FIX-FIX-REV`).

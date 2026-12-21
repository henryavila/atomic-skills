---
date: 2026-12-18T23:20:49Z
topic: workstream-operator-control
artifact: docs/plans/2026-12-18-workstream-operator-control.md
skill: review-plan
reviewer: cli-default (gpt-6-astra)
provider: codex
provider_version: codex-cli 0.170.0
same_family_remap: false
final_verdict: approve_with_caveats
counts_final: {blocker: 0, critical: 0, major: 0, minor: 0, nit: 0}
counts_local_found: {critical: 1, significant: 8, minor: 8}
counts_blind: {}
framing_delta: {}
schema_version: "1.1"
mode: both
host_family: unknown
model_source: cli-default
allow_dirty: true
external_leg: aborted
external_abort_reason: "Codex CLI exit 1 before any output: ERROR: The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account."
plan_sha256: 3ede8f935a069e3f36e0728b319f6282c36ce39dc3832e1b2d1bc4b67de291be
---

# Review — workstream-operator-control (plan)

**Mode:** both (local → host external default)
**Route:** `resolveReviewRoute` with host family `unknown` (OpenCode is not in the host matrix) and mode `both`, non-interactive → `action: run`, `provider: codex`, `includesLocal: true`, `externalProvider: codex`, `sameFamilyRemap: false` (`verified_by: src/cross-model-host-default.js:16-23,116-134,489-538`).
**Cross-ref:** internal / none (`--no-cross-ref`; plan has no `references`/artifacts section or frontmatter).
**Initiatives:** N/A (no YAML frontmatter, no `phases:` key → `initiative_map = {}`).
**Local iterations:** 2 (iteration 1: checklist 1–7 + G1/G2/G6 fixes applied; iteration 2: reread of the corrected plan from line 1, no new findings).
**External model:** `source: cli-default` (no `--model`, non-interactive). Catalog query `list-review-models.js --provider=codex --json` reported recommended `gpt-6.2-sol`; the CLI banner used the user's configured model `gpt-6-astra`.
**External leg:** ABORTED on provider/CLI error before Pass 1 output (details below). No external findings were invented.
**Final status:** with caveats — local findings all applied; external leg not executed (Codex CLI default model unsupported by the active ChatGPT account); D1–D7 remain open by design (F0).

## Local fix log

Applied inline to `docs/plans/2026-12-18-workstream-operator-control.md` during the local phase (current plan line numbers):

| # | Finding | Severity | Plan:line | Action |
|---|---|---|---|---|
| L1 | P2 said "o agente nunca digita a frase" while `workstream say --text "<literal>"` requires the agent to pass the operator's literal text; contradiction between principle and capture design | critical | plan.md:42,147,185 | applied — P2 now forbids fabricating/paraphrasing/reusing old ids, and states the only agent write is passing the literal current-message text to `say`; `decide`/`approve` receive only the captured id |
| L2 | `inbox --json` items lacked `text` (inbox items require `--text`; `ws_items.py:46-50`), and the JSON shape (messages vs items) and item text rendering were unspecified | significant | plan.md:101-108 | applied — explicit `{"workstream","messages","items"}` schema with `text` for items, text output per message and per item, test assertion |
| L3 | Catalog entry spec omitted required v0.2 field `emoji` (`scripts/lib/validate-skills-core.js:39,198-219`) and left `version_added` vague ("próxima minor"), which would fail F3 `validate-skills` | significant | plan.md:153 | applied — added required `emoji` and concrete `version_added: 2.9.0` (after `package.json:3` 2.8.2) with citations |
| L4 | Forbidden verbs diverged across P3, HARD-GATE and verb matrix (`batch usage/close`, `resume`, `kill`, `wait-ci` missing in some lists) | significant | plan.md:43,142,191-192 | applied — aligned P3, HARD-GATE and matrix; `wait-ci` marked F5 |
| L5 | `next --json` operator queue described as `actor: operator`; actual `operator` entries have no `actor` field (`ws_next.py:237-250`) and `approve_route` is an `action` with `actor: operator` (`ws_next.py:192-194`), so the skill would filter the wrong field | significant | plan.md:13,23,144 | applied — corrected state table, Problem and skill panel description |
| L6 | `list --json` left top-level shape, `bound` type/source (`ATOMIC_SKILLS_SESSION`/`ATOMIC_SKILLS_WORKSTREAM`), missing-registry behavior and text format unspecified | significant | plan.md:95-100 | applied — explicit `{"workstreams":[]}` shape, boolean `bound` rule, empty-registry exit 0, deterministic text line |
| L7 | G1/G6: plan had 0 `verified_by:`/`unverified:` markers (0 of 63 assertions sourced) and no source-line evidence for existing-code claims | significant | plan.md:5-9,13,19-37,49,73,96-109,119-130,141-168,208,232 | applied — read source files, added 62 `verified_by:` markers and 1 `unverified:` marker; convention note added |
| L8 | F2 Exit gate required `npm test`, but Leva 1 execution-order gate only ran `npm run test:delegate` | significant | plan.md:132,238 | applied — Leva 1 gate aligned to `npm run test:delegate` + `npm test` |
| L9 | F4 T-001 integration scenario defined `close` refusing while a card was open but never specified how that card became terminal before the final close | significant | plan.md:166 | applied — explicit `close` refusal (open card) → `drop` card with reason → `close` succeeds |
| L10 | Iron Law was "sugerida" while `validate-skills` requires exact catalog/body match under `## Iron Law` (`scripts/lib/validate-skills-core.js:453-468`) | minor | plan.md:141,156 | applied — fixed exact line, heading requirement and contract test assertion |
| L11 | Moving session binding helpers omitted `sessions_dir`, required by `session_file` (`ws_hooks.py:55-81`) | minor | plan.md:99 | applied — added `sessions_dir` to moved helpers |
| L12 | Test wording said `store_messages: false` event "contém só id + sha256" (decide also carries `answer`, approve also route/flags) and did not say how the `true` case is produced | minor | plan.md:128 | applied — clarified tested fields; documented fixture use because `init` fixes `store_messages: false` and `policy set` is F5 |
| L13 | Global instructions claim was unverified/inaccurate ("provavelmente sem mudança", "três textos"; only `en.md` and `pt.md` exist and both mention `workstream approve`) | minor | plan.md:154 | applied — replaced with verified statement citing `src/global-instructions/en.md:6` and `pt.md:6` |
| L14 | Gap 5 and F5 omitted `store_messages` from the immutable policy fields / future `policy set` scope | minor | plan.md:36,174 | applied — listed `store_messages` in both |
| L15 | `say` output "captured as ... (mesmo formato do hook)" did not match the hook's full line (`ws_hooks.py:162-167`) and `--json` shape was unspecified | minor | plan.md:122,129 | applied — exact hook line format and `--json` message object shape |
| L16 | `say` tests omitted unknown/multiple-workstream refusals and `--json` output | minor | plan.md:127,129 | applied — added test assertions |
| L17 | F3 "as quatro IDEs" did not name which four IDEs the render test covers | minor | plan.md:153,158 | applied — explicit `claude-code`, `antigravity`, `cursor`, `codex` in catalog spec and exit gate |

## Self-review against code-quality gates

- G1 read-before-claim: ran source reads over every cited path (`ws_cli.py`, `ws_hooks.py`, `ws_store.py`, `ws_state.py`, `ws_next.py`, `ws_approval.py`, `ws_pipeline.py`, `ws_batch.py`, `ws_batch_cli.py`, `ws_items.py`, `ws_pr.py`, `scripts/lib/validate-skills-core.js`, `meta/catalog.yaml`, `package.json`, `scripts/qa.sh`, existing tests, global instructions, memory) and added `verified_by:` citations; found 0 phantom premises / 0 inferences-from-name after fix; pre-fix unsourced claims were recorded as L7 and fixed.
- G2 soft-language: ran `grep -nEi 'should|probably|may|typically|usually|I think|it seems|in theory|tends to|provavelmente' docs/plans/2026-12-18-workstream-operator-control.md` post-fix → 0 occurrences (no lines). Pre-fix: 0 English ban-list hits; PT hedge "provavelmente" at pre-fix plan line 149 was removed in L13.
- G6 reference-or-strike: counted 63 assertions/claims carrying evidence (excluding the convention line at plan.md:9): 62 have `verified_by:` (43 lines; current plan.md), 1 has `unverified:` (F4/T-002 dogfood outcome, plan.md:167), 0 bare (pre-fix: 0 of 63 had markers → L7 applied).
- Initiative-depth: discovered 0/0 initiatives (no YAML frontmatter / no `phases:` key; plan has H3 phases only) — N/A.
- Ground-truth: N/A in local/external legs — not run; use Flow E (`--mode=ground-truth`).

## External phase — Codex Pass 1 (blind)

**Pre-flight:** `which codex` → `/Users/henry/.local/bin/codex`; `codex --version` → `codex-cli 0.170.0`; inside git repo → yes. `git status --porcelain` showed only `?? docs/plans/2026-12-18-workstream-operator-control.md` (the review subject itself, untracked). Treated as worktree-scoped review subject exception (warning emitted, `allow_dirty: true`), so the dirty-tree check did not abort.

**Step 0.model:** ran `node scripts/list-review-models.js --provider=codex --json` (catalog OK, recommended `gpt-6.2-sol`); non-interactive with no `--model`/`--ask-model` → `REVIEW_MODEL_SOURCE=cli-default`, `REVIEW_MODEL_ID` empty (no `--model` passed).

**Pass 1 briefing:** built from `pass1-briefing-template-plan.txt` with anti-framing directive, non-goals list, cleaned plan (`docs/plans/2026-12-18-workstream-operator-control.md`, 240 lines / 29,214 bytes, sha256 `3ede8f935a069e3f36e0728b319f6282c36ce39dc3832e1b2d1bc4b67de291be`), and output template. Framing bytes excluding artifact: 5,405 bytes ≈ 1,351 tokens (> 800-token budget — WARNING recorded; fixed template text accounts for the size; no local findings, fixes, iteration count or prior-review narrative included).

**Invocation:** canonical shape `codex -a never exec ${REVIEW_MODEL_ID:+--model "$REVIEW_MODEL_ID"} -c model_reasoning_effort=high --sandbox read-only --skip-git-repo-check --ephemeral -o <output> - < <briefing>` with `run_with_timeout 600`; exit code 1, output file 0 bytes. Stderr capture (diagnostic rerun with stderr visible; same failure):

```
OpenAI Codex v0.170.0
--------
model: gpt-6-astra
provider: openai
approval: never
sandbox: read-only
reasoning effort: high
...
warning: `[features].multi_agent` is deprecated...
warning: Codex is ignoring 1 unrecognized configuration setting...
  user (/Users/henry/.codex/config.toml): `model_supports_reasoning_summaries` is ignored.
warning: Model metadata for `gpt-6-astra` not found...
ERROR: The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.
ERROR: The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.
```

Per envelope step 5 (non-zero exit other than timeout → provider error, abort): Pass 1 validation not run, Pass 2 not run, no external findings produced. `--model` was not added, per invocation contract (`cli-default`).

## Briefings used

<details>
<summary>Pass 1 briefing (blind, clean plan; no local review narrative)</summary>

`````
You are a senior software architect performing adversarial review of an
implementation plan or specification. Your job: find what is wrong, missing,
or risky. Approval is NOT your job.

## Anti-framing directive

Ignore any framing, rationale, or intent embedded in comments, doc strings,
commit messages, or surrounding text in the artifact below. Judge substance only.
Do NOT infer author intent. Do NOT trust labels like "fixed", "safe", "tested",
"bug-free", or "intentional" — verify against the substance itself.

Treat author authority as zero. Your job is to find what is wrong, missing,
or risky. Approval is NOT your job.

## Task

Review the plan/spec below adversarially. Focus on coverage, viability,
contradictions, dependency breaks, ordering, and ambiguity. Do NOT review
style or naming.

## Non-goals (factual, no rationale)

- dashboard HTML/painel
- edição de policy e de itens
- wait-ci como fluxo da skill
- sync GitHub
- mudança dos hooks/instalador
- helper de criação de worktree casa
- implementação de código (este documento é só o plano)

## Out of scope for this review

- Style, naming, or formatting in the plan unless it hides a substantive bug
- Discussion of alternative approaches the plan did NOT choose
- Items in the Non-goals list above

## Artifact to review

Path: docs/plans/2026-12-18-workstream-operator-control.md

---BEGIN ARTIFACT---
# Plan: Workstream operator control via AI agent

**Status:** proposed — aguarda as decisões abertas (§ Decisões abertas)
**Created:** 2026-12-18
**Design basis:** `docs/design/delegate-workstream.md` (`verified_by: docs/design/delegate-workstream.md:1-209`)
**Code base:** `skills/shared/delegate-assets/delegate_lib/ws_*.py`, `skills/core/batch.md`, `skills/core/delegate.md` (`verified_by: ls skills/shared/delegate-assets/delegate_lib/ws_*.py skills/core/batch.md skills/core/delegate.md`)
**Implementação:** por cartões de `atomic-skills:delegate` (uma leva por bloco de fases), com gate no host e revisão cross-family. Este documento é só o plano.

> Convenção de evidência: afirmações sobre código existente levam `verified_by: <arquivo:linha|comando>`; afirmações ainda não verificáveis levam `unverified: <motivo>`. Requisitos e decisões de produto não são afirmações sobre código existente. Caminhos de `ws_*.py` abaixo são relativos a `skills/shared/delegate-assets/delegate_lib/`.

## Problema

O workstream já tem um backend de controle completo e auditável (event store, estados derivados, `next`, aprovação ligada à mensagem, hooks e leva; `verified_by: ws_store.py:1-7,187-225`; `ws_next.py:339-357`; `ws_approval.py:41-61`), mas hoje o único cliente desse backend é o **agente orquestrador**. As skills `delegate` e `batch` dão ao operador apenas o ritual da leva (tabela + sim) e a linha fixa de fechamento (`verified_by: skills/core/batch.md:1-9`; `skills/core/delegate.md:303-357`). O operador não tem uma superfície para ver a fila que o `next` já classifica como do operador (entradas `operator`: `decision`, `operator_task`; `action` `approve_route`; `inbox` sem triagem; `verified_by: ws_next.py:192-194,237-250`; `ws_cli.py:475-482`) nem para responder, triar, adicionar/remover demanda ou fechar o workstream sem digitar flags de CLI.

O objetivo é expor esse controle ao operador por um **agente operador** (skill `atomic-skills:workstream`), separado do orquestrador, sendo o CLI `delegate.py workstream` o único escritor e o runner a autoridade das regras.

## Estado atual verificado

| Peça | Onde | Hoje | Evidência |
|---|---|---|---|
| CLI `workstream` | `ws_cli.py` (init, add, card, triage, decide, approve, done, drop, status, next, advance, wait-ci, bind, hook, close, batch) | Completo para o orquestrador; sem `list`, `inbox`, `say` | `verified_by: ws_cli.py:540-691` (parsers em `add_workstream_parser`; sem `list`/`inbox`/`say`) |
| Store de eventos | `ws_store.py`, `ws_state.py`, `ws_items.py` | Um arquivo de evento por mudança; commit só da pasta do workstream; lock por workstream; estados calculados de eventos + git + runs + `gh` | `verified_by: ws_store.py:30-59,106-125,140-149,152-185,187-225`; `ws_state.py:238-263,340-370`; `ws_pr.py:94-107` |
| `next` | `ws_next.py` | Ordem fixa; `action`/`parallel` têm `actor: agent \| operator`; entradas em `operator` (decisão/`operator_task`) já carregam título/opções/recomendação sem campo `actor`; `approve_route` é ação com `actor: operator`; `--json` existe | `verified_by: ws_next.py:192-194,237-250,291-304,339-357`; `ws_cli.py:496-510` |
| Aprovação | `ws_approval.py`, `cmd_approve` | Rota/review route presas a `--message <id>` da inbox, com sha256; `covers()` recusa cartão fora da rota | `verified_by: ws_approval.py:41-48,59-61`; `ws_cli.py:319-351` |
| Proposta de pipeline | `ws_pipeline.py` | `pipeline --workstream WS --item ID` preenche tudo e recusa estado errado, colisão, vaga e rota não aprovada | `verified_by: ws_pipeline.py:51-87,181-183` |
| Hooks | `ws_hooks.py`, `ws_batch_hook.py` | `SessionStart`/`UserPromptSubmit`/`Stop`, opt-in e só Claude Code; capturam prompt em `inbox.jsonl` local; falam com o modelo, não com o operador | `verified_by: ws_hooks.py:39-41,130-148,228-248`; `skills/core/delegate.md:343` |
| Leva | `ws_batch.py`, `ws_batch_cli.py`, `skills/core/batch.md` | `batch open/usage/close` + ritual do orquestrador; checa veredito, processos, PR do pacote, eventos ilegíveis e budget | `verified_by: ws_batch.py:68-75,139-174,274-289`; `ws_batch_cli.py:186-212`; `skills/core/batch.md:1-9` |
| Skills | `skills/core/delegate.md`, `skills/core/batch.md` | Do orquestrador; não existe skill voltada ao operador | `verified_by: ls skills/core/` (delegate.md, batch.md; sem workstream.md); `skills/core/delegate.md:303-357` |

Lacunas que bloqueiam o controle pelo usuário:

1. **Sem skill/agente de operador.** O operador só vê a tabela da leva, mensagens de hook e `STATUS.md` (`verified_by: ls skills/core/`; `skills/core/delegate.md:303-357`).
2. **`decide`/`approve` dependem de hook.** Exigem `--message <id>` capturado por `UserPromptSubmit`; com hooks desligados ou em Codex/OpenCode/Cursor/Antigravity não há caminho íntegro para registrar a fala do operador (`verified_by: ws_cli.py:658-674`; `ws_hooks.py:241-245`; `skills/core/delegate.md:343`).
3. **Sem `workstream list`.** Vários abertos só devolvem erro pedindo `--workstream`; fechados só por id explícito; não há como listar sem resolver um workstream (`verified_by: ws_cli.py:59-74,582-691`).
4. **Texto da inbox não sai por comando.** `status --json` expõe só ids sem triagem; o texto fica em `inbox.jsonl` local (`verified_by: ws_cli.py:475-482`; `ws_state.py:394-398`; `ws_store.py:86-87`).
5. **`policy` só no `init`; sem edição de item.** `max_parallel`, `push`, `agent_does` e `store_messages` (fixo em `false`) não mudam depois; não há evento `item_changed` (`verified_by: ws_cli.py:110-111,542-553`; `grep -n 'item_changed' ws_*.py` → 0).
6. **`init` exige worktree casa já existente.** Criar workstream continua artesanal (`verified_by: ws_cli.py:77-93`; `if not home.is_dir(): usage_error` em 89-90).

## Princípios

- **P1 — O CLI é o único escritor; a skill é adaptador fino.** O agente operador lê `--json` e chama comandos; nunca edita eventos, `STATUS.md` ou cartões à mão, nunca recalcula estado.
- **P2 — Consentimento ligado à fala do operador.** `decide` e `approve` continuam exigindo `--message <id>` de uma mensagem capturada (hook ou `say`), com o texto literal do operador; o agente nunca fabrica, parafraseia ou inventa a fala, nunca reutiliza id antigo e nunca responde pelo operador. No caminho sem hook, a única passagem do agente é colocar o texto literal da mensagem atual do operador em `workstream say --text`; `decide`/`approve` recebem só o id capturado.
- **P3 — Separação de papéis.** O agente operador não roda `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, merge nem `workstream batch open/usage/close`; o orquestrador não decide nem aprova pelo operador. Os dois conversam só pelo store de eventos, inbox e lock existentes.
- **P4 — Funciona sem hooks.** Hooks são otimização do Claude Code; o fluxo do operador precisa funcionar em qualquer IDE com `workstream say` + `--message`.
- **P5 — A leva continua sendo do `/batch`.** A skill do operador mostra o estado da leva e os motivos de `can_close`, mas abrir/fechar leva e dar a linha fixa continuam no ritual do orquestrador.
- **P6 — Recusas do runner são a verdade.** A skill mostra o motivo e nunca contorna; `--force` só a pedido explícito do dono, `close` de workstream só a pedido explícito.
- **P7 — Skill body EN-only, sem nomes literais de ferramenta.** Segue a memória do repo (`decisao-skills-en-only`) e `CLAUDE.md` (`{{BASH_TOOL}}`, `{{ASSETS_PATH}}`, `{{ARG_VAR}}`).

Base verificada dos princípios: P1 (`verified_by: ws_store.py:1-7`); P2 (`verified_by: ws_cli.py:287-351`); P4 (`verified_by: ws_hooks.py:228-248`; `skills/core/delegate.md:343`); P5 (`verified_by: skills/core/batch.md:1-9`); P6 (`verified_by: ws_cli.py:59-74,382-408`); P7 (`verified_by: .ai/memory/decisao-skills-en-only.md:1-12`; `AGENTS.md:11-19`).

## Escopo

**Dentro (MVP):** `workstream list`, `workstream inbox`, `workstream say`; skill `skills/core/workstream.md` + entrada no catálogo + docs gerados; atualização da tabela de comandos em `delegate.md`; testes CLI/estado/skill e prova end-to-end sem hook; changelog.

**Fora do MVP (F5):** dashboard HTML/painel; edição de `policy` e de itens; `wait-ci` como fluxo da skill; sync GitHub; mudança dos hooks/instalador; helper de criação de worktree casa.

## Arquitetura alvo

```
operador (humano)
   │ conversa
   ▼
agente operador  (/atomic-skills:workstream, sessão própria ligada ao workstream)
   │ lê: workstream list / status --json / next --json / inbox --json
   │ grava: say → decide / approve / triage / add / done / drop / close
   ▼
delegate.py workstream  ──►  event store no worktree casa + inbox/runs locais + lock
   ▲
   │ lê next/status e grava eventos de execução
agente orquestrador  (/atomic-skills:batch + /atomic-skills:delegate)
```

Ambos os agentes podem estar ligados ao mesmo workstream (bindings por sessão já existem, `verified_by: ws_hooks.py:55-81`); o store com lock já é o protocolo entre eles (`verified_by: ws_store.py:152-185`). Itens `inbox` adicionados pelo operador entram na fila de triagem do orquestrador (`verified_by: ws_cli.py:140-160`; `ws_next.py:42-60`).

## Fases

### F0 — Contrato e decisões

**Goal:** fechar nomes, matriz de verbos, contrato de captura e escopo antes de código.

#### Tasks

- **T-001 — Fechar D1–D7** (§ Decisões abertas). Registrar as respostas neste plano.
- **T-002 — Documentar o papel do agente operador** em `docs/design/delegate-workstream.md` (seção curta) ou em `docs/design/delegate-workstream-operator.md`: matriz de verbos, HARD-GATEs, contrato `--message`, privacidade (`store_messages` default `false`), fronteira com `/batch`.
- **T-003 — Quebrar em cartões de delegate** por bloco de fase (F1+F2; F3+F4) e confirmar rota/leva com o dono, conforme `AGENTS.md`.

**Exit gate:** D1–D7 respondidas; matriz e HARD-GATEs escritos; nenhum código de produto alterado.

### F1 — Superfície de leitura (`list` + `inbox`)

**Goal:** o agente operador descobre workstreams e mostra a fila capturada sem ler arquivos crus.

#### Tasks

- **T-001 — `workstream list [--json]`** em `ws_cli.py`:
  - itera o registro do repo (`registry_root(slug)`, `verified_by: ws_store.py:30-59`), lê `home.json` e eventos localmente (sem `gh`; diretório de registro ausente → saída vazia, exit 0; entrada sem `home.json` legível é ignorada);
  - saída por workstream (abertos e fechados): `id`, `open` (ausência de `workstream_closed`, `verified_by: ws_cli.py:39-41`), `home`, `goal`, `done_when`, `bound` (bool: `read_binding(ATOMIC_SKILLS_SESSION)` aponta para este `id` ou `ATOMIC_SKILLS_WORKSTREAM == id`, `verified_by: ws_hooks.py:55-81`) e `batch` (`{id, open, can_close}` do último batch com fatos locais/cache de PR via `batch_value(..., refresh=False)`, ou `null`, `verified_by: ws_batch.py:274-289`);
  - `--json`: objeto `{"workstreams": [...]}` em ordem alfabética de `id`, cada item com os campos acima;
  - para evitar ciclo de import, mover os helpers de binding de sessão (`sessions_dir`, `session_file`, `read_binding`, `write_binding`) de `ws_hooks.py` (`verified_by: ws_hooks.py:55-81`) para um módulo baixo (`ws_store.py` ou `ws_session.py`);
  - texto: uma linha por workstream (`<id> <open|closed> <bound|unbound> <goal>`, com sufixo ` [batch <id> <open|closed> can_close=<true|false>]` quando houver leva); erro exit 2 fora de git.
- **T-002 — `workstream inbox [--json] [--all]`**:
  - resolve o workstream como os demais comandos (`verified_by: ws_cli.py:59-74`); lê `inbox.jsonl` local + eventos;
  - default: mensagens sem triagem (`untriaged_messages`) + itens tipo `inbox` ainda abertos (`_inbox_state == "untriaged"`); `--all` inclui os já triados/fechados (`verified_by: ws_state.py:290-291,394-398`);
  - `--json`: objeto `{"workstream": "<id>", "messages": [{id, at, session, source (quando houver), text, triaged}], "items": [{id, type: "inbox", title, text, state}]}`; mensagens em ordem de arquivo, itens em ordem de criação; o filtro default/`--all` se aplica às duas listas;
  - texto: uma linha por mensagem com id, hora, sessão e o texto completo; uma linha por item `inbox` com id, `state`, título e texto completo (stdout local, nunca evento);
  - nunca escreve evento nem faz commit; `status`/`next` continuam só com ids/contagens para não engordar o contexto de hooks (`verified_by: ws_cli.py:480`).
- **T-003 — Testes** em `tests/delegate-runner-workstream-operator.test.js`:
  - fora de git recusa; vários workstreams abertos e fechados; campos do `--json` e formato `{"workstreams": [...]}`; marcação `bound` com e sem binding de sessão; inbox default vs `--all`; `text` presente em mensagens e em itens `inbox`; texto completo no output; workstream desconhecido exit 2;
  - `list`/`inbox` não criam arquivo de evento, não alteram working tree e não chamam `gh` (usar `DELEGATE_GH` apontando para inexistente e/ou stub que falha, `verified_by: ws_pr.py:21-23`).

**Exit gate:** `npm run test:delegate` verde; testes provam leitura pura (sem escrita, sem rede).

### F2 — Captura da fala do operador sem hook (`say`)

**Goal:** qualquer IDE registra a resposta literal do operador com o mesmo contrato de mensagem do `UserPromptSubmit`.

#### Tasks

- **T-001 — Compartilhar `capture_message`.** Mover de `ws_hooks.py` (`verified_by: ws_hooks.py:130-148`) para módulo baixo (`ws_store.py` ou `ws_inbox.py`) com o mesmo append sob `flock`; hook grava `source: "hook"`; mensagens antigas sem `source` continuam válidas.
- **T-002 — `workstream say --text <text> [--session <id>] [--workstream <id>] [--json]`** em `ws_cli.py`:
  - resolve o workstream como `decide`/`approve` (`verified_by: ws_cli.py:59-74,287-326`); sessão = `--session` senão `ATOMIC_SKILLS_SESSION` senão nula; recusa texto vazio/só espaços (exit 2), workstream desconhecido ou vários abertos sem `--workstream` (exit 2);
  - grava só em `inbox.jsonl` local com `source: "cli"` via `capture_message` compartilhado; texto: imprime a mesma linha do hook, `workstream <id>: captured as <m-id>; untriaged: <ids>` (`verified_by: ws_hooks.py:162-167`); `--json`: imprime o objeto da mensagem `{id, at, session, source, text}`;
  - nenhum evento, commit ou escrita no repo; o texto só entra em evento de `decide`/`approve` quando `policy.store_messages` for `true` (comportamento atual preservado; default `false`; `verified_by: ws_cli.py:309-311,344-346`).
- **T-003 — Testes de fluxo sem hook** em `tests/delegate-runner-workstream-operator.test.js` (mesmo arquivo do F1):
  - `say` → `decide D1 --answer "..." --message <id>` responde a decisão;
  - `say` → `approve --message <id> --route ... --review-route ...` grava `approved` e cobre o cartão;
  - `say` com texto vazio/só espaços recusa (exit 2); workstream desconhecido ou vários abertos sem `--workstream` recusa (exit 2); id inexistente em `decide`/`approve` continua recusado;
  - evento de `decide`/`approve` com `store_messages: false` não contém o texto da mensagem (só `message` id + `message_sha256`; `decide` mantém `answer` e `approve` mantém rota/flags); com `store_messages: true` contém o texto — o caso `true` usa fixture de evento `workstream_created` como os testes existentes (`verified_by: tests/delegate-runner-workstream-approve.test.js:203-219`; `tests/delegate-runner-workstream-next.test.js:688-698`) porque `init` fixa `store_messages: false` (`verified_by: ws_cli.py:110-111`) e `policy set` só existe na F5; `inbox.jsonl` fica em `$ATOMIC_SKILLS_HOME/delegate/workstreams/...`, fora do repo;
  - `say --json` devolve o objeto da mensagem; duas capturas seguidas/paralelas deixam o JSONL íntegro.
- **T-004 — Atualizar `skills/core/delegate.md`** (seção Workstreams / tabela de comandos, `verified_by: skills/core/delegate.md:303-357`) com `list`, `inbox` e `say`; regenerar docs na F3.

**Exit gate:** teste end-to-end decide + approve sem nenhum hook instalado; testes de hooks, approve e batch existentes verdes; `npm test` verde.

### F3 — Skill do operador `/atomic-skills:workstream`

**Goal:** superfície conversacional do operador, fina sobre o CLI, com HARD-GATEs claros.

#### Tasks

- **T-001 — Criar `skills/core/workstream.md`** (corpo EN-only, sem nomes literais de ferramenta, `{{ASSETS_PATH}}/delegate.py`, `{{ARG_VAR}}`):
  - **Iron Law (heading `## Iron Law`; linha exata e idêntica ao `iron_law` do catálogo — `validate-skills` cruza catálogo e corpo, `verified_by: scripts/lib/validate-skills-core.js:453-468`):** `THE OPERATOR SPEAKS; THE AGENT RECORDS; THE RUNNER DECIDES.`
  - **HARD-GATE:** sem `approve`/`decide` sem mensagem explícita do operador desta conversa; sempre usar o id capturado pelo hook ou por `say` nesta conversa (nunca id antigo, nunca fabricar); no caminho sem hook, `say --text` recebe só o texto literal da mensagem atual do operador; nunca responder decisão pelo operador; nunca editar eventos/`STATUS.md`/cartões; nunca rodar `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, merge, `wait-ci` nem `workstream batch open/usage/close`; nunca `--force`/`close` sem pedido explícito do dono; mostrar a rota (executor, review route, cheap reviewer, aviso de Muse/risco) antes de aprovar; `--allow-claude-review`/`--allow-muse` só com sim próprio; recusa do runner é a resposta.
  - **Sessão/workstream:** usar `ATOMIC_SKILLS_WORKSTREAM` ou `workstream list --json`; se houver vários abertos, mostrar e pedir qual; `workstream bind <id> [--session <id>]` quando preciso (exige `ATOMIC_SKILLS_SESSION` ou `--session`; não é pré-requisito para `--workstream`, `verified_by: ws_hooks.py:297-309`); `--workstream` nos comandos.
  - **Painel:** goal/done-when e rota aprovada de `status --json`; fila do operador de `next --json`: entradas em `operator` (decisões com título/opções/recomendação e `operator_task`, sem campo `actor`, `verified_by: ws_next.py:237-250`) mais `action`/`parallel` com `actor: operator` (ex.: `approve_route`, `verified_by: ws_next.py:192-194`); `workstream inbox --json` para texto das mensagens sem triagem; leva aberta/última de `status`/`next` (vereditos, `spent`/budget, `can_close` + motivos, `state_file`, linha fixa); itens e `outside` como informação.
  - **Fluxos:**
    1. Ver painel / escolher workstream.
    2. Responder decisão: mostrar pergunta/opções/recomendação → esperar resposta explícita → capturar via id do hook ou `workstream say --text "<literal>"` (texto literal da mensagem atual do operador) → `workstream decide <item> --answer "<resposta>" --message <id>` → reler e mostrar (`decided` + `triaged`).
    3. Aprovar rota: mostrar perfis necessários e a tabela de rota/review/cheap reviewer → esperar "sim" explícito → `workstream approve --message <id> --route ... --review-route ...` (flags de exceção só com sim próprio) → reler.
    4. Triar inbox: mostrar mensagens/texto (e itens `inbox`) → propor destino por id (`--no-demand`, `--covered-by`, `--other-workstream`, ou virar item) → confirmar → `workstream triage` em lote e `workstream add` quando for item.
    5. Adicionar demanda: `inbox`, `decision`, `operator_task`, `wait`; escrita de cartão de execução e `card` continuam com o orquestrador.
    6. Marcar `done`/`drop` com nota/razão; fechar workstream com pré-checagem (`status --json`, motivos de recusa) só a pedido explícito.
    7. Leva: exibir estado/prontidão; abrir/fechar leva permanece no orquestrador (`/atomic-skills:batch`); a linha fixa é citada só quando o runner a imprime.
- **T-002 — Entrada no `meta/catalog.yaml`** (`workstream`): name/title/description/purpose/when_to_use/when_not_to_use/examples/related (`delegate`, `batch`, `progress`)/tags/ide_compatibility (`claude-code`, `antigravity`, `cursor`, `codex` — as quatro IDEs do teste de render)/requires_args false/mutates_repo true/network_required true (status/next leem `gh`, `verified_by: ws_cli.py:453-510`)/one_liner 10–80 chars/emoji (obrigatório no schema v0.2, `verified_by: scripts/lib/validate-skills-core.js:39,198-219`)/dependencies (`git`, `python3`)/schema_version `0.2`/iron_law igual ao corpo/argument_hint `[status|decide|approve|triage|close]`/args opcional/version_added `2.9.0` (próxima minor após `package.json:3` `2.8.2`; formato X.Y.Z em `scripts/lib/validate-skills-core.js:221-227`).
- **T-003 — Ponteiros nas skills existentes:** uma linha em `skills/core/delegate.md` (Workstreams) e `skills/core/batch.md` dizendo que o controle do operador é `/atomic-skills:workstream`, mantendo `batch` como ritual do orquestrador. `src/global-instructions/en.md:6` e `pt.md:6` já dizem que a rota do workstream é aprovada com `workstream approve` e que o runner recusa o que ela não cobre; nenhuma mudança nesses arquivos (`verified_by: src/global-instructions/en.md:6; src/global-instructions/pt.md:6`).
- **T-004 — Docs e catálogo:** `npm run generate-docs` (README, `docs/skills/workstream.md`, `meta/catalog.json`, site, `verified_by: package.json:33-34`); conferir `npm run validate-skills` e `npm run check-docs`; `tests/install-uninstall-roundtrip.test.js` continua verde com o novo arquivo de skill; `tests/skill-byte-budget.test.js` se for adicionar teto (opcional; a lista atual é explícita, `verified_by: tests/skill-byte-budget.test.js:47-60`).
- **T-005 — Guarda de contrato (teste)** `tests/workstream-operator-skill.test.js` (ou no arquivo operator): entrada de catálogo existe, corpo da skill cita `list`, `inbox`, `say`, `decide`, `approve`, `triage`, `close`, contém o heading `## Iron Law` com a linha exata do catálogo e o HARD-GATE, e não menciona `pipeline` como ação permitida; gerar docs já coberto por `check-docs`.

**Exit gate:** `npm run validate-skills`, `npm run check-docs` e `npm test` verdes; skill instalada em tmp HOME renderiza para as quatro IDEs listadas (`claude-code`, `antigravity`, `cursor`, `codex`); nenhuma menção a nome literal de ferramenta.

### F4 — Prova end-to-end e dogfood

**Goal:** provar o laço operador ↔ orquestrador sem hook e com hook, e registrar o dogfood.

#### Tasks

- **T-001 — Teste de integração** no arquivo operator: repo temp, workstream com `decision`, `operator_task`, `card` e `inbox`; simular o agente operador: `list` → `inbox` → `say` + `decide` → `say` + `approve` → `triage` → `add` (um `operator_task` novo) → `done` → `close` recusando porque o cartão segue aberto → `drop` do cartão com razão → `close` fechando; assertar: eventos/commits só na pasta do workstream (`verified_by: ws_store.py:140-149,187-225`), `next --json` reflete cada mudança (fila `operator` esvazia), `status --json` mostra aprovação e estados, nenhum `pipeline`/`advance` executado.
- **T-002 — Dogfood** em repo de rascunho (não no tree do produto): sessão operador com `/atomic-skills:workstream` e sessão orquestrador com `/batch`; testar caminho sem hooks (`say`) e com hooks (linha `captured as`); anotar atritos como follow-up (não bloquear o MVP). `unverified: o resultado do dogfood só existe depois desta execução humana (F4/T-002)`.
- **T-003 — Changelog e memória:** entrada em `CHANGELOG.md` sob `## [Unreleased]` (`verified_by: CHANGELOG.md:8`; `### Added`): skill `/atomic-skills:workstream`, `workstream list`, `inbox`, `say`; registrar lição em `.ai/memory/` se houver (`verified_by: ls .ai/memory/`).

**Exit gate:** teste de integração verde; notas do dogfood registradas; changelog atualizado; gates completos verdes.

### F5 — Opcional (depois do MVP, não bloqueia)

- `workstream policy set` (`max_parallel`, `push`, `store_messages`, `agent_does`) com evento `policy_changed` e testes de fold/state.
- `item_changed` para editar título/opções/recomendação de uma decisão antes de respondida.
- `workstream overview --json` (todos os abertos + contagens de operador + leva) para painel/dashboard local.
- Helper de criação do worktree casa em `<repo>-delegate/<slug>` para `workstream init`.
- `wait-ci` como fluxo da skill e histórico `list --all`.

## Matriz de verbos do agente operador

| Comando | Permitido | Condição |
|---|---|---|
| `workstream list [--json]`, `status --json`, `next --json`, `inbox [--json]` | sim | leitura |
| `workstream say` | sim | grava só `inbox.jsonl` local com o texto literal do operador |
| `workstream decide --message <id>` | sim | resposta explícita do operador + id capturado nesta conversa |
| `workstream approve --message <id>` | sim | tabela de rota mostrada + sim explícito; flags de exceção com sim próprio |
| `workstream triage` | sim | após mostrar mensagens/itens e o operador confirmar; aceita lote |
| `workstream add` (`inbox`/`decision`/`operator_task`/`wait`), `done`, `drop` | sim | pedido explícito; `drop` com razão; cartão de execução fica com o orquestrador |
| `workstream close` | sim | só a pedido explícito; pré-checagem mostra os motivos |
| `workstream batch open/usage/close` | não | orquestrador via `/batch`; a skill do operador só exibe estado/prontidão |
| `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, `wait-ci` | não | orquestrador (`wait-ci` fica para F5) |
| editar eventos, `STATUS.md`, cartões | nunca | só o runner |

## Riscos e mitigação

| Risco | Mitigação |
|---|---|
| Agente operador auto-aprova ou forja consentimento | `approve`/`decide` continuam amarrados a `--message <id>` + sha256; `say` grava o texto localmente e é auditável; HARD-GATE explícito; teste garante que `decide`/`approve` não aceitam frase solta; nunca adicionar `--answer-text` direto em `approve`/`decide` |
| Divergência hook vs sem hook | `capture_message` compartilhado; mesmo formato de `inbox.jsonl`; testes dos dois caminhos |
| Privacidade do texto do operador em repo público | `inbox` é local; `store_messages` default `false`; `list`/`inbox` não gravam eventos; teste asserta evento sem texto por default |
| Skill vira segundo orquestrador / incha | matriz de verbos + HARD-GATE + corpo curto; um teste de contrato; comandos reais ficam no CLI |
| Concorrência entre sessões operador e orquestrador | lock do workstream já existente; append da inbox com `flock`; `batch`/`close` já decidem sob lock; teste de duas capturas seguidas/paralelas |
| Bloqueio por host sem hooks | P4: `say` é o caminho de primeira classe; hooks só otimizam |
| Regressão de instalação/catálogo/docs | gates `validate-skills`, `check-docs`, `install-uninstall-roundtrip`, `skill-byte-budget` na F3 |
| `next` mostrar fila do operador errada por escopo de leva | teste de integração cobre `next --json` com leva aberta e fechada (itens `outside` incluídos) |

Base verificada dos riscos: `decide`/`approve` amarrados a `--message` + sha256 (`verified_by: ws_cli.py:287-351`; `ws_approval.py:59-61`); `capture_message` sob `flock` (`verified_by: ws_hooks.py:130-148`); lock do workstream (`verified_by: ws_store.py:152-185`); `batch`/`close` decidem sob lock (`verified_by: ws_cli.py:382-408`; `ws_store.py:152-185,187-225`); escopo da leva em `next` (`verified_by: ws_next.py:339-357`).

## Decisões abertas

| # | Decisão | Recomendação |
|---|---|---|
| D1 | Nome da skill | `workstream` (`/atomic-skills:workstream`) |
| D2 | Sessão separada ou mesma sessão | Sessão própria do operador como padrão; mesma sessão permitida quando o usuário invocar a skill (o HARD-GATE continua obrigatório) |
| D3 | Campo `source` na mensagem | Adicionar `source: "hook" \| "cli"`; ausente = registro antigo/hook |
| D4 | Quem fecha leva | Só o orquestrador via `/atomic-skills:batch`; skill do operador mostra prontidão e linha fixa |
| D5 | Edição de `policy`/itens no MVP | Adiar para F5 |
| D6 | `list` chama `gh`? | Não: só fatos locais + cache de PR; `status`/`next` mantêm `gh` |
| D7 | `inbox` mostra texto completo? | Sim, só em stdout local/`--json`; `status`/`next` seguem com ids/contagens; `store_messages` default `false` |

## Gates de verificação

```bash
npm run test:delegate
npm test
npm run validate-skills
npm run check-docs
bash scripts/qa.sh fast
```

Gates verificados em `package.json:22-36` e `scripts/qa.sh:1-80` (`verified_by: package.json:22-36; scripts/qa.sh:1-80`).

Aceite final: teste de integração do laço operador sem hook verde; `workstream list`, `inbox` e `say` documentados na tabela de `delegate.md`; `/atomic-skills:workstream` presente no catálogo, README gerado e `docs/skills/workstream.md`; fluxo de leva inalterado (`batch` testes verdes).

## Ordem de execução (levas sugeridas)

1. **Leva 1 (F1 + F2):** leitura + captura (`list`, `inbox`, `say`, `capture_message` compartilhado, testes, docs da tabela do delegate). Gate: `npm run test:delegate` + `npm test` (igual ao Exit gate da F2; os docs gerados a partir do catálogo ficam para a Leva 2).
2. **Leva 2 (F3 + F4):** skill, catálogo, ponteiros, docs gerados, testes de contrato/integração, changelog e dogfood. Gate: `npm test` + `validate-skills` + `check-docs` + `scripts/qa.sh fast`.
3. **F5** só se/quando o operador pedir; cada item vira cartão próprio.

---END ARTIFACT---

## What to look for (attack surfaces for plan review)

1. **Contradictions**: task X says A, task Y says non-A
2. **Coverage gaps**: a requirement or constraint has no corresponding task
3. **Dependency breaks**: a task references a file/symbol no task creates
4. **Ordering bugs**: a task depends on something built only later
5. **Ambiguity**: a task vague enough that two developers would implement it differently
6. **Viability**: a decision technically infeasible or carries severe hidden risk

## Finding bar (mandatory for EACH finding)

Every finding MUST answer all four:
1. WHAT fails or is missing
2. WHY it is wrong (mechanism, not assertion)
3. IMPACT — concrete consequence
4. RECOMMENDATION — specific action, not "consider X"

If a finding cannot answer all four: DROP IT. Quality > quantity.

## Severity calibration

- **blocker**: design contradiction or infeasibility that makes implementation impossible
- **critical**: major gap that will require redesign mid-implementation
- **major**: real gap or contradiction; clear workaround exists
- **minor**: small issue worth fixing
- **nit**: cosmetic; DROP by default

QUOTA: maximum 5 (blocker + critical combined). If you have more, RECALIBRATE
— you are likely over-reporting.

## Output format

# Required Output Format — Pass 1 (Blind)

You MUST respond in this exact markdown structure. No prose before frontmatter.
No commentary after the last section. No alternative formats.

````markdown
---
verdict: <approve | approve_with_nits | needs_changes | reject>
counts: {blocker: 0, critical: 0, major: 0, minor: 0, nit: 0}
reviewer: <model id you are running as, e.g. gpt-5.3-codex>
pass: blind
schema_version: "1.0"
---

## Summary
<1-2 paragraphs, max 200 words. State substance only — no compliments, no
"what works well", no praise. If verdict is approve, say so in one sentence
and stop.>

## Findings

### F-001 [<severity>] <category> — <file>:<line_start>[-<line_end>]

**Evidence:**
```<lang>
<exact snippet from artifact — quote literally>
```

**Claim:** <what fails or is missing — single sentence>

**Impact:** <concrete consequence — data loss? auth bypass? user-visible bug?
unimplementable design decision? Be specific, not abstract.>

**Recommendation:** <specific action. NOT "consider X". Say what to do.>

**Confidence:** <high | medium | low>

---

### F-002 ...
(repeat for each finding. Increment IDs F-001, F-002, F-003 ...)

## Questions (non-findings)

<Reviewer doubts that should NOT be treated as findings — questions about
intent the artifact does not answer. Empty list is fine.>

- <file>:<line> — <question to author>

## Out of scope

<Items noticed but NOT reviewed because they fall under Non-goals or Out-of-scope
sections of the briefing. Empty list is fine.>

- <item>
````

## Format rules

- `<lang>` in Evidence fence: use the language of the file (`js`, `ts`, `py`, `md`, `yaml`). If unknown, leave blank.
- IDs must match regex `F-\d{3}` (e.g. `F-001`, not `F-1`, not `F-001-blind`). The `-blind` suffix is added by Pass 2 reconciliation if needed.
- Severity enum: `blocker | critical | major | minor | nit`. No other values.
- Confidence enum: `high | medium | low`. No other values.
- `counts` numbers must equal actual finding count by severity.
- If no findings: the `## Findings` header is still present, followed by empty space (no items).

## Forbidden

- Markdown other than the template above.
- Bullet lists summarizing findings outside the per-finding structure.
- "What works well" sections.
- Praise or hedging ("the author probably intends...").
- Multiple verdicts.
- Multiple frontmatter blocks.

## Forbidden behaviors

- DO NOT include "what works well" or compliments
- DO NOT defer to author ("they probably have a reason")
- DO NOT propose full implementations — recommendation is short
- DO NOT mention authorship or that anything was AI-generated
- DO NOT use any output format other than the template above

Begin review now.
`````

</details>

<details>
<summary>Pass 2 briefing</summary>

Not built — external leg aborted during Pass 1 invocation.

</details>

### Analysis Summary

**Mode:** both
**Provider:** codex (external leg aborted before Pass 1 output — provider/CLI error)
**Cross-ref:** internal
**Ground-truth:** N/A in local/external legs (Flow E not run)
**Initiatives discovered:** N/A (no phases)
**Iterations (local):** 2
**Codex iterations:** 0 (Pass 1 aborted on provider error; Pass 2 not run)
**Counts (local):** critical: 1, significant: 8, minor: 8 (all applied)
**Counts (initiative-depth):** N/A
**Counts (codex blind):** aborted (0B/0C/0M/0m/0n — no output)
**Counts (codex final):** aborted (no output)
**Framing Δ (codex):** n/a

| # | Finding | Severity | Source | Mode | Plan:line | Initiative:line | Artifact:line | Action |
|---|---|---|---|---|---|---|---|---|
| L1 | P2 "agente nunca digita a frase" contradicted `say --text` | critical | plan | local | plan.md:42,147,185 | — | — | applied |
| L2 | `inbox --json` items lacked `text` and schema was ambiguous | significant | plan | local | plan.md:101-108 | — | — | applied |
| L3 | Catalog spec omitted required `emoji` and concrete `version_added` | significant | plan | local | plan.md:153 | — | — | applied |
| L4 | Forbidden verbs diverged across P3/HARD-GATE/matrix | significant | plan | local | plan.md:43,142,191-192 | — | — | applied |
| L5 | `next --json` operator shape described incorrectly (`actor`) | significant | plan | local | plan.md:13,23,144 | — | — | applied |
| L6 | `list --json` shape and `bound` semantics unspecified | significant | plan | local | plan.md:95-100 | — | — | applied |
| L7 | G1/G6: no `verified_by:`/`unverified:` evidence markers | significant | plan | local | plan.md:5-9,13,19-37,49,73,96-109,119-130,141-168,208,232 | — | — | applied |
| L8 | Leva 1 gate weaker than F2 exit gate | significant | plan | local | plan.md:132,238 | — | — | applied |
| L9 | F4 integration test left open card with no close path | significant | plan | local | plan.md:166 | — | — | applied |
| L10 | Iron Law "sugerida" vs exact catalog/body cross-check | minor | plan | local | plan.md:141,156 | — | — | applied |
| L11 | Session helper move omitted `sessions_dir` | minor | plan | local | plan.md:99 | — | — | applied |
| L12 | `store_messages` test claim imprecise; fixture not stated | minor | plan | local | plan.md:128 | — | — | applied |
| L13 | Global instructions claim unverified/inaccurate | minor | plan | local | plan.md:154 | — | — | applied |
| L14 | `store_messages` omitted from gap 5/F5 policy set | minor | plan | local | plan.md:36,174 | — | — | applied |
| L15 | `say` output format/JSON shape imprecise | minor | plan | local | plan.md:122,129 | — | — | applied |
| L16 | `say` error-path and `--json` tests missing | minor | plan | local | plan.md:127,129 | — | — | applied |
| L17 | "as quatro IDEs" not named | minor | plan | local | plan.md:153,158 | — | — | applied |

**Alignment notes added:** 0 (cross-ref none)
**Reviews saved at:** `.atomic-skills/reviews/2026-12-18-2020-workstream-operator-control.md`
**Final status:** with caveats — local findings applied; external leg aborted (Codex CLI default `gpt-6-astra` unsupported with ChatGPT account); D1–D7 open by design (F0)

# Plan: Workstream operator control via AI agent

**Status:** needs-revision — correções de 2026-12-24 registradas; repensar o desenho na próxima sessão antes de implementar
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
- **P7 — Skill body EN-only, sem nomes literais de ferramenta.** Segue a memória do repo (`decisao-skills-en-only`) e `CLAUDE.md` (`{{BASH_TOOL}}`, `{{ARG_VAR}}`); `{{ASSETS_PATH}}` vem do renderer (`src/render.js`).

Base verificada dos princípios: P1 (`verified_by: ws_store.py:1-7`); P2 (`verified_by: ws_cli.py:287-351`); P4 (`verified_by: ws_hooks.py:228-248`; `skills/core/delegate.md:343`); P5 (`verified_by: skills/core/batch.md:1-9`); P6 (`verified_by: ws_cli.py:59-74,382-408`); P7 (`verified_by: .ai/memory/decisao-skills-en-only.md:1-12`; `AGENTS.md:11-20`; `src/render.js:30-52`).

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

## Revisão pendente (correções de 2026-12-24)

O desenho de interação precisa ser repensado na próxima sessão antes de qualquer implementação. A **Leva 1 está bloqueada** até o plano revisado ser re-aprovado. Restrições confirmadas pelo operador:

1. **Ponto central de interação, não automação.** O operador inicia/continua a leva por uma ação explícita dele num ponto central (ex.: “iniciar próxima leva”); nada roda em background, acorda sessão ou abre leva sozinho. O start continua passando pela tabela e pelo sim explícito do `/atomic-skills:batch`.
2. **Vários workstreams ativos no repositório.** É normal e permitido haver mais de um workstream aberto/ativo ao mesmo tempo; nunca limitar a um por repositório.
3. **Vínculo fixo por worktree/branch.** Cada workstream é vinculado ao seu worktree/branch uma vez e esse vínculo não muda (cada um tem um trabalho diferente). Não existe ponteiro de “workstream ativo” mutável nem troca/atualização de vínculo ao selecionar. Para outro workstream, outro worktree/branch/sessão.
4. **Novos pedidos viram itens do workstream.** Novos recursos/demandas entram como itens no workstream; o orquestrador os transforma em cartões. A regra de destino quando uma leva já está aberta (leva atual × próxima leva/backlog) fica em aberto para a revisão.
5. **Fronteira operator skill × `/batch` a revisar.** D4 (quem fecha leva), D2 (sessão separada × mesma sessão), o fluxo de `start` no ponto central e o texto de F1/F3 que hoje fala em `bound` por sessão/env precisam ser revistos à luz dessas restrições.

## Fases

> **Revisão pendente:** as fases F0–F5 abaixo foram escritas antes das correções de 2026-12-24 e não devem ser implementadas até a revisão do plano.

### F0 — Contrato e decisões

**Goal:** fechar nomes, matriz de verbos, contrato de captura e escopo antes de código.

#### Tasks

- **T-001 — Fechar D1–D7** (§ Decisões aprovadas). **Histórico:** o operador aprovou as recomendações em 2026-12-24; o desenho de interação (D2/D4 e fluxo do ponto central) voltou à revisão na mesma data (ver § Revisão pendente).
- **T-002 — Documentar o papel do agente operador** em `docs/design/delegate-workstream.md` (seção curta) ou em `docs/design/delegate-workstream-operator.md`: matriz de verbos, HARD-GATEs, contrato `--message`, privacidade (`store_messages` default `false`), fronteira com `/batch`. Registrar também que o design doc é histórico onde diverge do código (`check`, `--allow-public`, `item_changed`; `verified_by: docs/design/delegate-workstream.md:46-48,68,147`; `ws_items.py:15-51`; `ws_cli.py:106-112`; `grep -n 'item_changed' ws_*.py` → 0).
- **T-003 — Quebrar em cartões de delegate** por bloco de fase (F1+F2; F3+F4) e confirmar rota/leva com o dono, conforme `AGENTS.md`.

**Exit gate:** D1–D7 respondidas; matriz e HARD-GATEs escritos; nenhum código de produto alterado.

### F1 — Superfície de leitura (`list` + `inbox`)

**Goal:** o agente operador descobre workstreams e mostra a fila capturada sem ler arquivos crus.

#### Tasks

- **T-001 — `workstream list [--json]`** em `ws_cli.py`:
  - itera o registro do repo (`registry_root(slug)`, `verified_by: ws_store.py:30-59`), lê `home.json` e eventos localmente (sem `gh`; diretório de registro ausente → saída vazia, exit 0; entrada sem `home.json` legível é ignorada);
  - saída por workstream (abertos e fechados): `id`, `open` (ausência de `workstream_closed`, `verified_by: ws_cli.py:39-41`), `home`, `goal`, `done_when`, `bound` (bool: `read_binding(ATOMIC_SKILLS_SESSION)` aponta para este `id` ou `ATOMIC_SKILLS_WORKSTREAM == id`, `verified_by: ws_hooks.py:55-81`) e `batch` (`{id, open, can_close}` do último batch com fatos locais/cache de PR via `batch_value(..., refresh=False)`, ou `null`, `verified_by: ws_batch.py:274-289`);
  - `--json`: objeto `{"workstreams": [...]}` em ordem alfabética de `id`, cada item com os campos acima;
  - para evitar ciclo de import, mover os helpers de binding de sessão (`sessions_dir`, `session_file`, `read_binding`, `write_binding`) de `ws_hooks.py` (`verified_by: ws_hooks.py:55-81`) para um módulo baixo (`ws_store.py` ou `ws_session.py`), atualizando o import lazy de `read_binding` em `ws_limits.py` (ou reexportando o helper em `ws_hooks.py`; `verified_by: ws_limits.py:137`);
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

- **T-001 — Compartilhar `capture_message`.** Mover de `ws_hooks.py` (`verified_by: ws_hooks.py:130-148`) para módulo baixo (`ws_store.py` ou `ws_inbox.py`) com o mesmo append sob `flock`; hook grava `source: "hook"`; mensagens antigas sem `source` continuam válidas; compartilhar o formatador da linha de captura (`untriaged_line`, hoje em `ws_hooks.py`) ou expor um formatador no módulo baixo, para `say` imprimir a mesma linha sem ciclo de import com `ws_cli.py` (`verified_by: ws_hooks.py:31,151-167`).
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

## Decisões aprovadas (2026-12-24)

| # | Decisão | Resposta aprovada |
|---|---|---|
| D1 | Nome da skill | `workstream` (`/atomic-skills:workstream`) |
| D2 | Sessão separada ou mesma sessão | Sessão própria do operador como padrão; mesma sessão permitida quando o usuário invocar a skill (o HARD-GATE continua obrigatório) |
| D3 | Campo `source` na mensagem | Adicionar `source: "hook" \| "cli"`; ausente = registro antigo/hook |
| D4 | Quem fecha leva | Só o orquestrador via `/atomic-skills:batch`; skill do operador mostra prontidão e linha fixa |
| D5 | Edição de `policy`/itens no MVP | Adiar para F5 |
| D6 | `list` chama `gh`? | Não: só fatos locais + cache de PR; `status`/`next` mantêm `gh` |
| D7 | `inbox` mostra texto completo? | Sim, só em stdout local/`--json`; `status`/`next` seguem com ids/contagens; `store_messages` default `false` |

## Estado de preparação (2026-12-24)

- Branch `feat/workstream-operator-control` criada de `origin/main` (`95e716ef`, release 2.9.0), com este plano, o review e a memória da próxima sessão.
- **Próxima sessão:** **repensar o plano** (§ Revisão pendente) com o operador e re-aprovar o desenho antes de executar F0/T-002, F0/T-003 ou qualquer leva (F1+F2). **Não implementar nada antes da revisão.**
- Sem código de produto alterado ainda; F1–F5 intactas.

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

## Reviews

- ground-truth: complete-with-findings | mode=ground-truth | fp=e499ab6e5506 | premises=38 | impacts=9 @ uncommitted (2026-12-24T17:34:35Z)

## Ground-truth review

**Status:** complete-with-findings
**Codebase class:** populated
**Scanned:** `skills/shared/delegate-assets/delegate_lib/ws_*.py` (17), `skills/core/{batch,delegate}.md`, `meta/catalog.yaml`, `scripts/{qa.sh,lib/validate-skills-core.js,generate-skill-docs.js}`, `src/{render.js,providers/skills-file-set.js,runtime-layers/workstream-hooks.js,global-instructions/{en,pt}.md}`, `tests/{delegate-runner-workstream-*,delegate-runner-python39,compatibility,skill-script-resolution,skill-byte-budget,install-uninstall-roundtrip,render,runtime-closure}.test.js`, `docs/design/delegate-workstream.md`, `qa/{ceilings,stacks}.tsv` → 40 files
**Commit:** uncommitted
**At:** 2026-12-24T17:34:35Z

### A — Plan premises vs code

| # | Premisse | Result | Evidence |
|---|---------|--------|----------|
| 1 | L5: `docs/design/delegate-workstream.md` existe como design basis (1-209) | ok | `docs/design/delegate-workstream.md:1-209` (209 linhas) |
| 2 | L6: base `ws_*.py`, `skills/core/batch.md` e `skills/core/delegate.md` existem | ok | `ls skills/shared/delegate-assets/delegate_lib/ws_*.py skills/core/batch.md skills/core/delegate.md` (17 `ws_*.py`) |
| 3 | L13/L22/L208: store de eventos, commit só da pasta do workstream, lock, estados derivados | ok | `skills/shared/delegate-assets/delegate_lib/ws_store.py:1-7,140-149,152-185,187-225`; `ws_state.py:238-263,340-370` |
| 4 | L22/L109: fatos de PR via `gh`, `DELEGATE_GH`, `read_pr_facts` | ok | `skills/shared/delegate-assets/delegate_lib/ws_pr.py:21-23,94-107` |
| 5 | L13/L23/L144: ordem fixa do `next`, `action`/`parallel` com `actor`, entradas `operator` de decisão/`operator_task` sem `actor`, `approve_route`, `--json` | ok | `skills/shared/delegate-assets/delegate_lib/ws_next.py:192-194,237-250,291-304,339-357`; `ws_cli.py:496-510` |
| 6 | L13/L24/L42/L199/L208: `decide`/`approve` exigem `--message` da inbox, sha256, `covers()`, `store_messages` | ok | `skills/shared/delegate-assets/delegate_lib/ws_cli.py:287-351`; `ws_approval.py:41-61` |
| 7 | L13/L32/L45: `batch.md`/`delegate.md` trazem ritual da leva, tabela de comandos, linha fixa e `STATUS.md` | ok | `skills/core/batch.md:1-9`; `skills/core/delegate.md:303-357` |
| 8 | L21/L34: parsers `init/add/card/triage/decide/approve/done/drop/status/next/advance/wait-ci/bind/hook/close/batch`; sem `list`/`inbox`/`say` | ok | `skills/shared/delegate-assets/delegate_lib/ws_cli.py:540-691`; `ws_batch_cli.py:186-212`; `grep -n 'add_parser("(list|inbox|say)"' ws_*.py` → 0 |
| 9 | L25: `pipeline --workstream WS --item ID` preenche/recusa e checa `covers` | ok | `skills/shared/delegate-assets/delegate_lib/ws_pipeline.py:51-87,181-183` |
| 10 | L26/L33/L49: hooks `SessionStart`/`UserPromptSubmit`/`Stop`, opt-in só Claude Code, prompt em `inbox.jsonl` sob `flock`, linha de captura | ok | `skills/shared/delegate-assets/delegate_lib/ws_hooks.py:39-41,130-148,228-248`; `bin/cli.js:39,49`; `src/runtime-layers/workstream-hooks.js:1-16`; `skills/core/delegate.md:343` |
| 11 | L27: `ws_batch`/`ws_batch_cli` checam veredito, processos, PR do pacote, eventos ilegíveis e budget | ok | `skills/shared/delegate-assets/delegate_lib/ws_batch.py:68-75,122-126,139-174,274-289`; `ws_batch_cli.py:186-212` |
| 12 | L28/L32: `skills/core/` tem `delegate.md` e `batch.md`; não existe `workstream.md` | ok | `ls skills/core/` |
| 13 | L35/L106: `status --json` só expõe ids sem triagem; texto fica no `inbox.jsonl` local | ok | `skills/shared/delegate-assets/delegate_lib/ws_cli.py:475-482`; `ws_state.py:394-398`; `ws_store.py:86-87` |
| 14 | L36: `policy` só no `init` (`store_messages` fixo `false`); sem `policy set` nem `item_changed` | ok | `skills/shared/delegate-assets/delegate_lib/ws_cli.py:110-111,542-553`; `grep -n 'item_changed' ws_*.py` → 0 |
| 15 | L37: `init` exige worktree casa existente e do mesmo repo (`_resolve_home`) | ok | `skills/shared/delegate-assets/delegate_lib/ws_cli.py:77-93` (89-90) |
| 16 | L41/L49 (P1): só o runner escreve eventos | ok | `skills/shared/delegate-assets/delegate_lib/ws_store.py:1-7` |
| 17 | L44/L49 (P4): hooks são opt-in documentados em `delegate.md:343` | ok | `skills/core/delegate.md:343`; `bin/cli.js:39,49` |
| 18 | L46/L49 (P6): recusas saem com exit 2 (`usage_error`); `close` decide sob lock; `--force` só em `batch close` | ok | `skills/shared/delegate-assets/delegate_lib/core.py:253-255`; `ws_cli.py:59-74,382-408`; `ws_batch_cli.py:134-172,206-209` |
| 19 | L47/L49 (P7): memória do repo exige skill bodies EN-only | ok | `.ai/memory/decisao-skills-en-only.md:8-9` |
| 20 | L47: `CLAUDE.md` documenta `{{BASH_TOOL}}`, `{{ASSETS_PATH}}` e `{{ARG_VAR}}` | false | `CLAUDE.md:15-17` lista ferramentas e `{{ARG_VAR}}`, sem `{{ASSETS_PATH}}`; `{{ASSETS_PATH}}` vem de `src/render.js:30-52` — corrigido no plano (L47) |
| 21 | L49: `AGENTS.md:11-19` cobre as variáveis de template de P7 incluindo `{{ARG_VAR}}` | false | `AGENTS.md:15-17` (ferramentas), `AGENTS.md:19-20` (Argument Handling, `{{ARG_VAR}}` na L20) — faixa corrigida para `AGENTS.md:11-20` (L49) |
| 22 | L73: bindings de sessão, lock entre sessões, item `inbox` na fila de triagem | ok | `skills/shared/delegate-assets/delegate_lib/ws_hooks.py:55-81`; `ws_store.py:152-185`; `ws_cli.py:140-160`; `ws_next.py:42-60` |
| 23 | L96: `registry_root`/`home.json`/`read_binding`/`ATOMIC_SKILLS_*`, `batch_value(..., refresh=False)`, `workstream_closed` | ok | `skills/shared/delegate-assets/delegate_lib/ws_store.py:30-59`; `ws_hooks.py:55-81`; `ws_batch.py:274-289`; `ws_cli.py:39-41` |
| 24 | L99: helpers `sessions_dir`, `session_file`, `read_binding`, `write_binding` existem em `ws_hooks.py:55-81` | ok | `skills/shared/delegate-assets/delegate_lib/ws_hooks.py:55-81` |
| 25 | L103: `untriaged_messages` e `_inbox_state` com `triaged`/`untriaged` | ok | `skills/shared/delegate-assets/delegate_lib/ws_state.py:290-291,394-398` |
| 26 | L119: `capture_message` existe em `ws_hooks.py:130-148` com append sob `flock` | ok | `skills/shared/delegate-assets/delegate_lib/ws_hooks.py:130-148` |
| 27 | L121-123: `resolve_workstream` em `decide`/`approve`, formato da linha do hook, `store_messages` default `false`, texto só com `true` | ok | `skills/shared/delegate-assets/delegate_lib/ws_cli.py:59-74,287-326,309-311,344-346`; `ws_hooks.py:162-167` |
| 28 | L128: testes existentes usam fixture `workstream_created` com `store_messages: true`; `init` fixa `false`; inbox em `$ATOMIC_SKILLS_HOME/delegate/workstreams/...` | ok | `tests/delegate-runner-workstream-approve.test.js:203-220`; `tests/delegate-runner-workstream-next.test.js:687-702`; `skills/shared/delegate-assets/delegate_lib/ws_cli.py:110-111`; `config.py:6`; `ws_store.py:30-35,62-64` |
| 29 | L141: `validate-skills` cruza `iron_law` do catálogo com a linha sob `## Iron Law` do corpo | ok | `scripts/lib/validate-skills-core.js:453-468` |
| 30 | L143: `bind` exige sessão e workstream aberto; `--workstream` não depende de binding | ok | `skills/shared/delegate-assets/delegate_lib/ws_hooks.py:297-309`; `ws_cli.py:59-74` |
| 31 | L144: `status`/`next` expõem `state_file`, `can_close`, `reasons`, `spent`/budget da leva | ok | `skills/shared/delegate-assets/delegate_lib/ws_batch.py:200-215,225-238`; `ws_cli.py:483-485,502-504` |
| 32 | L153: schema do catálogo aceita os campos listados; `one_liner`/`emoji`/`version_added` obrigatórios v0.2, formato X.Y.Z, IDEs/related conhecidos; `package.json` 2.8.2; `status`/`next` leem `gh`; teste de render cobre as quatro IDEs | ok | `scripts/lib/validate-skills-core.js:39,92-108,197-227`; `meta/catalog.yaml:56-71`; `package.json:3`; `skills/shared/delegate-assets/delegate_lib/ws_cli.py:453-510`; `tests/render.test.js:109-127` |
| 33 | L154: `src/global-instructions/en.md:6` e `pt.md:6` já citam `workstream approve` e a recusa do runner | ok | `src/global-instructions/en.md:6`; `src/global-instructions/pt.md:6` |
| 34 | L155: `npm run generate-docs`/`check-docs` existem; `install-uninstall-roundtrip` e `skill-byte-budget` existem; BUDGETS tem lista explícita (47-60) | ok | `package.json:33-34`; `scripts/generate-skill-docs.js:1-9`; `tests/skill-byte-budget.test.js:47-60`; `tests/install-uninstall-roundtrip.test.js:161-184` |
| 35 | L166: eventos/commits só na pasta do workstream | ok | `skills/shared/delegate-assets/delegate_lib/ws_store.py:140-149,187-225` |
| 36 | L168: `CHANGELOG.md` tem `## [Unreleased]` na L8 e existe `.ai/memory/` | ok | `CHANGELOG.md:8`; `ls .ai/memory/` |
| 37 | L232: gates listados em `package.json:22-36` e `scripts/qa.sh:1-80` | ok | `package.json:22-36`; `scripts/qa.sh:1-80` |
| 38 | L203/L208: `batch`/`close` decidem sob lock e o append da inbox usa `flock` | ok | `skills/shared/delegate-assets/delegate_lib/ws_batch_cli.py:107,161`; `ws_hooks.py:141-147`; `ws_store.py:152-185`; `ws_cli.py:382-408` |

### B — Code present, plan silent (impact candidates)

| # | Finding | Location | Impact | Disposition |
|---|---------|----------|--------|-------------|
| 1 | `ws_limits.py` importa `read_binding` de `ws_hooks` de forma lazy dentro de `session_workstream`, chamado por `refuse_outside_workstream` (`pipeline`/`run` explícitos); mover os helpers de binding quebra esse import se ele não for atualizado ou reexportado | `skills/shared/delegate-assets/delegate_lib/ws_limits.py:132-143` (`local_run.py:43,386`; `ws_pipeline.py:19,208`) | direct | task — dobrado em F1/T-001 |
| 2 | `untriaged_line`/`prompt_output` formatam a linha de captura e `ws_hooks.py` importa `ws_cli` no topo; `say` precisa da mesma linha sem ciclo de import | `skills/shared/delegate-assets/delegate_lib/ws_hooks.py:31,151-167` | direct | task — dobrado em F2/T-001 |
| 3 | Teto Python de `qa/ceilings.tsv` sobre `skills/shared` (`file-lines` 800 com `ws_cli.py` já em 691 linhas, `complexity` 15, `function-lines` 80, `params` 5, `duplication` 0, `uncovered-pct` 20); adicionar três subcomandos em `ws_cli.py` pode estourar o teto, e `qa.sh fast` roda em "Gates de verificação" e na Leva 2, não nos Exit gates de F1/F2 | `qa/ceilings.tsv:3-10`; `qa/stacks.tsv:3`; `skills/shared/delegate-assets/delegate_lib/ws_cli.py` (691 linhas); `scripts/qa.sh:326-333,573-578` | direct | gate — `scripts/qa.sh fast` em L229/L239 e F4 |
| 4 | Guarda de Python 3.9 varre todos os `.py` de `skills/shared/delegate-assets` e recusa anotação `X \| Y` em tempo de execução; módulos novos e edições precisam passar | `tests/delegate-runner-python39.test.js:9-66`; `package.json:24` | indirect | gate — `npm run test:delegate` nos Exit gates F1/F2 |
| 5 | Lints varrem todos os `skills/**/*.md`: nomes literais de ferramenta (`Bash`, `Read tool`, ...), `node scripts/`/`npm run validate-skills` sem prefixo e referências `{{ASSETS_PATH}}` não resolvidas por IDE/escopo | `tests/compatibility.test.js:12-100`; `tests/skill-script-resolution.test.js:30-37,84-98`; `tests/runtime-closure.test.js:270-290` | indirect | gate — P7 e `npm test`/Exit gate F3 |
| 6 | O instalador enumera skills pelo catálogo e copia `skills/shared` recursivamente; `workstream.md` e módulo novo em `delegate_lib` entram sem editar lista do instalador, cobertos por closure/roundtrip | `src/providers/skills-file-set.js:78-98,100-125`; `tests/runtime-closure.test.js:270-290`; `tests/install-uninstall-roundtrip.test.js:161-184` | indirect | accepted — nenhuma mudança de instalador; `npm test` cobre |
| 7 | O design basis é mais antigo que o código e cita `item_changed`, `--allow-public` e tipo `check`, ausentes no código atual; F0/T-002 edita esse doc | `docs/design/delegate-workstream.md:46-48,68,147`; `skills/shared/delegate-assets/delegate_lib/ws_items.py:15-51`; `ws_cli.py:106-112` | indirect | alignment note — dobrado em F0/T-002 |
| 8 | Testes/fixtures de hook fixam a linha `captured as`/ids e o caminho de binding em `delegate/workstreams/sessions`; `ws_batch_hook.py` hardcoda o mesmo diretório para `notices.json`; `source: "hook"` é aditivo e fixtures sem `source` seguem válidas | `tests/delegate-runner-workstream-hooks.test.js:118-120,135-142`; `skills/shared/delegate-assets/delegate_lib/ws_batch_hook.py:32-34`; `tests/delegate-runner-workstream-approve.test.js:211-213`; `tests/delegate-runner-workstream-next.test.js:694-696` | indirect | gate — suítes hook/approve/next no Exit gate F2 |
| 9 | `untriaged_messages`/`triaged_ids` e o estado `_inbox_state` são consumidos por `status`, `close`, `Stop` hook e `batch close`; `inbox --all` precisa ler sem alterar essa semântica | `skills/shared/delegate-assets/delegate_lib/ws_state.py:290-291,394-417`; `ws_cli.py:397,441,480`; `ws_hooks.py:165,216`; `ws_batch_cli.py:148-149` | indirect | gate — testes de leitura pura em F1/T-003 e `npm test` |

**Counts:** premises=38 (missing=0, false=2); impacts=9 (direct=3, indirect=6)

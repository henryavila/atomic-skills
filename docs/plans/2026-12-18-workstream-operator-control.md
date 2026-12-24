# Plan: Workstream operator control via AI agent

**Status:** revised — aguardando re-aprovação explícita do operador; Leva 1 bloqueada até lá
**Created:** 2026-12-18
**Revised:** 2026-12-24 (revisão adversarial C01–C21 resolvida; ver § Correções aplicadas)
**Design basis:** `docs/design/delegate-workstream.md` (`verified_by: docs/design/delegate-workstream.md:1-209`)
**Code base:** `skills/shared/delegate-assets/delegate_lib/ws_*.py`, `skills/core/batch.md`, `skills/core/delegate.md` (`verified_by: ls skills/shared/delegate-assets/delegate_lib/ws_*.py skills/core/batch.md skills/core/delegate.md`)
**Implementação:** por cartões de `atomic-skills:delegate` (uma leva por bloco de fases), com gate no host e revisão cross-family. Este documento é só o plano.

> Convenção de evidência: afirmações sobre código existente levam `verified_by: <arquivo:linha|comando>`; afirmações ainda não verificáveis levam `unverified: <motivo>`. Requisitos e decisões de produto não são afirmações sobre código existente. Caminhos de `ws_*.py` abaixo são relativos a `skills/shared/delegate-assets/delegate_lib/`.

## Problema

O workstream já tem um backend de controle completo e auditável (event store, estados derivados, `next`, aprovação ligada à mensagem, hooks e leva; `verified_by: ws_store.py:1-7,187-225`; `ws_next.py:339-357`; `ws_approval.py:41-61`), mas hoje o único cliente desse backend é o **agente orquestrador**. As skills `delegate` e `batch` dão ao operador apenas o ritual da leva (tabela + sim) e a linha fixa de fechamento (`verified_by: skills/core/batch.md:1-9`; `skills/core/delegate.md:303-357`). O operador não tem uma superfície para ver a fila que o `next` já classifica como do operador (entradas `operator`: `decision`, `operator_task` sem `actor`; `action` pode ter `actor: "operator"`, como `approve_route`; `parallel` só tem ações de agente; `inbox` sem triagem; `verified_by: ws_next.py:192-194,205-250,307-330,339-357`; `ws_cli.py:475-482`) nem para responder, triar, adicionar/remover demanda ou fechar o workstream sem digitar flags de CLI.

O objetivo é expor esse controle ao operador por um **agente operador** (skill `atomic-skills:workstream`), separado do orquestrador, sendo o CLI `delegate.py workstream` o único escritor e o runner a autoridade das regras. `skills/core/workstream.md` (`/atomic-skills:workstream`) é o **ponto central de interação do operador**: recebe ações explícitas do operador, nunca roda em background nem inicia leva sozinho, e faz handoff explícito para `/atomic-skills:batch` quando o operador pede para iniciar/continuar a próxima leva. `/batch` continua dono do ritual da leva (tabela + sim), de `workstream batch open/usage/close` e do registro de `workstream approve --message <id>` com a mensagem do sim do operador (hook ou `workstream say`).

## Estado atual verificado

| Peça | Onde | Hoje | Evidência |
|---|---|---|---|
| CLI `workstream` | `ws_cli.py` (init, add, card, triage, decide, approve, done, drop, status, next, advance, wait-ci, bind, hook, close, batch) | Completo para o orquestrador; sem `list`, `inbox`, `say` nem `add --next`; resolve por `--workstream`/`ATOMIC_SKILLS_WORKSTREAM`, senão um único aberto; não guarda branch | `verified_by: ws_cli.py:59-74,131-161,540-691` |
| Registro de workstream | `ws_store.py` | `home.json` guarda `home` e `created`, sem branch; vários workstreams podem compartilhar `home`/branch | `verified_by: ws_store.py:30-59` |
| Store de eventos | `ws_store.py`, `ws_state.py`, `ws_items.py` | Um arquivo de evento por mudança; commit só da pasta do workstream; lock por workstream; estados calculados de eventos + git + runs + `gh` | `verified_by: ws_store.py:30-59,106-125,140-149,152-185,187-225`; `ws_state.py:238-263,340-370`; `ws_pr.py:94-107` |
| `next` | `ws_next.py` | Ordem fixa; entradas `operator` têm `item/kind/title/options/recommendation` sem `actor`; `action` pode ter `actor: "operator"` (`approve_route`); `parallel` só tem ações `actor: "agent"`; `outside` pode listar informações de operador com `actor: "operator"` via `_operator_info`; `--json` existe | `verified_by: ws_next.py:192-194,205-250,291-330,339-357`; `ws_cli.py:496-510` |
| Aprovação e consentimento | `ws_approval.py`, `cmd_decide`, `cmd_approve` | Rota/review route presas a `--message <id>` da inbox, com sha256; `covers()` recusa cartão fora da rota; `decide`/`approve` só checam se o id existe na inbox e gravam evento `triaged` para ele; não recusam id já usado/triado; `decide` grava `message` + `message_sha256`; `approve` grava `message: {id, sha256}`; `store_messages` default `false` | `verified_by: ws_approval.py:41-61`; `ws_cli.py:287-351`; `ws_state.py:38-46` |
| Proposta de pipeline | `ws_pipeline.py` | `pipeline --workstream WS --item ID` preenche tudo e recusa estado errado, colisão, vaga e rota não aprovada | `verified_by: ws_pipeline.py:51-87,181-183` |
| Hooks e captura | `ws_hooks.py`, `ws_batch_hook.py` | `SessionStart`/`UserPromptSubmit`/`Stop`, opt-in e só Claude Code; capturam prompt em `inbox.jsonl` local sob `flock` sem campo `source`; helpers de binding de sessão em `ws_hooks.py`; falam com o modelo, não com o operador | `verified_by: ws_hooks.py:39-41,55-81,130-167,228-248`; `ws_batch_hook.py:32-34`; `skills/core/delegate.md:343` |
| Leva | `ws_batch.py`, `ws_batch_cli.py`, `skills/core/batch.md` | `batch open/usage/close` + ritual do orquestrador; checa veredito, processos, PR do pacote, eventos ilegíveis e budget; `batch.md:37` manda o orquestrador rodar `workstream approve` com o sim; `CLOSE_MESSAGE` só é impressa por `batch close` e pelo hook `Stop` | `verified_by: ws_batch.py:68-75,139-174,274-289`; `ws_batch_cli.py:154-172`; `ws_batch_hook.py:84-95`; `skills/core/batch.md:1-9,37` |
| Skills | `skills/core/delegate.md`, `skills/core/batch.md` | Do orquestrador; não existe skill voltada ao operador | `verified_by: ls skills/core/` (delegate.md, batch.md; sem workstream.md); `skills/core/delegate.md:303-357` |
| Versão do pacote | `package.json` | `2.9.0` (release `95e716ef`), próxima minor `2.10.0` | `verified_by: package.json:3`; `CHANGELOG.md:10`; `git show --stat 95e716ef` |

Lacunas que bloqueiam o controle pelo usuário:

1. **Sem skill/agente de operador nem ponto central de start.** O operador só vê a tabela da leva, mensagens de hook e `STATUS.md` (`verified_by: ls skills/core/`; `skills/core/delegate.md:303-357`); não há fluxo para “iniciar próxima leva” com handoff explícito para `/batch`.
2. **`decide`/`approve` dependem de hook e reutilizam mensagens.** Exigem `--message <id>` capturado por `UserPromptSubmit`; com hooks desligados ou em Codex/OpenCode/Cursor/Antigravity não há caminho íntegro para registrar a fala do operador (`verified_by: ws_cli.py:658-674`; `ws_hooks.py:241-245`; `skills/core/delegate.md:343`); não há `say` nem recusa de id já consumido/triado (`verified_by: ws_cli.py:287-351`).
3. **Sem `workstream list` nem vínculo fixo.** Vários abertos só devolvem erro pedindo `--workstream`; fechados só por id explícito; não há como listar sem resolver um workstream (`verified_by: ws_cli.py:59-74,582-691`). O registro não guarda branch e o vínculo por sessão/env é mutável (`verified_by: ws_store.py:54-59`; `ws_hooks.py:55-81`).
4. **Texto de mensagem da inbox fica local; texto de item `inbox` é commitado.** O texto de uma **mensagem** fica em `inbox.jsonl` local: `status --json` expõe só ids sem triagem e o output texto de `status`/`next` não mostra o texto da mensagem (`verified_by: ws_cli.py:475-482`; `ws_state.py:394-398`; `ws_store.py:86-87`). Já o texto de um **item** `inbox` é commitado: `add inbox --text` o grava em `item_created` e `status --json` devolve o item inteiro com `text`, mas o output texto de `status`/`next` não imprime o `text` do item (`verified_by: ws_items.py:46-50,221-236`; `ws_cli.py:153-156,464-478`; `ws_render.py:70-83,101-133`).
5. **`policy` só no `init`; sem edição de item.** `max_parallel`, `push`, `agent_does` e `store_messages` (fixo em `false`) não mudam depois; não há evento `item_changed` (`verified_by: ws_cli.py:110-111,542-553`; `grep -n 'item_changed' ws_*.py` → 0).
6. **`init` exige worktree casa já existente e não grava branch nem recusa colisão.** Criar workstream continua artesanal (`verified_by: ws_cli.py:77-93`; `if not home.is_dir(): usage_error` em 89-90; `write_registry` grava só `home`/`created` em `ws_store.py:54-59`).

## Princípios

- **P1 — O CLI é o único escritor; a skill é adaptador fino.** O agente operador lê `--json` e chama comandos; nunca edita eventos, `STATUS.md` ou cartões à mão, nunca recalcula estado.
- **P2 — Consentimento ligado à fala do operador, com limite explícito.** `decide` e `approve` exigem `--message <id>` de uma mensagem capturada (hook com `source: "hook"` ou `say` com `source: "cli"`), com o texto literal do operador; o id é **single-use** (id já consumido/triado é recusado com exit 2). O agente nunca fabrica, parafraseia, inventa ou reutiliza a fala e nunca responde pelo operador. No caminho sem hook, a única passagem do agente é colocar o texto literal da mensagem atual do operador em `workstream say --text`; `decide` recebe só o id capturado. `decide` fica na skill operadora; `approve` é executado pelo `/batch` (contexto do orquestrador) com o id da mensagem do sim explícito do operador. **Limite honesto:** o CLI não prova criptograficamente que um humano digitou o texto passado a `say --text`; a garantia é procedural (HARD-GATE + id single-use + `source`/sessão/timestamp gravados), nunca “unforgeable”.
- **P3 — Separação de papéis.** O agente operador não roda `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, `wait-ci`, merge, `workstream batch open/usage/close` nem `workstream approve`, e não usa `workstream bind` para selecionar/trocar workstream. O orquestrador nunca escolhe uma rota nem dá o sim pelo operador; ele só registra, via `/batch`, a rota que o operador aprovou explicitamente, usando o id da mensagem capturada desse sim. Os dois conversam só pelo store de eventos, inbox e lock existentes.
- **P4 — Funciona sem hooks.** Hooks são otimização do Claude Code; o fluxo do operador precisa funcionar em qualquer IDE com `workstream say` + `--message`.
- **P5 — A leva continua sendo do `/batch`.** A skill do operador só mostra prontidão (`can_close`, motivos, `state_file`, `spent`/budget) e cita a linha fixa somente quando o runner a imprime. `/batch` (no contexto do orquestrador) é dono da tabela + sim, de `batch open/usage/close` e do registro de `approve --message <id>`. O start/continuação da próxima leva só acontece por pedido explícito do operador no ponto central, com handoff para `/batch` na mesma conversa ou em sessão orquestradora separada; nunca automático ou em background.
- **P6 — Recusas do runner são a verdade.** A skill mostra o motivo e nunca contorna; `--force` só a pedido explícito do dono, `close` de workstream só a pedido explícito.
- **P7 — Skill body EN-only, sem nomes literais de ferramenta.** Segue a memória do repo (`decisao-skills-en-only`) e `CLAUDE.md` (`{{BASH_TOOL}}`, `{{ARG_VAR}}`); `{{ASSETS_PATH}}` vem do renderer (`src/render.js`).
- **P8 — Vínculo fixo e muitos workstreams por repositório.** Cada workstream é vinculado uma vez ao seu `home` worktree e ao branch checado nele no `init`; o vínculo é imutável. Vários workstreams abertos no mesmo repositório são normais e permitidos. A resolução do workstream é somente leitura e nunca cria/reescreve vínculo; para outro workstream, use o worktree/branch/sessão dele ou `--workstream <id>` explícito naquele comando.

Base verificada dos princípios: P1 (`verified_by: ws_store.py:1-7`); P2 (`verified_by: ws_cli.py:287-351`; `ws_state.py:38-46`); P4 (`verified_by: ws_hooks.py:228-248`; `skills/core/delegate.md:343`); P5 (`verified_by: skills/core/batch.md:1-9`; `ws_batch_cli.py:154-172`); P6 (`verified_by: ws_cli.py:59-74,382-408`); P7 (`verified_by: .ai/memory/decisao-skills-en-only.md:1-12`; `AGENTS.md:11-20`; `CLAUDE.md:15-17`; `src/render.js:30-52`); P8 (`verified_by: ws_store.py:54-59` hoje guarda só `home`/`created`; `ws_cli.py:59-74` resolve por env/único aberto).

## Escopo

**Dentro (MVP):** `workstream list`, `workstream inbox`, `workstream say`, `workstream add --next`; vínculo fixo no `init`/resolução somente leitura; `decide`/`approve` single-use; `source` nas mensagens; helpers de captura em `ws_inbox.py` e de sessão em `ws_session.py`; handlers novos de `list`/`inbox`/`say` em `ws_cli_read.py`; skill `skills/core/workstream.md` + entrada no catálogo + docs gerados; atualização da tabela de comandos em `delegate.md` e da linha de fronteira em `batch.md`; testes CLI/estado/skill e prova end-to-end sem hook; changelog. A captura interna dos hooks pode mudar (`source: "hook"` e helper compartilhado em `ws_inbox.py`); a instalação/registro dos hooks permanece como está.

**Fora do MVP (F5):** dashboard HTML/painel; edição de `policy` e de itens; `wait-ci` como fluxo da skill; sync GitHub; mudança na instalação/registro dos hooks (`src/runtime-layers/workstream-hooks.js` e instalador; `verified_by: src/runtime-layers/workstream-hooks.js:1-16`); helper de criação de worktree casa.

## Arquitetura alvo

```
operador (humano)
   │ conversa + ação explícita ("iniciar próxima leva", decidir, triar, adicionar, fechar)
   ▼
skills/core/workstream.md  (/atomic-skills:workstream) — ponto central de interação
   │ lê: workstream list --json / status --json / next --json / inbox --json
   │ grava: say / decide / triage / add [--next] / done / drop / close
   │ handoff explícito de start ──►  /atomic-skills:batch (mesma conversa ou sessão orquestradora própria)
   │                                  │ tabela + sim explícito; batch open/usage/close;
   │                                  │ workstream approve --message <id> (sim capturado)
   ▼                                  ▼
delegate.py workstream  ──►  event store no worktree casa + inbox/runs locais + lock
   ▲
   │ lê next/status e grava eventos de execução / aprova a rota do sim capturado
agente orquestrador  (/atomic-skills:batch + /atomic-skills:delegate)
```

Os dois agentes podem estar ligados ao mesmo workstream, na mesma conversa ou em sessões separadas; o store com lock já é o protocolo entre eles (`verified_by: ws_store.py:152-185`). A skill operadora nunca seleciona workstream por binding de sessão mutável nem por `workstream bind`: o vínculo fixo (`home` + `branch`) gravado no `init` e a resolução somente leitura decidem o workstream; para outro workstream, use o worktree/branch/sessão dele ou `--workstream <id>` explícito naquele comando. Itens `inbox` adicionados pelo operador entram na fila de triagem do orquestrador (`verified_by: ws_cli.py:140-160`; `ws_next.py:42-60`).

## Regras centrais do desenho revisado

### Ponto central, start e fronteira com `/batch`

- `skills/core/workstream.md` é o único ponto de interação do operador. Ele só age por ação explícita do operador; nada roda em background, acorda sessão ou abre leva sozinho.
- A skill operadora nunca roda `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, `wait-ci`, merge, `workstream batch open/usage/close` nem `workstream approve`; também não usa `workstream bind` para selecionar/trocar workstream.
- Quando o operador pede explicitamente para iniciar/continuar a próxima leva (“iniciar próxima leva”), a skill mostra a prontidão e faz handoff para `/atomic-skills:batch` **na mesma conversa**, ou o operador roda `/atomic-skills:batch` numa sessão orquestradora separada. `/batch` roda no contexto do orquestrador.
- `/batch` é dono da tabela + sim explícito, de `workstream batch open/usage/close` e do registro da rota com `workstream approve --message <id>`, usando a mensagem do sim do operador capturada pelo hook ou por `workstream say --text` (texto literal do sim). A skill operadora nunca executa `approve`.
- A skill operadora só exibe prontidão (`can_close`, motivos, `state_file`, `spent`/budget; `verified_by: ws_batch.py:200-215,225-238`; `ws_cli.py:483-485,502-504`) e cita a linha fixa somente quando o runner a imprime (`batch close` ou hook `Stop`; `status`/`next` não expõem a linha fixa; `verified_by: ws_batch_cli.py:154-172`; `ws_batch_hook.py:84-95`).

### Vínculo fixo workstream ↔ worktree/branch

- `workstream init` lê o branch checado no worktree `home` no momento do `init` e grava `home` + `branch` no registro. Recusa exit 2 quando o worktree está em HEAD destacado (detached HEAD) ou o branch não pode ser lido.
- O vínculo é imutável: `init` recusa exit 2 quando outro workstream registrado já tem o mesmo `home` resolvido ou o mesmo `branch`. Vários workstreams abertos no mesmo repositório são permitidos, desde que cada um tenha `home`/branch próprios.
- A resolução do workstream é somente leitura, nunca grava binding nem registro, e segue esta ordem: (1) `--workstream <id>` explícito; (2) `ATOMIC_SKILLS_WORKSTREAM`; (3) worktree git atual igual a um `home` registrado; (4) branch atual igual a um `branch` registrado; (5) só se nada acima casar e existir exatamente um workstream aberto, esse único; caso contrário, exit 2 listando os workstreams abertos.
- Não há ponteiro mutável de “workstream ativo”, nem seleção/troca por binding de sessão ou `workstream bind`. Para outro workstream, use o worktree/branch/sessão dele ou `--workstream <id>` explícito naquele comando.
- `workstream list` inclui `branch`; `bound` é `true` quando o worktree atual ou o branch atual casa o vínculo fixo daquele workstream, não por sessão/env.

### Novos pedidos com leva aberta

- `workstream add --next` cria um item de backlog/próxima leva: quando existe leva aberta e `--next` é passado, o item nasce **sem** o id da leva aberta, fica fora da leva atual (`next --json` lista o item em `outside`), não bloqueia o `batch close` atual, e a próxima leva o adota via `--item`/estado vivo. Sem leva aberta, `--next` não muda o resultado (item nasce sem batch, como hoje; escolha conservadora deste plano).
- Sem `--next`, o comportamento existente permanece: item adicionado com leva aberta recebe o id da leva aberta.
- Na skill operadora, enquanto uma leva está aberta, adicionar nova demanda usa `--next` por padrão e diz isso ao operador (vai para próxima leva/backlog). O item só entra na leva atual quando o operador pede explicitamente pela leva atual, com aviso de que isso bloqueia `batch close` e exige triagem antes do fechamento.
- Mensagens `inbox` capturadas por hook durante a leva continuam na leva atual e precisam ser triadas antes do `batch close`.

### Consentimento, privacidade e contratos

- `decide` e `approve` são single-use: além de recusar id desconhecido, recusam exit 2 um id de mensagem já consumido/triado por `decide`, `approve` ou `triage` anterior (presente em `triaged_ids(events)`; escolha conservadora deste plano incluir qualquer id já triado), sem escrever evento nem commit. O teste existente de “replace approval” passa a usar uma mensagem capturada nova para a segunda aprovação.
- `say` grava `source: "cli"`; o hook `UserPromptSubmit` grava `source: "hook"`; mensagens legadas sem `source` continuam válidas e não triadas. O CLI não prova criptograficamente que um humano digitou o texto passado a `say --text`; a garantia é o HARD-GATE procedural + single-use + `source`/sessão/timestamp gravados.
- Privacidade de **mensagens**: `inbox.jsonl` e o texto das mensagens são locais; com `store_messages: false` (default) o texto da mensagem não entra em eventos — o evento `decided` tem `message` (id) + `message_sha256` no topo, e o evento `approved` tem `message: {id, sha256}` aninhado; com `store_messages: true` o texto vai em `text` (comportamento atual preservado). `workstream inbox` mostra o texto da mensagem só em stdout local/`--json` (`verified_by: ws_cli.py:303-311,337-346`; `ws_store.py:86-87`).
- Privacidade de **itens**: `workstream add inbox --text` cria um **item** do workstream cujo `text` é commitado em `item_created` e devolvido por `status --json`; o output texto de `status`, o output texto de `next` e o contexto de hook não imprimem o `text` do item (`verified_by: ws_items.py:46-50,221-236`; `ws_cli.py:464-478`; `ws_render.py:70-83,101-133`).
- Contratos fixados: helpers de captura (`capture_message`, `untriaged_line` e o formatador compartilhado da linha `workstream <id>: captured as <m-id>; untriaged: <ids>`) ficam em `ws_inbox.py` e são usados por `prompt_output` (hook) e `say`; helpers de sessão (`sessions_dir`, `session_file`, `read_binding`, `write_binding`) vão para `ws_session.py`, com o import lazy de `ws_limits.py` atualizado (sem re-export necessário); `list.batch` é exatamente `{id, open, can_close}` construído de `batch_value(..., refresh=False)` (não o resumo completo); `inbox --json` omite a chave `source` quando ausente; output texto de uma linha escapa CR/LF como `\n` literal.

## Fases

> **Bloqueio:** o plano está `revised — aguardando re-aprovação explícita do operador`. Nenhuma fase, tarefa ou leva pode ser implementada antes da re-aprovação explícita do operador; a Leva 1 permanece bloqueada até lá.

### F0 — Contrato e decisões

**Goal:** fechar nomes, matriz de verbos, contrato de captura e escopo antes de código.

#### Tasks

- **T-001 — Consolidar D1–D7** (§ Decisões consolidadas). **Histórico:** o operador aprovou as recomendações iniciais em 2026-12-24; a revisão adversarial reabriu o desenho de interação e consolidou D2/D4/D7 neste plano revisado, que aguarda re-aprovação explícita do operador antes de qualquer código.
- **T-002 — Documentar o papel do agente operador** em `docs/design/delegate-workstream.md` (seção curta) ou em `docs/design/delegate-workstream-operator.md`: matriz de verbos, HARD-GATEs, contrato `--message` single-use, privacidade (mensagens × itens, `store_messages` default `false`), vínculo fixo, fronteira com `/batch` e handoff de start. Registrar também que o design doc é histórico onde diverge do código (`check`, `--allow-public`, `item_changed`; `verified_by: docs/design/delegate-workstream.md:46-48,68,147`; `ws_items.py:15-51`; `ws_cli.py:106-112`; `grep -n 'item_changed' ws_*.py` → 0).
- **T-003 — Quebrar em cartões de delegate** por bloco de fase (F1+F2; F3+F4) e confirmar rota/leva com o dono, conforme `AGENTS.md`, somente depois da re-aprovação explícita do plano.

**Exit gate:** D1–D7 consolidadas no plano; matriz e HARD-GATEs escritos; re-aprovação explícita do operador registrada (pendente); nenhum código de produto alterado.

### F1 — Vínculo fixo e superfície de leitura (`list` + `inbox`)

**Goal:** o agente operador resolve o workstream pelo vínculo fixo, descobre workstreams e mostra a fila capturada sem ler arquivos crus.

#### Tasks

- **T-001 — Vínculo fixo no registro e resolução somente leitura** em `ws_store.py`, `ws_cli.py`, novo `ws_session.py` e `ws_limits.py`:
  - `write_registry`/`read_registry` passam a guardar `home` e `branch` (além de `created`); `branch` é lido do worktree `home` no `init`; `init` recusa exit 2 HEAD destacado ou branch ilegível (`verified_by: ws_store.py:42-59`; `ws_cli.py:96-114` hoje grava só `home`/`created`);
  - `init` recusa exit 2 quando outro workstream registrado já tem o mesmo `home` resolvido ou o mesmo `branch`; permite vários workstreams abertos no repositório com `home`/branch distintos;
  - `resolve_workstream` somente leitura segue a ordem § Vínculo fixo (explícito → `ATOMIC_SKILLS_WORKSTREAM` → worktree atual = `home` registrado → branch atual = `branch` registrado → único aberto se nada casou → exit 2 listando os abertos); nunca grava `home.json` nem binding; não usa `read_binding`/sessão (`verified_by: ws_cli.py:44-74` hoje resolve por env/único aberto);
  - mover os helpers de binding de sessão (`sessions_dir`, `session_file`, `read_binding`, `write_binding`) de `ws_hooks.py` (`verified_by: ws_hooks.py:55-81`) para novo `ws_session.py`; `ws_hooks.py` importa de `ws_session.py`; atualizar o import lazy de `read_binding` em `ws_limits.py:132-143` para `from delegate_lib.ws_session import read_binding` (sem re-export necessário); esses helpers continuam só para o comportamento existente de hooks/pipeline, nunca para a resolução de workstream nem para `list.bound`;
  - o binding de sessão existente continua só para o comportamento legado de hooks/pipeline, nunca para a resolução de workstream nem para `list.bound`.
- **T-002 — `workstream list [--json]`** em `ws_cli_read.py` (registrado por `ws_cli.py`):
  - itera o registro do repo (`registry_root(slug)`, `verified_by: ws_store.py:30-59`), lê `home.json` e eventos localmente (sem `gh`; diretório de registro ausente → saída vazia, exit 0; entrada sem `home.json` legível é ignorada);
  - saída por workstream (abertos e fechados): `id`, `open` (ausência de `workstream_closed`, `verified_by: ws_cli.py:39-41`), `home`, `branch`, `goal`, `done_when`, `bound` (bool: worktree git atual igual ao `home` registrado ou branch atual igual ao `branch` registrado; nunca por sessão/env) e `batch` exatamente `{id, open, can_close}` do último batch com fatos locais/cache de PR via `batch_value(..., refresh=False)` (ou `null`, `verified_by: ws_batch.py:200-215,274-289`);
  - `--json`: objeto `{"workstreams": [...]}` em ordem alfabética de `id`, cada item com os campos acima; `batch` tem somente as três chaves `id`, `open`, `can_close`;
  - texto: uma linha por workstream (`<id> <open|closed> <bound|unbound> branch=<branch> <goal>`, com sufixo ` [batch <id> <open|closed> can_close=<true|false>]` quando houver leva); erro exit 2 fora de git.
- **T-003 — `workstream inbox [--json] [--all]`** em `ws_cli_read.py`:
  - resolve o workstream pelo resolvedor fixo (§ Vínculo fixo); lê `inbox.jsonl` local + eventos;
  - default: mensagens sem triagem (`untriaged_messages`) + itens tipo `inbox` ainda abertos (`_inbox_state == "untriaged"`); `--all` inclui os já triados/fechados (`verified_by: ws_state.py:290-291,394-398`);
  - `--json`: objeto `{"workstream": "<id>", "messages": [{id, at, session, source (omitido quando ausente), text, triaged}], "items": [{id, type: "inbox", title, text, state}]}`; mensagens em ordem de arquivo, itens em ordem de criação; o filtro default/`--all` se aplica às duas listas; a chave `source` é omitida (não `null`) quando a mensagem é legada sem `source`;
  - texto: uma linha por mensagem com `id`, hora, sessão e `text` completo; uma linha por item `inbox` com `id`, `state`, título e `text` completo; CR/LF no texto são escapados como `\n` literal para manter uma linha por registro; tudo em stdout local, nunca evento;
  - nunca escreve evento nem faz commit; `status`/`next` continuam sem texto de mensagem (só ids/contagens; `verified_by: ws_cli.py:475-482`). Item `inbox` tem `text` commitado em `item_created` e devolvido por `status --json`, mas o output texto de `status`/`next` não imprime o `text` do item (`verified_by: ws_items.py:46-50,221-236`; `ws_cli.py:464-478`; `ws_render.py:70-83,101-133`).
- **T-004 — Testes** em `tests/delegate-runner-workstream-operator.test.js`:
  - fora de git recusa; vários workstreams abertos e fechados; campos do `--json`, ordem alfabética e formato `{"workstreams": [...]}`; `branch` presente em `list`; `list.batch` tem exatamente `{id, open, can_close}`; `bound` marca true/false por worktree/branch atual e ignora binding de sessão/`ATOMIC_SKILLS_WORKSTREAM` para `bound`;
  - vínculo fixo: `init` recusa HEAD destacado, recusa `home` duplicado e branch duplicado; permite vários abertos distintos; resolução testa cada passo da ordem (explícito, env, worktree, branch, único aberto, exit 2 listando abertos quando vários e nada casou);
  - inbox default vs `--all`; `text` presente em mensagens e em itens `inbox`; `source` omitido em mensagem legada sem `source`; texto completo no output e CR/LF escapado como `\n`; workstream desconhecido exit 2;
  - `list`/`inbox` não criam arquivo de evento, não alteram working tree e não chamam `gh`: criar stub temporário gravável que registra invocações em log e sai non-zero, apontar `DELEGATE_GH` para ele, assertar log vazio e exit 0 (o teste com binário ausente seria vazio porque `_gh_list` engole `OSError`/exit não-zero e devolve `None`, `verified_by: ws_pr.py:72-92`).
- **T-005 — Handlers em `ws_cli_read.py`:** criar `ws_cli_read.py` com os handlers de `list`, `inbox` e `say` (`cmd_list`, `cmd_inbox`, `cmd_say`), registrados por `add_workstream_parser` via import lazy como em `ws_batch_cli` (`verified_by: ws_cli.py:640-645`); `ws_cli.py` tem 691 linhas hoje e teto de 800 linhas (`verified_by: qa/ceilings.tsv:5`; `skills/shared/delegate-assets/delegate_lib/ws_cli.py` 691 linhas) — o split evita o teto.

**Exit gate:** `npm run test:delegate`, `npm test` e `bash scripts/qa.sh fast` verdes; testes provam leitura pura (sem escrita, sem rede), vínculo fixo/resolução/recusas e `ws_cli.py` abaixo do teto.

### F2 — Captura da fala do operador sem hook (`say`), `add --next` e consentimento single-use

**Goal:** qualquer IDE registra a resposta literal do operador com o mesmo contrato de mensagem do `UserPromptSubmit`; novos pedidos podem ficar para a próxima leva; `decide`/`approve` recusam reuso.

#### Tasks

- **T-001 — Compartilhar captura em `ws_inbox.py`.** Criar `ws_inbox.py` com `capture_message(slug, ws_id, session, text, source)` (mesmo append sob `flock`, mensagem `{id, at, session, source, text}`), `untriaged_line(messages)` (só formata ids: os mais antigos, até dez, depois `+N`) e o formatador compartilhado da linha de captura `workstream <id>: captured as <m-id>; untriaged: <ids>`; mover de `ws_hooks.py` (`verified_by: ws_hooks.py:130-167`) e atualizar `prompt_output` para usar `capture_message(..., source="hook")` e o formatador compartilhado; `say` usa `capture_message(..., source="cli")` e o mesmo formatador, sem ciclo de import com `ws_cli.py` (`verified_by: ws_hooks.py:31,130-167`); mensagens legadas sem `source` continuam válidas/não triadas. A instalação/registro de hooks não muda (`src/runtime-layers/workstream-hooks.js` fora do MVP).
- **T-002 — `workstream say --text <text> [--session <id>] [--workstream <id>] [--json]`** em `ws_cli_read.py`:
  - resolve o workstream pelo resolvedor fixo; sessão = `--session` senão `ATOMIC_SKILLS_SESSION` senão nula; recusa texto vazio/só espaços (exit 2), workstream desconhecido ou vários abertos sem resolução (exit 2);
  - grava só em `inbox.jsonl` local com `source: "cli"` via `ws_inbox.capture_message`; texto: imprime a linha compartilhada `workstream <id>: captured as <m-id>; untriaged: <ids>`; `--json`: imprime o objeto da mensagem `{id, at, session, source, text}`;
  - nenhum evento, commit ou escrita no repo; working tree limpa; `inbox.jsonl` fica em `$ATOMIC_SKILLS_HOME/delegate/workstreams/...`, fora do repo (`verified_by: ws_store.py:30-35,62-64,86-87`; `ws_cli.py:110-111`);
  - o texto só entra em evento de `decide`/`approve` quando `policy.store_messages` for `true` (comportamento atual preservado; default `false`; `verified_by: ws_cli.py:309-311,344-346`).
- **T-003 — `workstream add --next`** em `ws_cli.py`:
  - adicionar `--next` ao parser de `add` (`verified_by: ws_cli.py:555-579`); em `_add_item`, quando existe leva aberta e `a.next` é verdadeiro, criar o item sem `item["batch"]`; sem `--next`, manter o carimbo do id da leva aberta (`verified_by: ws_cli.py:153-156`); sem leva aberta, `--next` é aceito sem efeito (item nasce sem batch, como hoje; escolha conservadora deste plano);
  - item `--next` fica fora de `members(batch, items)` (`verified_by: ws_batch.py:78-80`), aparece em `next --json` sob `outside` (`verified_by: ws_next.py:339-357`), não bloqueia `batch_check`/`batch close` da leva aberta (`verified_by: ws_batch.py:139-174`), e a próxima leva o adota via `--item` ou pelo estado vivo/carried (`verified_by: ws_batch.py:177-197`; `ws_batch_cli.py:67-77,102-114`).
- **T-004 — `decide`/`approve` single-use** em `ws_cli.py`:
  - em `cmd_decide` e `cmd_approve`, depois de achar a mensagem e antes de qualquer escrita, recusar exit 2 (`usage_error`) quando `a.message` está em `triaged_ids(events)` (id já consumido/triado por `decide`/`approve`/`triage` anterior; escolha conservadora deste plano), sem escrever evento/commit; continuar recusando id desconhecido (`verified_by: ws_cli.py:287-351`; `ws_state.py:38-46`);
  - manter os formatos reais dos eventos: `decided` tem `message` (id) no topo + `message_sha256` (+ `text` só com `store_messages: true`); `approved` tem `message: {id, sha256}` aninhado (+ `text` só com `store_messages: true`; sem `message_sha256` no topo) (`verified_by: ws_cli.py:303-311,337-346`; `tests/delegate-runner-workstream-approve.test.js:181-220`);
  - atualizar o teste existente de “replace approval” (`tests/delegate-runner-workstream-approve.test.js:221-239`) para capturar/usar uma mensagem nova na segunda aprovação; o primeiro id segue recusado para reuso.
- **T-005 — Testes de fluxo sem hook, captura, privacidade e single-use** em `tests/delegate-runner-workstream-operator.test.js` (mesmo arquivo do F1):
  - `say` → `decide D1 --answer "..." --message <id>` responde a decisão; `say` → `approve --message <id> --route ... --review-route ...` grava `approved` e cobre o cartão; `approve` é passo de fixture do orquestrador nos testes, não da skill operadora;
  - reuso recusado (exit 2, sem evento/commit novo) em `decide` e em `approve` quando o mesmo id é usado de novo, inclusive após `triage`; mensagem capturada nova funciona;
  - `say` não cria evento, não faz commit e não suja working tree; `say` grava `source: "cli"`, hook grava `source: "hook"`; mensagem legada sem `source` continua válida e não triada, e `inbox --json` omite `source` nesse caso; paridade de forma hook × sem hook (mesmos campos `id/at/session/source/text` e mesma linha de captura, mudando o valor de `source`);
  - `say` com texto vazio/só espaços recusa (exit 2); workstream desconhecido ou vários abertos sem resolução recusa (exit 2); id inexistente em `decide`/`approve` continua recusado;
  - eventos com `store_messages: false`: `decide` tem `message` + `message_sha256` sem `text`; `approve` tem `message: {id, sha256}` sem `text` nem `message_sha256` no topo; com `store_messages: true` o texto fica em `text` — os casos `true` usam fixture de evento `workstream_created` como os testes existentes (`verified_by: tests/delegate-runner-workstream-approve.test.js:203-220`; `tests/delegate-runner-workstream-next.test.js:686-702`) porque `init` fixa `store_messages: false` (`verified_by: ws_cli.py:110-111`) e `policy set` só existe na F5; `inbox.jsonl` fica em `$ATOMIC_SKILLS_HOME/delegate/workstreams/...`, fora do repo;
  - `add --next` com leva aberta: item sem batch id, listado em `outside`, não bloqueia `batch close`; sem `--next` recebe batch id e participa da leva; próxima leva adota `--next` via `--item`/carried (prova completa também em F4/T-001);
  - `say --json` devolve o objeto da mensagem; duas capturas seguidas/paralelas deixam o JSONL íntegro; duas capturas via hook + say mantêm forma de mensagem.
- **T-006 — Atualizar `skills/core/delegate.md`** (seção Workstreams / tabela de comandos, `verified_by: skills/core/delegate.md:303-357`) com `list`, `inbox`, `say`, `add --next`, vínculo fixo e resolução; regenerar docs na F3.

**Exit gate:** `npm run test:delegate`, `npm test` e `bash scripts/qa.sh fast` verdes; teste end-to-end decide + approve sem nenhum hook com id single-use; testes de hooks, approve e batch existentes verdes; `ws_cli.py` continua abaixo do teto com `ws_cli_read.py` (F1/T-005).

### F3 — Skill do operador `/atomic-skills:workstream`

**Goal:** superfície conversacional do operador, fina sobre o CLI, com HARD-GATEs claros; ponto central de interação e handoff explícito para `/batch`.

#### Tasks

- **T-001 — Criar `skills/core/workstream.md`** (corpo EN-only, sem nomes literais de ferramenta, `{{ASSETS_PATH}}/delegate.py`, `{{ASSETS_PATH}}` do renderer, `{{ARG_VAR}}`):
  - **Iron Law (heading `## Iron Law`; linha exata e idêntica ao `iron_law` do catálogo — `validate-skills` cruza catálogo e corpo, `verified_by: scripts/lib/validate-skills-core.js:453-468`):** `THE OPERATOR SPEAKS; THE AGENT RECORDS; THE RUNNER DECIDES.`
  - **HARD-GATE:** sem `decide` sem mensagem explícita do operador desta conversa; sempre usar o id capturado pelo hook ou por `say` nesta conversa, uma única vez (nunca id antigo, já consumido/triado, nunca fabricar); no caminho sem hook, `say --text` recebe só o texto literal da mensagem atual do operador; nunca responder decisão pelo operador; nunca editar eventos/`STATUS.md`/cartões; a frase de verbos proibidos deve listar literalmente `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, `wait-ci`, `merge`, `workstream batch open/usage/close` e `workstream approve` (e nunca selecionar/trocar workstream por binding de sessão mutável); nunca iniciar/continuar leva automaticamente ou em background — só fazer handoff para `/batch` após pedido explícito do operador; nunca `--force`/`close` sem pedido explícito do dono; mostrar pergunta/opções/recomendação antes de decidir; mostrar a rota (executor, review route, cheap reviewer, aviso de Muse/risco) no painel, sem aprovar; recusa do runner é a resposta.
  - **Contrato de `{{ARG_VAR}}`:** primeiro token opcional seleciona o fluxo: `status`, `decide`, `triage`, `add`, `start`, `close`. Ausente mostra o painel + fila do operador. `start` faz handoff para `/atomic-skills:batch`. `approve` não é aceito. Token desconhecido (inclusive `approve`) mostra a ajuda e pergunta, nunca adivinha.
  - **Sessão/workstream:** resolver pelo vínculo fixo — `--workstream <id>` explícito quando preciso, `ATOMIC_SKILLS_WORKSTREAM`, worktree atual = `home` registrado, branch atual = `branch` registrado, ou único workstream aberto se nada casou; se nada casar e houver vários abertos, a resolução sai exit 2 listando os abertos, a skill mostra essa recusa sem adivinhar, e o operador usa o worktree/branch/sessão do workstream desejado ou `--workstream <id>` explícito naquele comando. Não há seleção/troca de workstream por binding de sessão mutável.
  - **Painel:** goal/done-when e rota aprovada de `status --json`; fila do operador de `next --json`: entradas em `operator` (decisões com título/opções/recomendação e `operator_task`, sem campo `actor`, `verified_by: ws_next.py:237-250`) mais `action` com `actor: "operator"` quando houver (ex.: `approve_route`, `verified_by: ws_next.py:192-194`); `parallel` só tem ações de agente (`actor: "agent"`, `verified_by: ws_next.py:205-234`); `outside` é informação (e pode conter informação de operador com `actor: "operator"`, `verified_by: ws_next.py:307-330`); `workstream inbox --json` para texto das mensagens sem triagem; leva aberta/última de `status`/`next` (vereditos, `spent`/budget, `can_close` + motivos, `state_file`), sem linha fixa — a linha fixa só é citada quando o runner a imprime (`batch close` ou hook `Stop`; `verified_by: ws_batch_cli.py:154-172`; `ws_batch_hook.py:84-95`); itens e `outside` como informação.
  - **Fluxos (mapeados ao `{{ARG_VAR}}`):**
    1. `status` ou ausente — mostrar painel + fila do operador; não inicia nada.
    2. `decide` — mostrar pergunta/opções/recomendação → esperar resposta explícita → capturar via id do hook ou `workstream say --text "<literal>"` (texto literal da mensagem atual do operador) → `workstream decide <item> --answer "<resposta>" --message <id>` → reler e mostrar (`decided` + `triaged`); nunca reutilizar id.
    3. `triage` — mostrar mensagens/texto (e itens `inbox`) → propor destino por id (`--no-demand`, `--covered-by`, `--other-workstream`, ou virar item) → confirmar → `workstream triage` em lote e `workstream add` quando for item.
    4. `add` — adicionar demanda (`inbox`, `decision`, `operator_task`, `wait`). Com leva aberta, o default é `--next` (vai para a próxima leva/backlog; dizer isso ao operador); o item só entra na leva atual quando o operador pedir explicitamente pela leva atual, com aviso de que bloqueia `batch close`. Mensagens `inbox` capturadas por hook durante a leva continuam na leva atual e precisam ser triadas antes do fechamento. Escrita de cartão de execução e `card` continuam com o orquestrador.
    5. `start` — só em pedido explícito do operador (“iniciar próxima leva”): mostrar prontidão (`can_close`, motivos, `state_file`, `spent`/budget) → fazer handoff para `/atomic-skills:batch` na mesma conversa (ou o operador roda `/batch` numa sessão orquestradora separada); `/batch` mostra a tabela, espera o sim explícito, roda `batch open/usage/close` e registra `workstream approve --message <id>` com a mensagem do sim capturada (hook ou `say`). A skill operadora não roda `approve` nem comandos `batch`, e nunca inicia leva em background/automático.
    6. `close` — marcar `done`/`drop` com nota/razão; fechar workstream com pré-checagem (`status --json`, motivos de recusa) só a pedido explícito; mostrar recusa do runner; `--force`/`close` só com pedido explícito do dono.
- **T-002 — Entrada no `meta/catalog.yaml`** (`workstream`): name/title/description/purpose/when_to_use/when_not_to_use/examples/related (`delegate`, `batch`, `progress`)/tags/ide_compatibility (`claude-code`, `antigravity`, `cursor`, `codex` — as quatro IDEs cobertas pelo teste de render)/requires_args false/mutates_repo true/network_required true (`status`/`next` leem `gh`, `verified_by: ws_cli.py:453-510`)/one_liner 10–80 chars/emoji (obrigatório no schema v0.2, `verified_by: scripts/lib/validate-skills-core.js:39,198-219`)/dependencies (`git`, `python3`)/schema_version `0.2`/iron_law igual ao corpo/argument_hint `[status|decide|triage|add|start|close]`/args opcional/version_added `2.10.0` (próxima minor após `package.json:3` `2.9.0`; formato X.Y.Z em `scripts/lib/validate-skills-core.js:221-227`).
- **T-003 — Ponteiros nas skills existentes:** atualizar `skills/core/delegate.md` (Workstreams) e a linha de fronteira em `skills/core/batch.md` (substituir a instrução de `batch.md:37` por: `/atomic-skills:workstream` é o ponto central do operador e faz handoff explícito para `/batch`; `/batch`, no contexto do orquestrador, é dono da tabela + sim, de `workstream batch open/usage/close` e registra a rota com `workstream approve --message <id>` usando a mensagem do sim do operador capturada por hook ou `workstream say`; a skill operadora nunca roda `approve` nem `batch`). `src/global-instructions/en.md:6` e `pt.md:6` já dizem que a rota do workstream é aprovada com `workstream approve` e que o runner recusa o que ela não cobre; nenhuma mudança nesses arquivos (`verified_by: skills/core/batch.md:37`; `src/global-instructions/en.md:6`; `src/global-instructions/pt.md:6`).
- **T-004 — Docs e catálogo:** `npm run generate-docs` (README, `docs/skills/workstream.md`, `meta/catalog.json`, site, `verified_by: package.json:33-34`); conferir `npm run validate-skills` e `npm run check-docs`; `tests/install-uninstall-roundtrip.test.js` continua verde com o novo arquivo de skill; `tests/skill-byte-budget.test.js` se for adicionar teto (opcional; a lista atual é explícita, `verified_by: tests/skill-byte-budget.test.js:47-60`).
- **T-005 — Guarda de contrato (teste) `tests/workstream-operator-skill.test.js`**:
  - catálogo tem `workstream` com `version_added === '2.10.0'` e `argument_hint === '[status|decide|triage|add|start|close]'`; corpo tem `## Iron Law` seguido da linha exata do `iron_law` do catálogo; corpo contém o bloco `<HARD-GATE>` e a frase de verbos proibidos contendo literalmente `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, `wait-ci`, `merge`, `workstream batch open/usage/close`, `workstream approve` e a regra de não selecionar/trocar workstream por binding de sessão;
  - extrair do corpo todos os literais de comando `delegate.py` (regex sobre invocações `delegate.py (workstream )?<verbo>`) e assertar que o verbo pertence ao conjunto permitido (`list`, `inbox`, `say`, `status`, `next`, `decide`, `triage`, `add`, `done`, `drop`, `close`); menções aos verbos proibidos dentro da frase/HARD-GATE não são literais de comando e são permitidas; não usar checagem de ausência ambígua (“corpo não menciona `pipeline`”);
  - assertar o contrato de `{{ARG_VAR}}`: os seis fluxos `status`, `decide`, `triage`, `add`, `start`, `close` documentados; ausente = painel + fila; `start` = handoff para `/batch`; token desconhecido (incluindo `approve`) = ajuda + pergunta, nunca adivinha; o corpo não usa `approve` como comando executável nem lista `approve` como fluxo permitido.
- **Exit gate F3:** `npm run validate-skills`, `npm run check-docs`, `npm test` e `bash scripts/qa.sh fast` verdes; skill instalada em tmp HOME renderiza para as quatro IDEs listadas (`claude-code`, `antigravity`, `cursor`, `codex`); nenhuma menção a nome literal de ferramenta no corpo EN.

### F4 — Prova end-to-end e dogfood

**Goal:** provar o laço operador ↔ orquestrador sem hook e com hook, cobrindo leva aberta/fechada e itens `outside`, e registrar o dogfood.

#### Tasks

- **T-001 — Teste de integração** no arquivo operator: repo temp, workstream com `decision`, `operator_task`, `card` e `inbox` (mensagem e item); fixture orquestrador/CLI prepara o workstream e abre a Leva 1 via `workstream batch open` (passo de fixture do orquestrador; a skill operadora nunca chama isso). Ordem corrigida do fluxo (runner-válida: `batch` recusa workstream fechado e `workstream close` exige todos os itens fechados; `verified_by: ws_batch_cli.py:53-64,102-114`; `ws_cli.py:382-408`):
  1. **Leva 1 aberta; ações do operador.** Simular o agente operador executando só verbos permitidos: `list` → `inbox` → `say` + `decide` (id novo) → `triage` → `add` de um `operator_task --next` (default do fluxo operador com leva aberta; fica fora da Leva 1) → `add` na leva atual só com pedido explícito do operador (item recebe o batch id da Leva 1 e bloqueia o fechamento até ser resolvido).
  2. **Recusa de `workstream close` com item aberto.** Ainda antes de qualquer fechamento e enquanto o item da leva atual está aberto (com as mensagens triadas, para o motivo ser o item), `workstream close` sai exit 1 e lista o item aberto, sem gravar `workstream_closed` (`verified_by: ws_cli.py:390-406`).
  3. **Resolver o item da leva atual.** O operador resolve o item da leva atual (`done`/`drop`); o item `--next` continua fora da Leva 1.
  4. **Sim e aprovação pelo fixture do orquestrador.** Fixture do orquestrador captura um sim via `say` e registra `approve --message <id>` (não a skill operadora); a aprovação também tria a mensagem do sim.
  5. **Fechar a Leva 1.** Só então `workstream batch close` fecha a Leva 1: o item `--next` está fora de `members` e não bloqueia o fechamento (sai como `carried`); a linha fixa é impressa por `batch close`.
  6. **Abrir a Leva 2 e adotar o `--next`.** Com o workstream ainda aberto, fixture do orquestrador abre a Leva 2 via `workstream batch open`, que adota o item `--next` via `--item`/estado vivo/carried (`verified_by: ws_batch_cli.py:67-77`; `ws_batch.py:177-197`); o item passa a ser membro da Leva 2 e `next --json` com a Leva 2 aberta o mostra no escopo da leva.
  7. **Resolver a Leva 2 e só então fechar o workstream.** Resolver os itens da Leva 2 (`done`/`drop`), fechar a Leva 2 via `workstream batch close` e, só depois de todos os comandos `batch` concluídos e sem itens abertos, mensagens não triadas ou loose ends, `workstream close` sai exit 0 e grava `workstream_closed`; nenhum `batch close`/`batch open` roda após o fechamento do workstream (`verified_by: ws_batch_cli.py:53-64`; `ws_cli.py:382-408`). Assertar:
  - `next --json` com **leva aberta** (Leva 1): `action`/`parallel`/`operator` só da leva; item `--next` e demais itens de fora sob `outside`; `outside` não bloqueia `batch close`; entradas `operator` de topo sem `actor`; `action` pode ter `actor: "operator"` (`approve_route`); toda entrada de `parallel` tem `actor: "agent"`;
  - `next --json` com **leva fechada** (após `batch close` da Leva 1, antes de abrir a Leva 2): sem chave `outside` (`verified_by: ws_next.py:348-356`), `status.batch.open === false`, e a linha fixa só aparece quando o runner a imprime (`batch close`/hook), não em `status`/`next`;
  - item `--next` em `outside` na Leva 1 é adotado pela Leva 2 (`batch_opened`/estado vivo); a recusa de `workstream close` com item aberto não grava evento e o fechamento só ocorre depois; mensagens `say`/`decide`/`approve` são single-use (reuso sai exit 2 sem evento novo); aprovação foi registrada pelo fixture do orquestrador com o id do sim capturado do operador, nunca pela skill operadora;
  - eventos/commits só na pasta do workstream (`verified_by: ws_store.py:140-149,187-225`); `next --json` reflete cada mudança (fila `operator` esvazia); `status --json` mostra aprovação, estados e `text` de item `inbox`, sem imprimir `text` de item em `status`/`next` texto nem em hook; com `store_messages: false` eventos de `decide`/`approve` não guardam texto de mensagem; nenhum `pipeline`/`advance` executado e nenhum comando proibido da skill operadora usado.
- **T-002 — Dogfood** em repo de rascunho (não no tree do produto): sessão operador com `/atomic-skills:workstream` e sessão orquestradora com `/atomic-skills:batch` (também testar handoff na mesma conversa); testar caminho sem hooks (`say`) e com hooks (linha `captured as`, `source: "hook"`); anotar atritos como follow-up (não bloquear o MVP). `unverified: o resultado do dogfood só existe depois desta execução humana (F4/T-002)`.
- **T-003 — Changelog e memória:** entrada em `CHANGELOG.md` sob `## [Unreleased]` (`verified_by: CHANGELOG.md:8`; `### Added`): skill `/atomic-skills:workstream`, `workstream list`, `inbox`, `say`, `add --next`, vínculo fixo e consentimento single-use; registrar lição em `.ai/memory/` se houver (`verified_by: ls .ai/memory/`).

**Exit gate F4:** teste de integração verde cobrindo leva aberta, leva fechada, `outside`, adoção na próxima leva e fronteira de aprovação; notas do dogfood registradas; changelog atualizado; `npm test` e `bash scripts/qa.sh fast` verdes.

### F5 — Opcional (depois do MVP, não bloqueia)

- `workstream policy set` (`max_parallel`, `push`, `store_messages`, `agent_does`) com evento `policy_changed` e testes de fold/state.
- `item_changed` para editar título/opções/recomendação de uma decisão antes de respondida.
- `workstream overview --json` (todos os abertos + contagens de operador + leva) para painel/dashboard local.
- Helper de criação do worktree casa em `<repo>-delegate/<slug>` para `workstream init`.
- `wait-ci` como fluxo da skill.
- (Removido `histórico list --all`: `workstream list` da F1 já lista abertos e fechados pelo registro.)

## Matriz de verbos do agente operador

| Comando | Permitido | Condição |
|---|---|---|
| `workstream list [--json]`, `status --json`, `next --json`, `inbox [--json]` | sim | leitura; `list`/`inbox` sem `gh`; `status`/`next` mantêm `gh` |
| `workstream say` | sim | grava só `inbox.jsonl` local com o texto literal do operador, `source: "cli"`, sem evento/commit |
| `workstream decide --message <id>` | sim | resposta explícita do operador + id capturado nesta conversa, novo/single-use |
| `workstream triage` | sim | após mostrar mensagens/itens e o operador confirmar; aceita lote |
| `workstream add` (`inbox`/`decision`/`operator_task`/`wait`), `done`, `drop` | sim | pedido explícito; `drop` com razão; cartão de execução fica com o orquestrador; com leva aberta `add` usa `--next` por padrão; entra na leva atual só com pedido explícito e aviso de que bloqueia `batch close` |
| `workstream close` | sim | só a pedido explícito; pré-checagem mostra os motivos |
| `workstream approve --message <id>` | não | executado pelo `/batch` no contexto do orquestrador com o sim explícito do operador capturado (hook ou `say`); a skill operadora nunca roda e `approve` não é token de `{{ARG_VAR}}` |
| `workstream batch open/usage/close` | não | `/batch` no contexto do orquestrador; a skill operadora só exibe prontidão e cita a linha fixa quando o runner imprime |
| `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, `wait-ci`, merge | não | orquestrador (`wait-ci` fica para F5) |
| `workstream init`, `card`, `hook` | não | setup/registro; `init` grava o vínculo fixo fora do fluxo da skill operadora |
| editar eventos, `STATUS.md`, cartões | nunca | só o runner |

## Riscos e mitigação

| Risco | Mitigação |
|---|---|
| Agente operador auto-aprova ou forja consentimento | `decide`/`approve` single-use por `triaged_ids(events)` e presos a `--message <id>` + sha256; `say` grava `source: "cli"` e o hook `source: "hook"`; id já consumido/triado recusado exit 2 sem escrita; HARD-GATE explícito; teste garante reuso recusado, formatos reais de evento e nenhum `--answer-text` direto em `approve`/`decide`; documentado que o CLI não prova criptograficamente autoria humana de `say --text` — garantia procedural |
| Ponto central vira segundo orquestrador ou inicia leva sozinho | skill única `/atomic-skills:workstream` nunca roda `approve`, `batch`, `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, `wait-ci`, merge nem `bind`; start só por pedido explícito com handoff para `/batch`; contrato T-005 asserta HARD-GATE e literais de comando permitidos; nada em background |
| Divergência hook vs sem hook | `capture_message` e o formatador da linha compartilhados em `ws_inbox.py`; mesma forma de mensagem (mudando `source`), testes de paridade e dos dois caminhos |
| Privacidade do texto do operador em repo público | texto de **mensagem** é local em `inbox.jsonl`; `store_messages` default `false` (eventos só ids + `message_sha256`/`message: {id, sha256}`); `list`/`inbox` não gravam eventos; teste asserta texto ausente por default e presente só com `true`. Texto de **item** `add inbox --text` é commitado em `item_created` e devolvido por `status --json`, mas não impresso em `status`/`next` texto nem em hook; D7 documenta a diferença |
| Vínculo mutável/troca acidental de workstream ou colisão de worktree/branch | `init` grava `home` + `branch` e recusa duplicados/HEAD destacado; resolução somente leitura por worktree/branch/`--workstream`; vários abertos permitidos; `list` mostra `branch` e `bound`; sem binding mutável na skill/resolução |
| Concorrência entre sessões operador e orquestrador | lock do workstream já existente; append da inbox com `flock`; `batch`/`close` já decidem sob lock; teste de duas capturas seguidas/paralelas (`verified_by: ws_store.py:152-185,228-245`; `ws_hooks.py:141-147`; `ws_batch_cli.py:154-172`; `ws_cli.py:382-408`) |
| Novo pedido bloqueia a leva atual sem querer | `add --next` cria item sem batch id, fora de `members`, em `outside`, não bloqueia `batch close`; próximo leva adota via `--item`/estado vivo; skill operadora usa `--next` por padrão com leva aberta e avisa |
| Bloqueio por host sem hooks | P4: `say` é o caminho de primeira classe; hooks só otimizam |
| Regressão de instalação/catálogo/docs | gates `validate-skills`, `check-docs`, `install-uninstall-roundtrip`, `skill-byte-budget` na F3 |
| Estouro do teto de linhas de `ws_cli.py` | handlers de `list`/`inbox`/`say` vão para `ws_cli_read.py`; `bash scripts/qa.sh fast` nos Exit gates F1/F2 e na Leva 1 (`verified_by: qa/ceilings.tsv:5`; `ws_cli.py` 691 linhas) |
| `next` mostrar fila do operador errada por escopo de leva | teste de integração cobre leva aberta (escopo + `outside`), leva fechada (sem `outside`, `batch.open === false`) e adoção do item `--next` na próxima leva |

Base verificada dos riscos: `decide`/`approve` ligados a `--message` + sha256 e eventos atuais (`verified_by: ws_cli.py:287-351`; `ws_approval.py:59-61`); `triaged_ids`/`untriaged_messages` (`verified_by: ws_state.py:38-46,394-398`); `capture_message` sob `flock` (`verified_by: ws_hooks.py:130-148`); lock do workstream (`verified_by: ws_store.py:152-185`); `batch`/`close` decidem sob lock (`verified_by: ws_cli.py:382-408`; `ws_store.py:152-185,187-225`); escopo da leva em `next` (`verified_by: ws_next.py:339-357`); `_gh_list` engole falha (`verified_by: ws_pr.py:72-92`).

## Decisões consolidadas (2026-12-24)

> Estado do plano: `revised — aguardando re-aprovação explícita do operador`. As respostas abaixo consolidam a revisão; nenhuma leva pode ser implementada até a re-aprovação explícita do plano e da Leva 1.

| # | Decisão | Resposta consolidada | Estado |
|---|---|---|---|
| D1 | Nome da skill | `workstream` (`/atomic-skills:workstream`) | aprovada |
| D2 | Sessão separada ou mesma sessão | Ponto central é `/atomic-skills:workstream`; o operador pode rodar `/atomic-skills:batch` na mesma conversa (handoff explícito após “iniciar próxima leva”) ou numa sessão orquestradora separada; `/batch` roda no contexto do orquestrador | revisada — aguardando re-aprovação |
| D3 | Campo `source` na mensagem | Adicionar `source: "hook" \| "cli"`; ausente = mensagem legada válida/não triada | aprovada |
| D4 | Quem fecha leva | Só `/atomic-skills:batch` no contexto do orquestrador fecha a leva (`batch open/usage/close` e registro de `approve --message <id>` com o sim capturado); a skill operadora só mostra prontidão (`can_close`, motivos, `state_file`, `spent`/budget) e cita a linha fixa somente quando o runner a imprime (`batch close`/hook `Stop`) | aprovada com esclarecimento |
| D5 | Edição de `policy`/itens no MVP | Adiar para F5 | aprovada |
| D6 | `list` chama `gh`? | Não: `list`/`inbox` só fatos locais + cache de PR; `status`/`next` mantêm `gh` | aprovada |
| D7 | `inbox` mostra texto completo? | Esclarecida: texto de **mensagem** em `inbox.jsonl` é local e só aparece em stdout local/`--json` de `workstream inbox`; com `store_messages: false` não entra em eventos (`decided` tem `message` id + `message_sha256` no topo; `approved` tem `message: {id, sha256}` aninhado). `add inbox --text` cria **item** do workstream cujo `text` é commitado em `item_created` e devolvido por `status --json`, mas o output texto de `status`/`next` e o contexto de hook não imprimem o `text` do item; `store_messages` default `false` | aprovada com esclarecimento |

## Correções aplicadas (revisão adversarial 2026-12-24)

| ID | Resolução no plano revisado |
|---|---|
| C01 | Ponto central `/atomic-skills:workstream` (§ Ponto central/§ Regras, P5, D2/D4, F3/T-001 fluxo `start`, matriz, Aceite final); handoff explícito para `/batch`; nunca automático/background; status `revised` com Leva 1 bloqueada |
| C02 | P3 reescrita (orquestrador só registra a rota aprovada com id capturado); `approve` removido da skill operadora e da matriz; F3/T-003 atualiza a linha de `skills/core/batch.md:37` para `/batch` registrar `approve --message <id>` |
| C03 | § Vínculo fixo; F1/T-001 grava/recusa `home`+`branch`, resolve somente leitura, move helpers para `ws_session.py` e atualiza import lazy de `ws_limits.py`; F1/T-002 `list` com `branch` e `bound` por worktree/branch; skill sem `bind`/escolha por binding |
| C04 | § Novos pedidos com leva aberta; F2/T-003 `add --next`; F3 fluxo `add` (default `--next` com leva aberta, entrada na leva atual só explícita com aviso, hook-captured fica na leva atual); matriz; F4/T-001 testa `outside` e adoção na próxima leva |
| C05 | P2 e riscos honestos (CLI não prova autoria humana de `say --text`); `source` hook/cli; F2/T-004 `decide`/`approve` single-use por `triaged_ids`; F2/T-005 testes de reuso e formatos; teste approve-replaces usa mensagem nova |
| C06 | D7, F1/T-003, F2/T-005 e riscos separam texto de mensagem (local; eventos só id/hash por default) de texto de item `inbox` (commitado em `item_created`, devolvido por `status --json`, nunca em `status`/`next` texto nem hook) |
| C07 | F3/T-002 `version_added: 2.10.0` após `package.json:3` `2.9.0` (release `95e716ef`; `CHANGELOG.md:10`) |
| C08 | `status`/`next` não expõem linha fixa; só `batch close` e hook `Stop` (`verified_by: ws_batch_cli.py:154-172`; `ws_batch_hook.py:84-95`); F3 fluxo `start`/`close`, painel e §§ corrigidos |
| C09 | F4/T-001 cobre leva aberta, leva fechada (sem `outside`, `batch.open false`), itens `outside` e adoção na próxima leva; linha de risco alinhada à tarefa |
| C10 | F2/T-005 e F4/T-001 adicionam testes de reuso (`decide`/`approve`), `say` sem evento/commit/árvore suja, `source` hook/cli, legado sem `source`, paridade de forma hook × sem hook |
| C11 | F1/T-004 usa stub temporário que registra invocações e sai non-zero; asserta log vazio e exit 0; evidência de que binário ausente seria vazio (`verified_by: ws_pr.py:72-92`) |
| C12 | `bash scripts/qa.sh fast` adicionado aos Exit gates F1/F2 e à Leva 1; handlers em `ws_cli_read.py` (F1/T-005) com `ws_cli.py` 691/800 linhas |
| C13 | F3/T-001 define contrato de `{{ARG_VAR}}` (`status`, `decide`, `triage`, `add`, `start`, `close`; ausente = painel+fila; `start` = handoff; `approve` não aceito; desconhecido = ajuda+pergunta); F3/T-002 `argument_hint`; T-005 testa |
| C14 | F3/T-001 frase de verbos proibidos lista os verbos exigidos; F3/T-005 asserta `## Iron Law` exato, texto do HARD-GATE, lista de proibidos e literais `delegate.py` permitidos, sem checagem de ausência ambígua |
| C15 | F2/T-001 coloca `capture_message`, `untriaged_line` e o formatador completo da linha em `ws_inbox.py`, usados por `prompt_output`/`say` |
| C16 | Estado atual, F3/T-001 painel e F4/T-001: `operator` de topo sem `actor`; `action` pode ter `actor: "operator"` (`approve_route`); `parallel` só `actor: "agent"`; `outside` é informação |
| C17 | Status `revised — aguardando re-aprovação explícita`, Leva 1 bloqueada; removida a seção contraditória de pendência; decisões consolidadas com D2 revisada e F0/T-001/Exit gate pendentes de re-aprovação |
| C18 | F2/T-004 e T-005 fixam o formato real: `decide` topo `message` + `message_sha256`; `approve` aninhado `message: {id, sha256}` (sem `message_sha256` no topo) |
| C19 | Contratos fixados: helpers em `ws_inbox.py`/`ws_session.py` atualizando import lazy de `ws_limits.py` sem re-export; `list.batch` exatamente `{id, open, can_close}` de `batch_value(..., refresh=False)`; `inbox --json` omite `source` ausente; uma linha escapa CR/LF como `\n`; módulo nomeado `ws_cli_read.py` |
| C20 | Escopo separa instalação/registro de hooks (inalterada, fora do MVP) da captura interna (`source: "hook"` e `ws_inbox.py` podem mudar na F2) |
| C21 | F5 sem `histórico list --all`; `workstream list` da F1 já lista abertos e fechados |

## Estado de preparação (2026-12-24)

- Base do plano revisado: branch `feat/workstream-operator-control` em `98083f66`; worktree de revisão `wso-plan-fix`; release atual `package.json:3` `2.9.0` (`CHANGELOG.md:10`; release `95e716ef`).
- Revisão adversarial registrada em `.atomic-skills/reviews/2026-12-24-1515-workstream-operator-control-adversarial.md` (C01–C21); este plano é a revisão que resolve todos os itens.
- **Status:** `revised — aguardando re-aprovação explícita do operador`; **Leva 1 bloqueada** até o operador re-aprovar explicitamente o plano revisado. Nenhum código de produto, skill, catálogo, teste ou docs foi alterado ainda.
- Próximo passo, somente após a re-aprovação explícita: executar F0/T-002, F0/T-003 e então Leva 1 (F1 + F2).

## Gates de verificação

```bash
npm run test:delegate
npm test
npm run validate-skills
npm run check-docs
bash scripts/qa.sh fast
```

Gates verificados em `package.json:22-36` e `scripts/qa.sh:1-80` (`verified_by: package.json:22-36; scripts/qa.sh:1-80`).

Aceite final: teste de integração do laço operador ↔ orquestrador sem hook verde, cobrindo leva aberta (`outside`), leva fechada, aprovação registrada pelo `/batch` com id do sim capturado, reuso recusado e item `--next` adotado na próxima leva; `workstream list`, `inbox`, `say`, `add --next` e vínculo fixo documentados na tabela de `delegate.md`; `skills/core/workstream.md` (`/atomic-skills:workstream`) presente no catálogo, README gerado e `docs/skills/workstream.md`; `/batch` é o único que abre/fecha leva e registra `workstream approve --message <id>`, enquanto a skill operadora só mostra prontidão e cita a linha fixa quando o runner a imprime; `bash scripts/qa.sh fast` verde.

## Ordem de execução (levas sugeridas)

1. **Leva 1 (F1 + F2) — bloqueada até re-aprovação explícita do operador:** vínculo fixo + leitura (`list`, `inbox`), captura (`say`, `ws_inbox.py`, `ws_session.py`, `ws_cli_read.py`), `add --next`, `decide`/`approve` single-use, testes e docs da tabela do delegate. Gate: `npm run test:delegate` + `npm test` + `bash scripts/qa.sh fast` (os docs gerados a partir do catálogo ficam para a Leva 2).
2. **Leva 2 (F3 + F4):** skill, catálogo, ponteiros (`delegate.md` + `batch.md:37`), docs gerados, testes de contrato/integração (incluindo leva aberta/fechada/`outside`/adoção), changelog e dogfood. Gate: `npm test` + `validate-skills` + `check-docs` + `bash scripts/qa.sh fast`.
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

# Workstream: o agente operador (`/atomic-skills:workstream`)

**Status:** design aprovado no plano `docs/plans/2026-12-18-workstream-operator-control.md` (re-aprovado pelo operador em 2026-12-24). A implementação vem nas Levas 1 (F1 + F2) e 2 (F3 + F4); onde uma seção descreve comportamento que ainda não existe no código, ela diz isso e nomeia a fase que o entrega.

Este documento fecha o F0/T-002 do plano: o papel do agente operador, a matriz de verbos, os HARD-GATEs, o contrato de `--message` single-use, a privacidade, o vínculo fixo e a fronteira com `/atomic-skills:batch`. O desenho original do workstream está em `docs/design/delegate-workstream.md`, que é histórico onde diverge do código atual (§ Design histórico × código).

## Papel e ponto central

O operador é o humano dono do trabalho. O **agente operador** é a skill `atomic-skills:workstream` (`/atomic-skills:workstream`), o único ponto de interação do operador com o workstream. Ele é um adaptador fino sobre o CLI `delegate.py workstream`:

- **Só age por ação explícita do operador.** Nada roda em background, nada acorda sessão e nenhuma leva é aberta ou fechada sozinha.
- **O CLI é o único escritor.** O agente operador lê `--json` (`list`, `inbox`, `status`, `next`) e chama comandos (`say`, `decide`, `triage`, `add`, `done`, `drop`, `close`). Nunca edita eventos, `STATUS.md`, cartões ou `inbox.jsonl` à mão, nunca recalcula estado e nunca contorna uma recusa do runner.
- **A recusa do runner é a resposta.** O agente mostra o motivo da recusa e para; não tenta de novo por outro caminho.
- **Não é orquestrador.** Ele não escolhe rota, não aprova rota, não escreve cartão de execução e não lança pipeline (ver matriz).

Os dois agentes (operador e orquestrador) conversam apenas pelo store de eventos, pela inbox e pelo lock existentes, na mesma conversa ou em sessões separadas.

## Fronteira com `/atomic-skills:batch`

`/atomic-skills:batch` roda no contexto do orquestrador e é o dono do ritual da leva:

- mostra a tabela da leva (tarefa, papel, modelo, executor, revisor, revisor barato) e espera o **sim explícito** do operador;
- roda `workstream batch open`, `batch usage` e `batch close`;
- registra a rota aprovada com `workstream approve --message <id> --route ... --review-route ...`, usando o id da mensagem do sim do operador capturada pelo hook (`source: "hook"`) ou por `workstream say --text` (`source: "cli"`);
- é o único que imprime/cita a linha fixa `LEVA <n> FECHADA. Agora: /clear`, porque ela sai do runner (`batch close` e o `Stop` hook), não do agente.

O agente operador **nunca** roda `approve` nem comandos `workstream batch ...`. Ele só mostra a prontidão da leva (`can_close`, motivos, `state_file`, `spent`/budget, vereditos) e, quando o operador pede para iniciar ou continuar a próxima leva, faz o **handoff explícito** para `/atomic-skills:batch` na mesma conversa, ou o operador abre uma sessão orquestradora separada e roda `/batch` lá. O handoff nunca é automático nem em background.

## Matriz de verbos do agente operador

| Comando | Permitido | Condição |
|---|---|---|
| `workstream list [--json]`, `status --json`, `next --json`, `inbox [--json]` | sim | leitura; `list`/`inbox` não chamam `gh`; `status`/`next` mantêm `gh` |
| `workstream say` | sim | grava só em `inbox.jsonl` local com o texto literal do operador, `source: "cli"`, sem evento nem commit |
| `workstream decide --message <id>` | sim | resposta explícita do operador + id capturado nesta conversa, novo/single-use |
| `workstream triage` | sim | depois de mostrar mensagens/itens e o operador confirmar; aceita lote |
| `workstream add` (`inbox`/`decision`/`operator_task`/`wait`), `done`, `drop` | sim | pedido explícito; `drop` com razão; cartão de execução fica com o orquestrador; com leva aberta, `add` usa `--next` por padrão e só entra na leva atual com pedido explícito e aviso de que bloqueia o `batch close` |
| `workstream close` | sim | só a pedido explícito do dono; pré-checagem mostra os motivos; `--force` só a pedido explícito |
| `workstream approve --message <id>` | não | executado pelo `/batch` no contexto do orquestrador com o sim explícito capturado; a skill operadora nunca roda e `approve` não é token de `{{ARG_VAR}}` |
| `workstream batch open/usage/close` | não | `/batch` no contexto do orquestrador; a skill operadora só exibe prontidão e cita a linha fixa quando o runner a imprime |
| `workstream overview [--json]` | sim | leitura; só fatos locais, sem `gh` e sem texto de mensagem |
| `workstream edit` | sim | só decisão aberta, a pedido do operador; invalida resposta dita antes da mudança |
| `workstream policy set --message <id>` | sim | sim explícito à mudança exata, com id novo/single-use |
| `workstream wait-ci` | sim | só quando o operador pede para esperar; nunca mescla |
| `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, merge | não | orquestrador |
| `workstream init`, `card`, `hook`, `bind` | não | setup/registro; a seleção de workstream nunca usa binding de sessão mutável |
| editar eventos, `STATUS.md`, cartões, `inbox.jsonl` | nunca | só o runner escreve o estado |

## HARD-GATEs

- Sem `decide` sem a mensagem explícita do operador desta conversa; sempre usar o id capturado pelo hook ou por `say` nesta conversa, uma única vez — nunca id antigo, já consumido/triado, nunca fabricado.
- No caminho sem hook, `say --text` recebe só o texto literal da mensagem atual do operador; `decide` recebe só o id capturado, nunca uma resposta inventada ou parafraseada.
- Nunca responder uma decisão pelo operador; mostrar pergunta, opções e recomendação antes de decidir.
- Mostrar a rota (executor, review route, cheap reviewer e aviso de Muse/risco) no painel, sem aprovar.
- Nunca rodar `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, merge, `workstream batch open/usage/close` nem `workstream approve`; nunca selecionar/trocar workstream por binding de sessão mutável.
- Nunca iniciar ou continuar leva automaticamente ou em background: só fazer handoff para `/batch` após pedido explícito do operador.
- Nunca `--force` nem `close` sem pedido explícito do dono; a recusa do runner é a resposta.
- Token desconhecido em `{{ARG_VAR}}` (inclusive `approve`) mostra a ajuda e pergunta; nunca adivinha.

## Contrato de consentimento: `--message` single-use

`decide` e `approve` são presos à fala do operador: exigem `--message <id>` de uma mensagem capturada pelo hook ou por `workstream say`, e o runner grava no evento o hash do texto (`message_sha256` no `decide`; `message: {id, sha256}` no `approve`).

- **Single-use:** além de recusar id desconhecido, `decide` e `approve` recusam com exit 2 um id já consumido/triado por `decide`, `approve` ou `triage` anterior — isto é, já presente em `triaged_ids(events)` — sem escrever evento nem commit. O teste existente de "replace approval" passa a usar uma mensagem nova na segunda aprovação. (Entrega: F2/T-004.)
- **`source`:** `say` grava `source: "cli"`; o hook `UserPromptSubmit` grava `source: "hook"`; mensagem legada sem `source` continua válida e não triada. (Entrega: F2/T-001, F2/T-002.)
- **Formatos dos eventos:** `decided` tem `message` (id) e `message_sha256` no topo; `approved` tem `message: {id, sha256}` aninhado (sem `message_sha256` no topo). Com `store_messages: true`, o texto vai em `text`; com `false` (default de `init`), não vai.
- **Limite honesto:** o CLI não prova criptograficamente que um humano digitou o texto passado a `say --text`. A garantia é procedural: HARD-GATE do agente operador + id single-use + `source`/sessão/timestamp gravados. O documento e a skill nunca chamam isso de "unforgeable".

## Privacidade: mensagens × itens

- **Mensagem** (hook ou `say`) vive só em `inbox.jsonl` local, sob `$ATOMIC_SKILLS_HOME/delegate/workstreams/<slug>/<id>/`, fora do repositório. O texto aparece só no stdout local / `--json` de `workstream inbox`; `status`/`next` expõem apenas ids sem triagem e contagens. Com `store_messages: false` (default; `init` grava `false` hoje), o texto não entra em eventos — o evento guarda só o id e o hash. (Entrega: F1/T-003, F2/T-001, F2/T-002.)
- **Item `inbox`** criado com `workstream add inbox --text` é um item do workstream: o `text` é commitado em `item_created` e devolvido por `status --json`, mas o output texto de `status`/`next` e o contexto do hook não imprimem o `text` do item (comportamento atual do código).
- `list`/`inbox`/`say` não escrevem evento nem fazem commit; `say` não suja a working tree; `inbox --json` omite a chave `source` quando a mensagem é legada sem `source` (não devolve `null`); no output texto de uma linha, CR/LF no texto são escapados como `\n` literal para manter uma linha por registro. (Entrega: F1/T-002, F1/T-003, F2/T-002.)

## Vínculo fixo workstream ↔ worktree/branch

Cada workstream é vinculado uma vez ao seu worktree `home` e ao branch nele checado no `init`. O vínculo é imutável e vários workstreams abertos no mesmo repositório são normais, desde que cada um tenha `home`/branch próprios.

- `init` lê o branch do worktree `home` e grava `home` + `branch` no registro; recusa com exit 2 HEAD destacado (detached HEAD) ou branch ilegível, e recusa `home` resolvido ou `branch` já usado por outro workstream registrado.
- A resolução é **somente leitura** (nunca grava `home.json` nem binding) e segue a ordem: (1) `--workstream <id>` explícito; (2) workstream **aberto** cujo `home` é o worktree git atual ou, na falta, cujo `branch` é o atual; (3) `ATOMIC_SKILLS_WORKSTREAM`; (4) workstream fechado que casa do mesmo modo, só para leitura; (5) só se nada acima casou e existe exatamente um workstream aberto, esse único; caso contrário, exit 2 listando os workstreams abertos.
- Esta ordem muda a aprovada em 2026-12-24, que punha a variável antes da pasta: a variável é escrita pelo `SessionStart` a partir do binding da sessão e não pode valer mais que a pasta em que o operador está.
- O hook segue a mesma ordem. Com vários workstreams abertos, a mensagem vai para o aberto da pasta (`cwd` do payload), depois para o do binding da sessão; sem nenhum dos dois, o hook imprime uma linha dizendo que a mensagem **não foi capturada**, com os ids abertos e o comando `workstream say --workstream <id>`. Com um só aberto, tudo vai para ele. A pasta nunca grava binding.
- Não existe ponteiro mutável de "workstream ativo" nem seleção/troca por binding de sessão ou `workstream bind`. Para outro workstream, use o worktree/branch/sessão dele ou `--workstream <id>` explícito naquele comando.
- `workstream list` inclui `branch`; `bound` é `true` quando o worktree git atual ou o branch atual casa o vínculo fixo daquele workstream, nunca por sessão/env.
- Os helpers de binding de sessão existentes (`sessions_dir`, `session_file`, `read_binding`, `write_binding`) servem aos hooks e aos limites do pipeline, nunca a `list.bound`; um comando só os alcança por `ATOMIC_SKILLS_WORKSTREAM`, depois da pasta. (Entrega do vínculo fixo e de `list`: F1/T-001, F1/T-002.)

A resolução vive em `delegate_lib/ws_resolve.py`.

## Iniciar a próxima leva (handoff)

Chegar uma demanda nova não abre nem fecha leva. Quando o operador pede explicitamente "iniciar próxima leva" (fluxo `start` da skill), o agente operador:

1. mostra a prontidão da leva atual/última: `can_close`, motivos, `state_file`, `spent`/budget, vereditos;
2. faz o handoff para `/atomic-skills:batch` na mesma conversa (ou diz que o operador pode rodar `/batch` numa sessão orquestradora separada);
3. para por ali. `/batch` mostra a tabela, espera o sim explícito, roda `batch open`/`batch usage`/`batch close` e registra `workstream approve --message <id>` com a mensagem do sim capturada por hook ou `say`.

O agente operador não inicia a leva, não aprova a rota e não cita a linha fixa por conta própria: só a reproduz quando o runner a imprime.

## Novos pedidos com leva aberta

- Com leva aberta, `workstream add --next` cria o item **fora** da leva atual (sem o id da leva): aparece em `outside` no `next --json`, não bloqueia o `batch close` e é adotado pela próxima leva via `--item`/estado vivo/carried. Sem leva aberta, `--next` não muda o resultado (item nasce sem batch, como hoje).
- Sem `--next`, o comportamento existente permanece: item adicionado com leva aberta recebe o id da leva e participa dela.
- Na skill operadora, enquanto uma leva está aberta, adicionar nova demanda usa `--next` por padrão e diz isso ao operador. O item só entra na leva atual quando o operador pede explicitamente pela leva atual, com aviso de que isso bloqueia o `batch close` e exige triagem antes do fechamento.
- Mensagens `inbox` capturadas por hook durante a leva continuam na leva atual e precisam ser triadas antes do `batch close`.

(Entrega: F2/T-003, F3/T-001.)

## Painel e fila do operador

O painel é montado só de leituras: `status --json` (goal/done-when, rota aprovada, itens, `unpushed`, `skipped_events`, `untriaged_messages`, `loose_ends`, `batch`), `next --json` e `workstream inbox --json`.

- **Fila do operador:** entradas de topo em `operator` (`decision` com título/opções/recomendação; `operator_task` com título; sem campo `actor`), mais `action` quando `action.actor == "operator"` (por exemplo `approve_route`). Toda entrada de `parallel` tem `actor: "agent"`; `outside` é informação (e pode conter informação de operador com `actor: "operator"`).
- **Leva:** aberta/última aparece no `batch` de `status`/`next`: itens/vereditos, `spent`/budget, `can_close` com motivos, `state_file`. A linha fixa não é montada pelo agente; só é citada quando o runner imprime (`batch close`/hook `Stop`).
- **Mensagens:** o texto das mensagens sem triagem vem de `workstream inbox --json`, nunca de `status`/`next`.

## Fluxos de `{{ARG_VAR}}` na skill

O primeiro token opcional de `/atomic-skills:workstream` é um dos nove: `status`, `decide`, `triage`, `add`, `edit`, `policy`, `wait-ci`, `start`, `close`. Ausente = painel + fila do operador. `approve` não é fluxo e não é aceito; token desconhecido mostra a ajuda e pergunta, nunca adivinha. `status`/ausente só mostra; `decide` mostra e espera a resposta explícita, captura via id do hook ou `say` e chama `decide` com id novo; `triage` mostra e propõe destinos por id, confirma e chama `triage` em lote (e `add` se virar item); `add` adiciona demanda com `--next` por padrão quando há leva aberta (ou na leva atual só a pedido explícito, com aviso); `start` mostra prontidão e faz handoff para `/batch`; `close` marca `done`/`drop` e fecha o workstream só a pedido explícito, mostrando a recusa do runner.

## Design histórico × código atual

`docs/design/delegate-workstream.md` (versão 3, 29/11/2026) é histórico onde diverge do código atual. Divergências verificadas em 2026-12-24:

- não existe o tipo de item `check` (`ITEM_TYPES` em `ws_items.py:15-51` tem `card`, `decision`, `wait`, `operator_task` e `inbox`);
- não existe `--allow-public`: `init` grava `policy.store_messages: False` (`ws_cli.py:106-112`) e o texto de mensagem não entra em evento por default; com `store_messages: true` (só editável em F5), entra em `text`;
- não existe o evento `item_changed` (`grep -n 'item_changed' ws_*.py` não devolve nada; `fold_events` em `ws_items.py:81-95` só lê `workstream_created` e `item_created`);
- `status` sem argumento não lista workstreams: resolve um workstream (explícito/env/único aberto) e recusa com vários (`ws_cli.py:59-74`); a listagem chega em F1 com `workstream list`;
- a entrada de demanda era só por hook; `workstream say` e o contrato single-use chegam em F2.

O restante do desenho original (event store na pasta do workstream, só o runner escreve, um arquivo por evento, lock, estados derivados, `next`, `approve` por mensagem, hooks e leva) segue valendo e é a base sobre a qual este documento constrói.

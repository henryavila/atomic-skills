# Workstream: o agente operador (`/atomic-skills:workstream`)

**Status:** design aprovado no plano `docs/plans/2026-12-18-workstream-operator-control.md` (re-aprovado pelo operador em 2026-12-24). A implementação vem nas Levas 1 (F1 + F2) e 2 (F3 + F4); onde uma seção descreve comportamento que ainda não existe no código, ela diz isso e nomeia a fase que o entrega.

**Mudança de 2026-12-28 (direção do operador):** a skill operadora passa a ser o único lugar em que o operador é perguntado. Isto muda o desenho aprovado em 2026-12-24, em que a tabela da leva, `batch open` e `approve` ficavam no `/atomic-skills:batch`. As seções abaixo já descrevem o desenho novo.

Este documento fecha o F0/T-002 do plano: o papel do agente operador, a matriz de verbos, os HARD-GATEs, o contrato de `--message` single-use, a privacidade, o vínculo fixo e a fronteira com `/atomic-skills:batch`. O desenho original do workstream está em `docs/design/delegate-workstream.md`, que é histórico onde diverge do código atual (§ Design histórico × código).

## Papel e ponto central

O operador é o humano dono do trabalho. O **agente operador** é a skill `atomic-skills:workstream` (`/atomic-skills:workstream`), o único ponto de interação do operador com o workstream. Ele é um adaptador fino sobre o CLI `delegate.py workstream`:

- **Só age por ação explícita do operador.** Nada roda em background, nada acorda sessão e nenhuma leva é aberta ou fechada sozinha.
- **O CLI é o único escritor.** O agente operador lê `--json` (`list`, `inbox`, `status`, `next`) e chama comandos (`init`, `say`, `decide`, `triage`, `add`, `edit`, `policy set`, `batch open`, `approve`, `advance --message`, `done`, `drop`, `close`). Nunca edita eventos, `STATUS.md`, cartões ou `inbox.jsonl` à mão, nunca recalcula estado e nunca contorna uma recusa do runner.
- **A recusa do runner é a resposta.** O agente mostra o motivo da recusa e para; não tenta de novo por outro caminho.
- **Não é orquestrador.** Ele registra a aprovação que o operador deu, mas não escreve cartão de execução e não lança pipeline (ver matriz).

Os dois agentes (operador e orquestrador) conversam apenas pelo store de eventos, pela inbox e pelo lock existentes, na mesma conversa ou em sessões separadas.

## Fronteira com `/atomic-skills:batch` e `/atomic-skills:delegate`

A skill operadora pergunta; as outras executam o que foi aprovado e não perguntam de novo.

- **`/atomic-skills:workstream start`** mostra a tabela da leva (tarefa, papel, modelo, rota do executor, rota de revisão, revisor barato), espera o **sim explícito**, captura a mensagem, roda `workstream batch open` e `workstream approve --message <id>` e então roda o `atomic-skills:batch`. Com uma leva já aberta e a rota coberta, retoma sem tabela nem sim novo.
- **`/atomic-skills:batch`** roda os cartões da leva aberta, `batch usage` e `batch close`. Sem leva aberta ou sem rota aprovada, manda o operador ao `workstream start` e para. É o único que imprime/cita a linha fixa `LEVA <n> FECHADA. Agora: /clear`, porque ela sai do runner (`batch close` e o hook `Stop`), não do agente.
- **`/atomic-skills:delegate`**, num repositório com workstream aberto, segue a mesma regra. Fora de qualquer workstream mantém a tabela e o sim próprios. Preparar cartão (worktree, `add card`, `card`) não lança nada e não pede sim.

Pela skill, só `start` abre leva, e só depois do sim. O runner não impõe essa ordem: `batch open` funciona sem aprovação, e uma leva pode ficar aberta sem rota aprovada (por exemplo, se o `approve` foi recusado). Por isso `batch` e `delegate` conferem as duas coisas, leva aberta e rota aprovada, também numa sessão nova depois do `/clear`.

## Matriz de verbos do agente operador

| Comando | Permitido | Condição |
|---|---|---|
| `workstream list [--json]`, `status --json`, `next --json`, `inbox [--json]` | sim | leitura; `list`/`inbox` não chamam `gh`; `status`/`next` mantêm `gh` |
| `workstream say` | sim | grava só em `inbox.jsonl` local com o texto literal do operador, `source: "cli"`, sem evento nem commit |
| `workstream decide --message <id>` | sim | resposta explícita do operador + id capturado nesta conversa, novo/single-use |
| `workstream triage` | sim | depois de mostrar mensagens/itens e o operador confirmar; aceita lote |
| `workstream add` (`inbox`/`decision`/`operator_task`/`wait`), `done`, `drop` | sim | pedido explícito; `drop` com razão; cartão de execução fica com o orquestrador; com leva aberta, `add` usa `--next` por padrão e só entra na leva atual com pedido explícito e aviso de que bloqueia o `batch close` |
| `workstream close` | sim | só a pedido explícito do dono; pré-checagem mostra os motivos; `--force` só a pedido explícito |
| `workstream init --create-home` | sim | fluxo `init`; depois de o operador confirmar id, objetivo, critério de pronto e home |
| `workstream batch open`, `workstream approve --message <id>` | sim | só no fluxo `start`, depois do sim à tabela da leva; `approve` não é token de `{{ARG_VAR}}` |
| `workstream advance <item> --message <id>` | sim | só no fluxo `pr`; um sim por passo de um cartão; sem `--message` fica com o orquestrador, pela política |
| `workstream batch usage/close` | não | `/batch` no contexto do orquestrador; a skill operadora só exibe prontidão e cita a linha fixa quando o runner a imprime |
| `workstream overview [--json]` | sim | leitura; só fatos locais, sem `gh` e sem texto de mensagem |
| `workstream edit` | sim | só decisão aberta, a pedido do operador; invalida resposta dita antes da mudança |
| `workstream policy set --message <id>` | sim | sim explícito à mudança exata, com id novo/single-use |
| `workstream wait-ci` | sim | só quando o operador pede para esperar; nunca mescla |
| `pipeline`, `run`, `record`, `resume`, `kill`, merge | não | orquestrador |
| `workstream card`, `hook`, `bind` | não | cartão do orquestrador e registro; a seleção de workstream nunca usa binding de sessão mutável |
| editar eventos, `STATUS.md`, cartões, `inbox.jsonl` | nunca | só o runner escreve o estado |

## HARD-GATEs

- Sem `decide`, `approve` ou `advance --message` sem a mensagem explícita do operador desta conversa; sempre usar o id capturado pelo hook ou por `say` nesta conversa, uma única vez — nunca id antigo, já consumido/triado, nunca fabricado.
- No caminho sem hook, `say --text` recebe só o texto literal da mensagem atual do operador; `--message` recebe só o id capturado, nunca uma resposta inventada ou parafraseada.
- Nunca responder uma decisão pelo operador; mostrar pergunta, opções e recomendação antes de decidir.
- Mostrar a rota (executor, review route, cheap reviewer e aviso de Muse/risco) no painel, sem aprovar.
- `batch open` e `approve` só no `start`, depois do sim à tabela mostrada ali; `advance` só no `pr`, com `--message` e o sim àquele passo daquele cartão.
- Nunca rodar `pipeline`, `run`, `record`, `resume`, `kill`, merge nem `workstream batch usage/close`; nunca selecionar/trocar workstream por binding de sessão mutável.
- Nunca iniciar ou continuar leva automaticamente ou em background: `start` só roda a pedido explícito do operador.
- Nunca `--force` nem `close` sem pedido explícito do dono; a recusa do runner é a resposta.
- Token desconhecido em `{{ARG_VAR}}` (inclusive `approve`) mostra a ajuda e pergunta; nunca adivinha.

## Contrato de consentimento: `--message` single-use

`decide`, `approve` e `policy set` são presos à fala do operador: exigem `--message <id>` de uma mensagem capturada pelo hook ou por `workstream say`, e o runner grava no evento o hash do texto (`message_sha256` no `decide`; `message: {id, sha256}` no `approve`).

- **Single-use:** além de recusar id desconhecido, `decide` e `approve` recusam com exit 2 um id já consumido/triado por `decide`, `approve` ou `triage` anterior — isto é, já presente em `triaged_ids(events)` — sem escrever evento nem commit. O teste existente de "replace approval" passa a usar uma mensagem nova na segunda aprovação. (Entrega: F2/T-004.)
- **`source`:** `say` grava `source: "cli"`; o hook `UserPromptSubmit` grava `source: "hook"`; mensagem legada sem `source` continua válida e não triada. (Entrega: F2/T-001, F2/T-002.)
- **Formatos dos eventos:** `decided` tem `message` (id) e `message_sha256` no topo; `approved` tem `message: {id, sha256}` aninhado (sem `message_sha256` no topo). Com `store_messages: true`, o texto vai em `text`; com `false` (default de `init`), não vai.
- **Limite honesto:** o CLI não prova criptograficamente que um humano digitou o texto passado a `say --text`. A garantia é procedural: HARD-GATE do agente operador + id single-use + `source`/sessão/timestamp gravados. O documento e a skill nunca chamam isso de "unforgeable".

- **`advance --message`:** o sim libera um passo de um cartão, qualquer que seja a política. O passo sai só do estado (o merge exige os checks verdes lidos no mesmo comando); `--step` nomeia o passo a que o operador disse sim e o runner recusa se o estado agora pede outro; leitura, passo e eventos correm sob o lock do workstream; o evento `advanced` guarda `message: {id, sha256}`; se o passo falha, nada é gravado e a mensagem continua usável.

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

## Iniciar a próxima leva

Chegar uma demanda nova não abre nem fecha leva. A ordem do `start` é: tabela, sim, id da mensagem, `batch open`, `approve --message <id>`, `atomic-skills:batch`. Se o runner recusa o `approve`, nenhum cartão roda, a leva fica aberta, a mensagem continua usável e o `start` retoma dali. A última aprovação substitui a anterior, então ela nomeia todos os perfis da leva.

## Responder pull requests (`pr`)

O fluxo lê os cartões de `status --json`, porque uma mensagem capturada ou outro cartão pode esconder o pull request no `next`. `no_pr`, `ci_green` e `integrated` pedem um sim e rodam `workstream advance <item> --message <id> --step <passo>`; `merged` faz `git fetch` e depois limpa; `ci_pending` e `ci_failed` não pedem nada; `closed` e `unknown` só mostram os fatos e as escolhas.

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

O primeiro token opcional de `/atomic-skills:workstream` é um dos onze: `init`, `status`, `decide`, `triage`, `add`, `edit`, `policy`, `start`, `pr`, `wait-ci`, `close`. Ausente = painel + fila do operador. `approve` não é fluxo e não é aceito; token desconhecido mostra a ajuda e pergunta, nunca adivinha. `status`/ausente só mostra; `decide` mostra e espera a resposta explícita, captura via id do hook ou `say` e chama `decide` com id novo; `triage` mostra e propõe destinos por id, confirma e chama `triage` em lote (e `add` se virar item); `add` adiciona demanda com `--next` por padrão quando há leva aberta (ou na leva atual só a pedido explícito, com aviso); `init` cria o workstream depois da confirmação; `start` mostra a tabela, colhe o sim, abre a leva, aprova a rota e roda o `/batch`; `pr` responde cada pull request com um sim por passo; `close` marca `done`/`drop` e fecha o workstream só a pedido explícito, mostrando a recusa do runner.

## Design histórico × código atual

`docs/design/delegate-workstream.md` (versão 3, 29/11/2026) é histórico onde diverge do código atual. Divergências verificadas em 2026-12-24:

- não existe o tipo de item `check` (`ITEM_TYPES` em `ws_items.py:15-51` tem `card`, `decision`, `wait`, `operator_task` e `inbox`);
- não existe `--allow-public`: `init` grava `policy.store_messages: False` (`ws_cli.py:106-112`) e o texto de mensagem não entra em evento por default; com `store_messages: true` (só editável em F5), entra em `text`;
- não existe o evento `item_changed` (`grep -n 'item_changed' ws_*.py` não devolve nada; `fold_events` em `ws_items.py:81-95` só lê `workstream_created` e `item_created`);
- `status` sem argumento não lista workstreams: resolve um workstream (explícito/env/único aberto) e recusa com vários (`ws_cli.py:59-74`); a listagem chega em F1 com `workstream list`;
- a entrada de demanda era só por hook; `workstream say` e o contrato single-use chegam em F2.

O restante do desenho original (event store na pasta do workstream, só o runner escreve, um arquivo por evento, lock, estados derivados, `next`, `approve` por mensagem, hooks e leva) segue valendo e é a base sobre a qual este documento constrói.

# Workstream: orquestração em código no `delegate`

Versão 3, de 29/11/2026. Mudou em relação à versão 2: o estado volta para o repositório do projeto, numa pasta, e todos os nomes (pastas, comandos, tipos, estados, eventos) ficam em inglês. A revisão da versão 1 está em `delegate-frente.revisao.md`. Não commitado; vai em PR próprio depois do PR 86. Nada foi prototipado.

"Frente" passa a se chamar `workstream` no código.

## O problema

O agente que orquestra uma frente longa se perde. O trabalho ramifica (achado de revisão, relato de outra sessão, decisão pendente, espera por terceiro, pedido novo do operador) e parte das ramificações some. Depois de compactar a conversa, ele não sabe o que estava em andamento nem o que retomar.

| # | Falha observada em 29/11/2026 | Onde |
|---|---|---|
| P1 | Pendência solta na prosa, sem dono nem estado (auditoria achou 34) | frente da Laís |
| P2 | Estado perdido depois de compactar | frente da Laís |
| P3 | Pergunta de sim ou não a cada passo pequeno | frente da Laís |
| P4 | Espera parada pelo CI | frente da Laís |
| P5 | Status só sob pedido, montado relendo documentos | frente da Laís |
| P6 | Ramificação que não é cartão some: relato de outra sessão, achados médios abertos, pergunta sem resposta | sessão do PR 86 |
| P7 | Veredito sem gravar até alguém lembrar | sessão do PR 86 |
| P8 | Quatro frentes na mesma sessão, sem registro de qual estava em foco | sessão do PR 86 |

## Princípio

A orquestração não é prosa nem instrução para o modelo.

1. O estado é calculado de um registro de eventos e de fatos (git, log do runner, `gh`). Nada é marcado à mão.
2. As regras moram em código: o runner calcula o próximo passo e recusa o passo errado.
3. O agente consulta e executa. Não decide a ordem, não lembra o estado e não monta o status.
4. O que entra de fora (mensagem do operador ou de outra sessão) é capturado por hook, não pelo agente. Ao modelo sobra só julgar: esta mensagem traz demanda, e qual é o destino dela.

## Onde o estado mora

Numa pasta do repositório do projeto, no worktree "casa" do workstream:

```
.atomic-skills/workstreams/<id>/
  events/<timestamp>-<event-id>.json   um arquivo por evento
  cards/<item>.md                      o cartão de cada item
  cards/<item>.review.md               o cartão de revisão
  STATUS.md                            painel gerado; nunca editado à mão
```

- **Casa.** `workstream init` registra o worktree e o ramo que guardam a pasta. O runner sempre lê e escreve no caminho da casa, de onde quer que o comando seja chamado. Assim todo worktree do repositório vê o mesmo estado.
- **Só o runner escreve.** Cada comando que muda o estado grava um arquivo de evento e faz o commit no ramo da casa. Os worktrees dos cartões nunca tocam essa pasta, então os PRs dos cartões não levam ruído nem conflitam.
- **Um arquivo por evento.** Duas máquinas nunca editam o mesmo arquivo; juntar é somar arquivos.
- **Sem arquivo de definição editável.** A lista de itens é calculada dos eventos (`item_created`, `item_changed`, `triaged`, `decided`, `approved`). Um arquivo de evento ilegível é pulado e avisado no `status`.
- **Push.** Segue a política do workstream (`push: always | manual`). Falha de rede nunca bloqueia comando; o `status` mostra "not pushed".
- **Repositório público.** O runner recusa gravar a frase do operador e os cartões sem a opção explícita `--allow-public`. Sem ela, o evento guarda só a referência à mensagem local.

Fica local, em `~/.atomic-skills/delegate/workstreams/<repo>/<id>/`, só o que é fato de máquina:

- `inbox.jsonl`: as mensagens capturadas pelo hook, antes da triagem;
- os eventos de execução (`run_started`, `step_done`, `run_ended`), que mudam a cada passo e valem só para a máquina onde o processo roda. Ao fim de cada `pipeline`, o runner grava na pasta do repositório um evento com o desfecho.

O que isso dá: retomar em outra máquina, ler o painel no GitHub e ter o histórico do workstream no git. O custo é um commit por mudança de estado no ramo da casa.

## Itens

Tudo o que o workstream precisa fazer é um item. Não existe pendência fora da lista.

| Tipo | O que é | Quem age |
|---|---|---|
| `inbox` | mensagem ou ponta recém-chegada, ainda sem destino | agente (triar) |
| `card` | trabalho para um executor | agente e runner |
| `decision` | pergunta ao operador, com opções e recomendação; pode ser `every_round` (gasto) | operador |
| `operator_task` | algo que só o operador faz e não é pergunta | operador |
| `wait` | terceiro, data ou condição (cota de um revisor, outra equipe, workstream estacionado) | ninguém, até a condição |
| `check` | comando que precisa passar; o runner roda e grava o código de saída | runner |

Campos comuns: `id`, `type`, `title`, `origin` (o item, a mensagem ou a ponta que gerou este), `deps`. O campo `origin` forma a árvore das ramificações.

Campos do `card`: `role`, `route`, `gate`, `review_card`, `extra_reviews`, `branch`, `worktree`, `files` (padrões de caminho) e, quando existir, `milestone_card` (o cartão correspondente no `marcos.json`).

## Estado derivado do `card`

Vale o primeiro que casar, de cima para baixo.

| Estado | Fato | Ação no `next` |
|---|---|---|
| `clean` | integrado, sem worktree nem ramo local | nenhuma |
| `integrated` | mesma função do `progress` (assunto do merge), em módulo comum | remover worktree |
| `ci` (fatia 3) | PR aberto, lido do `gh`; sem `gh`, `unknown` | mesclar, corrigir ou esperar |
| desfecho do `pipeline` | evento `run_ended`: `clean`, `gate_failed`, `review_pending`, `open_majors`, `executor_failed`, `no_changes`, `paused` | uma ação por desfecho |
| `interrupted` | `run_started` sem `run_ended` e sem processo vivo | retomar, nunca relançar |
| `running` | `run_started` com processo vivo, ou vaga ativa | nenhuma |
| `written` | o arquivo do cartão existe | lançar, se a rota estiver aprovada |
| `draft` | nada disso | escrever o cartão |

Para isso o `pipeline` passa a gravar três eventos: `run_started` antes do primeiro passo (máquina, PID, sessão, worktree), `step_done` a cada passo e `run_ended` com o desfecho. Hoje ele só grava no fim, e um runner morto não deixa rastro.

## Entrada por hook

A demanda que nasce na conversa deixa de depender de o agente lembrar.

- **`UserPromptSubmit`** grava cada mensagem (id, hora, sessão, texto) no `inbox.jsonl` local e devolve uma linha com o que está sem destino. Pela documentação, o hook também dispara para mensagem de outra sessão.
- **`Stop`** lê só fatos locais. Se há mensagem sem destino ou ponta nova, bloqueia o fim do turno uma vez e devolve a lista.
- **`SessionStart`** injeta o `status` resumido e o `next`. Pela documentação, dispara também depois de compactar.

`workstream triage` aceita vários ids de uma vez, com três destinos: vira item, sem demanda, outro workstream. `approve` e `decide` recebem o id da mensagem capturada, e o runner copia a frase do operador de lá. O agente não digita a frase.

## Pontas soltas (`loose ends`)

Não existe comando de sincronização. As pontas são calculadas em todo `status` e `next`, cada uma com chave estável para não duplicar:

- execução sem veredito (id e hora);
- `review_pending` e `interrupted`;
- achado médio ou grave que sobrou (id da tarefa e do achado). Para isso o `pipeline` passa a gravar a lista dos achados que ficaram, e o veredito de `record` passa a levar `repo`;
- arquivos alterados fora dos padrões declarados em `files`;
- ramo ou worktree sem item, só entre os que o runner criou para o workstream.

Uma ponta fecha quando a triagem grava o destino da chave.

## Comandos

```
workstream init <id> --goal ... --done-when ... [--home <worktree>]
workstream add <type> ...
workstream triage <ids...> --becomes <type> | --no-demand | --other-workstream <id>
workstream decide <decision> --answer ... --message <id>
workstream approve --route ... --message <id>        (fatia 2)
workstream advance <item>                            (fatia 3)
workstream status [--json]
workstream next [--json]
workstream close                                     recusa com item aberto
```

`workstream next` devolve uma ação para o agente, com o comando pronto, e duas listas: o que pode rodar em paralelo e o que espera o operador. Ordem fixa:

1. ponta solta;
2. `inbox` sem destino;
3. item em andamento que pode avançar;
4. `card` pronto para começar (dependências cumpridas, sem colisão de `files` com item ainda não integrado, vaga e cota livres, abaixo de `max_parallel`);
5. lote de `decision` abertas, impresso de uma vez.

`pipeline --workstream <id> --item <item>` tira do workstream o cartão, a rota, o gate e o worktree, cria o worktree quando falta e grava os eventos.

O workstream da sessão é ligado pelo hook, com o id da sessão. `status` sem argumento lista os workstreams do repositório e marca o da sessão. Estacionar um workstream é criar um item `wait`. Todo comando que muda o estado regenera o `STATUS.md`.

## O que o código recusa

| Tentativa | Fatia |
|---|---|
| Rodar item que não está no workstream, ou com dependência aberta | 1 |
| Lançar de novo um item `interrupted` ou `running` | 1 |
| Fechar o workstream com item aberto | 1 |
| Terminar o turno com mensagem sem destino (uma vez por turno) | 1 |
| Gravar frase do operador em repositório público sem `--allow-public` | 1 |
| Rodar com perfil fora da rota aprovada | 2 |
| Rodar item cujos `files` colidem com outro não integrado; passar de `max_parallel` | 3 |
| `pipeline` sem `--workstream` em sessão ligada a um workstream (outras sessões só recebem aviso) | 3 |

## Política e aprovação

O que o agente faz sozinho e o que pede ao operador fica em dados no workstream, e o `next` marca cada ação com quem age:

```json
"policy": {
  "max_parallel": 2,
  "push": "always",
  "agent_does": ["merge_on_green_ci", "remove_integrated_worktree", "fix_round"],
  "operator_decides": ["route", "decision", "spend"]
}
```

A rota é aprovada uma vez por workstream. A regra "antes de cada leva" não é texto do operador: o instalador a escreve no CLAUDE.md global a partir de `src/global-instructions/pt.md` e `en.md`, e ela se repete na skill. Os três textos mudam na mesma fatia do `approve`. O `approve` também diz se cobre o `claude-review`, que hoje pede um sim próprio.

## CI verde

Não está resolvido. Quando só resta esperar o CI, o `next` manda encerrar o turno, e o app não acorda a sessão quando o CI passa. O merge acontece na próxima mensagem ou no próximo início de sessão. Saída a testar na fatia 3: um hook assíncrono que espera o CI e acorda a sessão (`asyncRewake`, segundo a documentação; não conferido no app).

## Relação com o `progress`

Um `card` pode apontar para um cartão do `marcos.json` (`milestone_card`). Quando aponta, as dependências são lidas de lá e não se repetem. `integrated` usa a mesma função nos dois. O workstream guarda só o que o portfólio não tem.

## Como cada falha é tratada

| Falha | Mecanismo | Situação |
|---|---|---|
| P1 | todo item no workstream; mensagem capturada por hook; `close` recusa | resolve |
| P2 | estado calculado e versionado; `SessionStart`; estado `interrupted` | resolve |
| P3 | `policy` em dados; rota por workstream; textos do pacote mudam | resolve na fatia 2 |
| P4 | `next` oferece outro cartão enquanto houver | em parte; CI verde em aberto |
| P5 | `status` calculado, injetado no início; `STATUS.md` no repositório | resolve |
| P6 | `inbox` por hook; achados gravados; tipos `wait` e `operator_task` | resolve; achados na fatia 2 |
| P7 | ponta "execução sem veredito" | resolve |
| P8 | workstream ligado à sessão | resolve |

## Fatias

1. **Não se perder.** Pasta de eventos no repositório e definição calculada; `init`, `add`, `triage`, `decide`, `status`, `next`, `close`; tipos `inbox`, `card`, `decision`, `wait`, `operator_task`; eventos do `pipeline` e estado `interrupted`; pontas do log local; `STATUS.md`; os três hooks num script só, ligados pelo `.claude/settings.json` do projeto piloto. Sem `gh` e sem instalador.
2. **Aprovação e achados.** `approve` por mensagem, recusa de rota, textos do pacote, achados no registro.
3. **PR e CI.** `gh`, `advance`, colisão de `files`, `max_parallel`, vigia do CI.
4. **Instalador.** Hooks com paridade de desinstalação; generaliza a posse de hooks, que hoje é presa ao `version-check.sh`.
5. **`progress`.** Ligação com o `marcos.json` e função comum de `integrated`.

## Não conferido

- O comportamento dos hooks no app desktop: se `UserPromptSubmit` distingue operador de outra sessão, `asyncRewake`, e o id da sessão disponível aos comandos.
- As citações da documentação de hooks vieram por resumo automático; pedem leitura direta antes de virar código.
- Hooks no Codex, no OpenCode e no Antigravity. Sem eles, a única saída é a recusa do `pipeline` imprimir o `next`.
- O commit automático no ramo da casa quando o worktree da casa tem alterações de outra coisa em andamento. O runner precisa commitar só a pasta do workstream.

## Riscos

- **Burocracia que o agente contorna.** É o maior. A triagem é em lote, `--no-demand` aceita vários ids e as pontas têm escopo cortado. Contornar não corrompe o estado, porque ele é calculado.
- **Ruído no histórico da casa.** Um commit por mudança de estado. Se incomodar, a casa pode ser um ramo só do workstream.
- **Aprovação forjável.** Com a mensagem capturada pelo hook, forjar exige escrever no `inbox.jsonl`, o que fica visível. Continua auditável, não inviolável.
- **Hook global.** Roda em toda sessão; qualquer erro sai em silêncio, e o `Stop` nunca toca a rede. Outro `Stop` do projeto soma no mesmo teto de continuações.
- **Portão de qualidade.** A tabela de estados e a ordem do `next` nascem como dados, em módulos novos, sem copiar as funções de identidade do repositório pela terceira vez.

## Nota histórica (2026-12-24)

Este documento é o desenho original do workstream e é histórico onde diverge do código atual: não existem o tipo `check`, a opção `--allow-public` nem o evento `item_changed`; `status` sem argumento não lista workstreams; a entrada de demanda era só por hook. O papel do agente operador (`/atomic-skills:workstream`), o contrato single-use de `decide`/`approve`, o vínculo fixo `home` + `branch`, `list`/`inbox`/`say` e a fronteira com `/batch` estão em `docs/design/delegate-workstream-operator.md`.

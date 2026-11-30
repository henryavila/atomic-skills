# Revisão de `delegate-frente.md`

Revisão de 29/11/2026. Não alterei o desenho nem código. Cada ponto diz de onde veio:

- **[código]**: li no worktree `delegate-muse-review`, com `arquivo:linha`.
- **[medido]**: rodei um comando de leitura nesta máquina.
- **[doc]**: li hoje em `code.claude.com/docs/en/hooks`. A página veio por um resumo automático, em três partes; as citações merecem uma conferência direta antes de virar código.
- **[julgamento]**: opinião minha, sem prova.

## Veredito

O desenho acerta no princípio (estado calculado dos fatos, regra em código, o agente só consulta) e a lista de itens com `origem` é o que faltava ao painel feito à mão. Como está, porém, ele não cumpre a exigência dura em três pontos e erra em dois fatos. Os três pontos: metade dos estados da tabela "Estado derivado" não tem fato por trás, porque o `pipeline` só grava ao terminar; a demanda que nasce na conversa continua dependendo de o agente lembrar; e quando tudo espera o CI verde, nada acorda a sessão, então a frente para. Os dois fatos: a frase "antes de cada leva" do CLAUDE.md global não é do operador, é um bloco que o instalador escreve; e o ramo `atomic/frentes` com push publicaria frases do operador e cartões num repositório que é público. O armazenamento em ramo é a parte mais cara e a menos necessária para o problema relatado: nenhuma das falhas P1 a P8 envolve duas máquinas. Recomendo aprovar o desenho com as mudanças da seção 4 e começar por uma fatia bem menor (seção 5): registro local de eventos, `status` e `next`, e três hooks. Os três hooks podem ser código porque a documentação confirma o que o desenho deixou "a confirmar".

## 1. O desenho resolve P1 a P8?

| Falha | Resolve? | Por quê |
|---|---|---|
| P1 pendência na prosa | Em parte | Resolve para o que entra como item. O que nunca vira item continua na prosa, e o `close` só recusa o que existe na lista. Depende do achado 4. |
| P2 estado perdido ao compactar | Sim, com correção | O `SessionStart` dispara depois de compactar **[doc]**. Mas o estado de um `pipeline` em andamento ou morto não é recuperável hoje (achado 1). |
| P3 pergunta demais | Em parte | A política em dados funciona porque o `next` diz, na hora da ação, quem age. Só que o texto que manda perguntar a cada leva está em três lugares do pacote (achado 8), e o desenho só prevê mudar um, pelo caminho errado. |
| P4 espera parada | Desloca | O `next` oferece outro cartão enquanto houver. Quando só resta esperar o CI, ele manda encerrar o turno, e o app não acorda a sessão com o CI verde. O merge fica esperando o operador falar (achado 3). |
| P5 status sob pedido | Sim | `status` calculado e injetado no início da sessão. Perde-se uma coisa: o painel commitado era legível no GitHub, e o novo só existe para quem roda o comando. |
| P6 ramificação some | Em parte | Achado de revisão: o log não guarda o texto dos achados médios (achado 6). Relato de outra sessão: passa pelo `UserPromptSubmit` **[doc]**, e o desenho não usa isso. Pergunta sem resposta: coberta por `decisao`. Espera por terceiro com data (Codex em 02/12, Design): não há tipo de item para isso (achado 9). |
| P7 veredito esquecido | Sim, mas é mais simples | O `pipeline` já grava o veredito sozinho (`pipeline_review.py:323-327`). O buraco é só o `run` avulso (`delegate.md:174`). Um aviso calculado do log já resolve, sem `sync`. **[medido]**: 471 de 1.468 ids de execução no `runs.jsonl` desta máquina não têm veredito (inclui histórico antigo). |
| P8 várias frentes | Em parte | O foco gravado na frente é global. Duas sessões no mesmo repositório, cada uma numa frente, disputam o mesmo campo (achado 10). |

Ramificações reais do painel da Laís que o desenho não representa **[julgamento, lendo `painel.md`]**:

- **Segunda revisão avulsa por cartão** (`painel.md:16`: o Sonnet roda à parte com `run --profile claude-review`). Um item `cartao` tem um `pipeline`; a revisão extra não tem lugar, e é ela que produz veredito esquecido.
- **Espera fora do orquestrador** (`painel.md:47-54`): Codex em data marcada, Design, entregas do operador. Não é decisão nem cartão.
- **Tarefa do operador que não é pergunta** (`painel.md:41`: trocar o comando do daemon depois do deploy).
- **Achados menores juntados num cartão só no fim da leva** (`painel.md:141`, P16). O `sync` cria uma `entrada` por achado, e cada uma pede uma triagem.
- **Ordem por arquivo até o merge, não só enquanto roda** (`painel.md:133` e `:140`: o R4 espera o merge do L9-2; a P15 roda depois do R4). O desenho só recusa colisão com item `rodando`.

## 2. Achados

### Graves

**1. Metade dos estados de cartão não tem fato por trás.** [código]
O `pipeline` grava uma vez, no fim: o veredito e o registro `kind: pipeline` (`pipeline_review.py:302-328`). Durante a execução, o único rastro é o arquivo de vaga, que existe só enquanto um executor ou revisor está vivo (`local_run.py:49-72`). O gate roda sem vaga e sem registro (`fix_round.py:29-49`). Entre um passo e outro não há nada. Consequências:

- `gate`, `revisado` e `corrigindo` não são deriváveis enquanto acontecem.
- Se o runner morre (SIGKILL, Mac dormindo, sessão fechada), não sobra registro de `pipeline`. O `record_lost_runner` grava só a execução perdida (`slots.py:103-131`). O estado calculado volta para `aprovado`, e o `next` mandaria lançar de novo o mesmo cartão sobre um worktree com commits.
- A tabela só tem o caminho feliz. Faltam os desfechos que o runner já produz e que pedem ações diferentes: `gate_failed`, `review_pending` (com arquivo próprio, `pipeline.py:330-351`), `open_majors`, `executor_failed`, `no_changes`, `paused`, e execução parada com nota de retomada (`--resume`).

O desenho diz que o runner "escreve esses eventos sozinho ao fim de `pipeline`, `run` e `record`". Ao fim não basta. Correção: evento `inicio` antes do primeiro passo (com máquina, PID e worktree), um evento por passo concluído, e evento `fim` com o desfecho. `inicio` sem `fim` e sem processo vivo vira o estado `interrompido`, cuja ação é retomar, nunca relançar.

**2. O ramo `atomic/frentes` com push é o item mais caro e o mais arriscado, e o problema relatado não pede duas máquinas.** [código, medido, julgamento]

- **Exposição.** `eventos.jsonl` leva a frase do operador, as respostas de decisão e os cartões. **[medido]** `henryavila/atomic-skills` é público (`gh repo view`). Um push automático publica esse conteúdo. O desenho trata a lista do `UserPromptSubmit` como local "por privacidade" e esquece que a frase da aprovação vai para o ramo.
- **Conflito indefinido.** Duas máquinas acrescentando ao mesmo `eventos.jsonl` ou mudando o mesmo `frente.json` divergem, e o push da segunda é rejeitado. O desenho admite que falta definir isso. Com arquivo único, a união não é automática.
- **Rede no caminho de cada comando.** Push a cada evento põe latência, credencial e falta de rede dentro de `add`, `triar` e `pipeline`.
- **É um ramo.** Aparece em `git branch`, pode ser apagado por limpeza de ramos (a D13 do painel apagou 19), e o próprio `sync` teria de se excluir da regra "ramo sem item". Um ramo chamado `atomic` impede criar `atomic/frentes`.
- **Parte dos fatos é local de qualquer jeito.** Worktree e vaga só existem numa máquina. Na outra, `rodando` e `limpo` saem errados mesmo com o ramo replicado.
- **Cada acréscimo regrava o blob inteiro** do `eventos.jsonl`.

"Visível em todos os worktrees" não exige git: `repo_identity` devolve o mesmo nome do checkout principal e de todo worktree (`core.py:112-135`), e o runner já guarda log, cartões e pendências por projeto em `~/.atomic-skills/delegate/`. A alternativa está na mudança 4.1.

**3. Com tudo esperando o CI verde, a frente para, e o hook `Stop` como proposto atrasa todo turno.** [doc, julgamento]
O `next` manda encerrar o turno "com motivo". O app acorda a sessão quando o CI falha, não quando passa. O merge com CI verde, que a política dá ao agente, fica sem quem o faça. O repositório piloto não tem auto-merge do GitHub (memória `merge-automatico-de-pr.md` do sda2: plano grátis, sem proteção de branch). Saídas possíveis, nenhuma testada:

- hook assíncrono com `asyncRewake`: a documentação diz que um hook desses que sai com código 2 "acorda o Claude na hora, mesmo com a sessão ociosa" **[doc]**. Um `frente vigia` que espera o `gh pr checks` e sai com 2 fecharia o buraco em código. Falta confirmar no app desktop e o limite de tempo.
- um comando em segundo plano (`gh pr checks <n> --watch`), que a mesma memória registra como usado em 22/11. Conflita com a restrição "sem laço de espera no app"; o operador precisa dizer se vale.
- aceitar que o merge acontece no próximo início de sessão ou mensagem, e dizer isso no desenho em vez de marcar P4 como resolvida.

Sobre o `Stop`: rodar `frente sync` com `gh` a cada fim de turno põe chamadas de rede em todos os turnos. O `Stop` deve ler só fatos locais.

**4. "Demanda que nasce na conversa" continua sendo o agente lembrar, e dá para trocar por código.** [doc]
O desenho deixa o hook como "opção a avaliar" e duvida que mensagem de outra sessão passe por ele. A documentação responde:

- `UserPromptSubmit` recebe `prompt`, `session_id` e `cwd`, e dispara também para "uma mensagem que outra sessão manda", para subagente em segundo plano que responde e para tarefa agendada.
- O hook `Stop` recebe `stop_hook_active` e pode devolver texto ao agente por `decision: "block"` com `reason`, ou por `hookSpecificOutput.additionalContext`. Há um teto de 8 continuações seguidas.
- `Stop` não dispara quando o operador interrompe o turno.

Com isso o ciclo fecha sem prosa (mudança 4.3). O que não dá para tirar do modelo é o julgamento "esta mensagem traz demanda?". O mínimo aceitável: o código obriga a classificar e guarda a classificação; o modelo só classifica.

**5. O `sync` vai inundar a frente de entradas.** [medido]
"Worktree ou ramo que não pertence a nenhum item" vale para o repositório inteiro. O sda2 tem 38 worktrees e 169 ramos locais; quase todos são de outras sessões, e alguns não podem ser tocados. Cada um viraria uma `entrada` com triagem obrigatória. O agente contorna no primeiro dia. Além disso, criar item a cada `sync` pede uma chave estável para não duplicar, e o desenho não define nenhuma.

**6. O log não guarda o que o `sync` precisa para "achado médio aberto".** [código]
O registro do `pipeline` leva só contagens em `findings` (`pipeline_review.py:259-270`). `open_majors` com id e local só existe quando houve rodada de correção (`:278-282`). A lista dos médios e menores que sobraram é calculada (`review_summary.py:147-148`, campo `left`, `:159-160`) e usada só no resumo em texto; não entra no registro. O texto fica em `<out>/<ID>.summary.md`, local da máquina. Há ainda um problema de atribuição: o veredito gravado por `record` não leva `repo` nem `milestone` (`records.py:12-19`; `append` só carimba `run` e `pipeline`, `core.py:142-149`), e o id de tarefa não é único entre projetos.

**7. `integrado` por alcance de commit quebra com squash, e o `progress` deriva o mesmo fato de outro jeito.** [código, medido]
O `progress` marca `integrated` pelo assunto do merge (`progress.py:654-667`), justamente porque alcance não sobrevive a squash nem a rebase. **[medido]** O atomic-skills aceita squash e rebase; o sda2 usa commit de merge (`git log origin/v5`), então lá o alcance funciona. Dois cálculos para o mesmo fato vão discordar, e o painel dirá uma coisa e a porcentagem outra.

### Médios

**8. A frase "antes de cada leva" é do instalador, não do operador.** [código, medido]
Ela vem de `src/global-instructions/pt.md:6` (e `en.md:6`), escrita pelo efeito `textBlock`. **[medido]** O `~/.claude/CLAUDE.md` tem os marcadores `atomic-skills:delegate`. Editar à mão dentro do bloco é o caso que o instalador trata como destino alterado. A mesma regra está na skill: a Iron Law e o HARD-GATE (`delegate.md:12-19`) e "a new batch ... needs a new yes" (`delegate.md:109`). O `approve` por frente só vale se os três textos mudarem na mesma fatia. Fora isso, `--allow-claude-review` pede um sim próprio por tarefa ou leva (`delegate.py:246` e `:287`), e o painel usa o `claude-review` em todo cartão: a rota aprovada precisa dizer se cobre isso.

**9. Faltam campos e tipos de item.** [código, julgamento]
`pipeline --frente` precisa tirar da frente o papel, a rota, o gate, o cartão de revisão, o worktree e o ramo, e nenhum deles está nos "campos comuns". Faltam os tipos da seção 1: espera externa com data ou condição, e tarefa do operador. O nome `limpeza` colide com o uso do piloto, onde "limpeza" é o cartão dos achados menores.

**10. Foco global não serve para várias sessões.** [doc, julgamento]
P8 foi uma sessão com quatro frentes, e o sda2 tem várias sessões no mesmo repositório. O foco tem de ser por sessão. O `SessionStart` pode gravar o `session_id` em `CLAUDE_ENV_FILE`, e todo comando do Bash da sessão passa a enxergá-lo **[doc]**. Não confirmei no app desktop.

**11. Registrar mais hooks custa mais do que "uma reversão".** [código]
O hook atual ocupa `src/runtime-layers/auto-update.js` (350 linhas) e `auto-update-drop-revert.js` (328). A prova de posse é uma expressão presa ao nome `version-check.sh` (`auto-update.js:45-46`), e a conciliação remove entradas antigas do Atomic Skills antes do `jsonMerge` (`:160-207`). Só Claude Code e Grok têm a capacidade declarada (`src/config.js:125-131`). Três eventos novos pedem generalizar posse e conciliação, mais os testes de ida e volta. O hook é global: roda em toda sessão de todo projeto, então precisa sair em milissegundos quando não há frente e nunca quebrar o início (o `version-check.sh` segue essa regra). **[medido]** O sda2 já tem um `Stop` próprio de qualidade com 180 s de limite; os bloqueios dos dois somam no mesmo teto de 8.

**12. Dois mapas com dependências duplicadas.** [código]
O `marcos.json` já tem cartões com `id`, `deps` e `size` (`progress.py:31-33`) e já calcula `ready`, `blocked`, `running` e `integrated` (`:654-678`). O item `cartao` repete `id` e `deps`. Proposta na mudança 4.8.

**13. A recusa "`pipeline` sem `--frente` em repositório com frente em foco" atinge quem não é da frente.** [julgamento]
Outra sessão, no mesmo repositório, em outro assunto, seria recusada ou criaria `entrada` na frente alheia a cada execução. A recusa deve valer só para a sessão ligada à frente.

**14. `frente.json` inválido trava tudo.** [julgamento]
"Recusada na leitura" deixa todos os comandos recusando, inclusive o `pipeline`. Se a definição for calculada do registro de eventos, não existe arquivo para editar à mão, e uma linha truncada é pulada, como a leitura do log já faz (`records.py:30-33`).

**15. `arquivos` é declaração do agente, sem conferência.** [código]
O registro guarda só a contagem `files_changed` (`local_run.py:272`). O runner pode comparar o diff real com os padrões declarados ao fim de cada execução e abrir uma ponta quando divergir.

**16. Tetos do portão de qualidade.** [código]
`docs/quality.md`: 800 linhas por arquivo, 80 por função, complexidade 15, 5 parâmetros, 80% de cobertura por arquivo, duplicação zero. O `next` com cinco níveis de ordem e a tabela de estados têm de nascer como tabelas de dados, em módulos novos. `repo_from_url`, `common_dir_path` e `repo_identity` já existem duas vezes (`core.py:62-135` e `progress.py:193-256`); a frente não pode criar a terceira cópia. A skill diz hoje "No plan, no phases, no state machine, no dashboard" (`delegate.md:207`): o texto muda junto.

### Menores

- **Sem `gh`:** os estados que dependem dele devem sair como "não sei" com o motivo, nunca recusar nem travar o `next`. Resposta do `gh` em cache curto.
- **Cartões fora de `~/.atomic-skills/delegate/cards/`:** a política de acesso dá leitura dessa pasta aos executores (`access.py:359`). Cartão guardado em objeto do git tem de ser copiado para arquivo antes de cada execução.
- **Outros agentes:** a memória `reference-installer-hooks-cross-ide.md` registra hooks do Codex em `.codex/hooks.json`. Não confirmei o suporte atual; se existir, a linha no `AGENTS.md` deixa de ser a única saída para o Codex.

## 3. Onde ainda há prosa ou memória do agente

| Ponto do desenho | O que depende do agente | Troca por código |
|---|---|---|
| Demanda na conversa | lembrar de `frente add entrada` | hooks `UserPromptSubmit` e `Stop` (mudança 4.3) |
| Linha no `AGENTS.md` | lembrar de rodar `next` | não dá sem hook no agente; mínimo: a recusa do `pipeline` imprime o `next`, de modo que o primeiro comando errado devolve o caminho |
| `--frase` em `approve` e `decide` | digitar a frase do operador | o runner copia a frase da mensagem capturada; o agente passa só o id da mensagem |
| `frente sync` | lembrar de rodar | não existir como comando: pontas calculadas em todo `status` e `next` |
| `foco` e `estaciona` | lembrar de trocar | ligação por sessão gravada pelo hook; frente parada vira item de espera |
| `arquivos` do item | declarar certo | conferência depois da execução (achado 15) |
| Criar o worktree (`delegate.md:111`) | seguir a prosa | `pipeline --frente` cria o worktree a partir do ramo de integração e roda o comando de preparo que a frente declara |
| Merge com CI verde, limpeza | fazer na hora certa | `frente avanca <item>` executa a ação conferindo o fato antes; fazer à mão não corrompe nada, porque o estado é calculado |
| Encerrar o turno "com motivo" | voltar depois | achado 3; sem solução confirmada |
| Triagem de cada entrada | julgar o destino | não dá: é julgamento. Mínimo: destino obrigatório, triagem em lote, e o `Stop` não deixa o turno acabar com mensagem sem destino |
| Escrever o cartão | conteúdo | não dá e não precisa: é criação, não orquestração |

## 4. Mudanças concretas no desenho

1. **Armazenamento.** A verdade é um registro local de eventos, só de acréscimo, em `~/.atomic-skills/delegate/frentes/<repo>/<frente>/`, com trava de arquivo (o runner já usa `fcntl`). Cada evento tem id único, hora, máquina e sessão. A definição da frente é calculada dos eventos; não há `frente.json` editável. A replicação é opcional e posterior: uma referência fora de `refs/heads` (por exemplo `refs/atomic-skills/frentes`), com um arquivo por evento, de modo que juntar duas máquinas é a união das árvores e nunca conflita. Falha de rede nunca bloqueia comando; o `status` mostra "não replicado". Em repositório público a replicação é recusada sem uma opção explícita.
2. **Eventos do `pipeline`.** `inicio`, um por passo, `fim`. Estado `interrompido`. A tabela de estados ganha todos os desfechos do runner, cada um com sua ação no `next`.
3. **Caixa de entrada por hook.** O `UserPromptSubmit` grava cada mensagem (id, hora, sessão, texto) num arquivo local e devolve uma linha de contexto com o que está sem destino. O `Stop` bloqueia uma vez quando há mensagem sem destino ou ponta local, respeitando `stop_hook_active`. `frente triar` aceita vários ids e três destinos: vira item, sem demanda, outra frente. `approve` e `decide` trocam `--frase` por `--mensagem <id>`.
4. **Pontas calculadas, não criadas.** Sem comando `sync`. Cada ponta tem chave estável (execução sem veredito: id e hora; achado: id da tarefa e do achado). A triagem grava o destino da chave. Ramos e worktrees: só os que o runner criou para itens da frente.
5. **Achados no registro.** O `pipeline` grava a lista `left` (gravidade, id, local, uma linha). O veredito de `record` passa a levar `repo`. Triagem em lote para o cartão de limpeza.
6. **Tipos de item.** Ficam `entrada`, `cartao`, `decisao` (com a marca "a cada rodada", que absorve `gasto`), `espera` (terceiro, data ou condição; absorve `estaciona`), `tarefa_operador` e `conferencia`. Sai `limpeza`: remover worktree é o último estado do cartão. `cartao` ganha papel, rota, gate, cartão de revisão, ramo, worktree e revisões extras.
7. **Colisão de `arquivos`** vale contra todo item ainda não integrado, não só contra o que está rodando.
8. **`progress`.** Um `cartao` pode apontar para um cartão do `marcos.json` (`marco` e `card`). Quando aponta, as dependências são lidas de lá por `git show` e não se repetem. `integrado` usa a mesma função do `progress`, num módulo comum. A frente guarda só o que o portfólio não tem.
9. **Foco por sessão**, com o `session_id` vindo do hook. `status` sem argumento mostra as frentes do repositório e marca a da sessão.
10. **Textos.** A redação nova vai em `src/global-instructions/pt.md` e `en.md` e na skill (`delegate.md:12-19` e `:109`), na mesma fatia do `approve`. Tirar do desenho a frase "quem edita é o operador". O `approve` diz se cobre `claude-review`.
11. **Recusa sem `--frente`** só para sessão ligada à frente; as demais recebem aviso.
12. **CI verde.** Tirar P4 de "resolvida" até uma das saídas do achado 3 ser testada no app.
13. **Riscos.** Trocar "aprovação forjável" por uma descrição exata: com a mensagem capturada pelo hook, forjar passa a exigir escrever no arquivo da caixa de entrada, o que fica no histórico de comandos. Continua auditável, não inviolável.

## 5. Primeira fatia proposta

Objetivo: o agente não consegue mais perder um item nem terminar um turno com demanda sem destino. Sem ramo, sem `gh`, sem instalador.

- Registro local de eventos e a definição calculada.
- `frente init`, `add`, `triar` (em lote), `decide`, `status`, `next`.
- Tipos: `entrada`, `cartao`, `decisao`, `espera`, `tarefa_operador`.
- Estado do cartão só com fatos locais: `rascunho`, `escrito`, `rodando`, `interrompido`, o desfecho do `pipeline`, e `integrado` pela função do `progress`.
- `pipeline --frente <id> --item <item>` grava `inicio`, passos e `fim`, e recusa item desconhecido ou com dependência aberta. As demais recusas ficam para depois.
- Pontas calculadas do log local: execução sem veredito, `review_pending`, `interrompido`.
- Três hooks num script só, que despacha por evento: `SessionStart` (injeta `status` e `next`, inclusive depois de compactar), `UserPromptSubmit` (caixa de entrada) e `Stop` (bloqueia uma vez). No piloto entram pelo `.claude/settings.json` do projeto, commitado; o sda2 já tem esse arquivo com um `Stop`. O instalador fica para a fatia que generaliza a posse de hooks.

Ordem das fatias seguintes: (2) `approve` por mensagem, recusa de rota, textos do pacote, achados no registro; (3) `gh`, CI, PR, `avanca`, colisão de arquivos, vigia do CI; (4) instalador com paridade; (5) replicação por referência e ligação com o `progress`, só se uma segunda máquina passar a orquestrar.

Pode ser cortado sem perder o objetivo: o ramo com push, o comando `sync`, os tipos `limpeza` e `gasto`, `foco` e `estaciona` como comandos, e a migração dos cartões para dentro do git.

## 6. Riscos e modos de falha

| Risco | Avaliação |
|---|---|
| Burocracia que o agente contorna | O maior risco. Vem de três lugares: uma triagem por achado, uma por mensagem, e entradas de ramos alheios. Triagem em lote, "sem demanda" com vários ids e pontas com escopo cortam os três. Contornar não corrompe o estado, porque ele é calculado. |
| Duas sessões escrevendo | Com registro local e trava de arquivo, o acréscimo é seguro. Falta um arrendamento: o evento `inicio` com sessão e PID impede dois `pipeline` no mesmo item. Com o ramo, o desenho atual não tem resposta. |
| Frente corrompida | Sem arquivo editável, o pior caso é uma linha ruim, que é pulada e avisada no `status`. |
| Máquina sem `gh` | Degrada para "não sei"; nunca recusa. |
| Agente forja aprovação | Possível hoje com `--confirmed` (`delegate.py:239`, `:280`) e continua possível. O id da mensagem capturada torna a fraude deliberada e visível. Barreira real pediria algo fora do alcance do agente, e não proponho isso. |
| Hook lento ou quebrado | Hook global em toda sessão. Regra do `version-check.sh`: qualquer erro sai com 0 em silêncio. O `Stop` não toca a rede. |
| Teto de 8 continuações | Com outro `Stop` no projeto, os bloqueios somam. O da frente bloqueia no máximo uma vez por turno. |

## 7. O que não consegui conferir

- O comportamento dos hooks **no app desktop**: `asyncRewake`, `CLAUDE_ENV_FILE`, e se o `UserPromptSubmit` distingue mensagem do operador de mensagem de outra sessão ou de tarefa agendada (o campo que diria a origem não apareceu no que li).
- As citações da documentação: chegaram por resumo automático.
- Se o GitHub aceita push numa referência fora de `refs/heads` e `refs/tags` para este uso. Não testei.
- Hooks no Codex, no OpenCode e no Antigravity hoje.
- A visibilidade do sda2 pelo `gh` (o comando falhou num campo); a memória do projeto diz que é privado.
- A sessão do PR 86 (P6 a P8): só tive a tabela do desenho como fonte.
- Nada foi prototipado nem testado; não rodei a suíte nem o portão de qualidade.

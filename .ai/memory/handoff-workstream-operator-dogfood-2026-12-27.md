---
name: handoff-workstream-operator-dogfood-2026-12-27
description: Dogfood F4/T-002 do operador em repos de rascunho (sem hooks via say, com hooks via payloads, handoff /batch); fluxo passou, 5 atritos não bloqueantes registrados como follow-up; dogfood humano ao vivo em IDE permanece pendente
type: reference
---

# Dogfood F4/T-002 — operador ↔ orquestrador (27/12/2026)

Executado sobre o código entregue em `feat/workstream-operator-control` (`0eb10f33`), fora da árvore do produto, em dois repos de rascunho isolados sob `$TMPDIR/wso-dogfood.R2C1oB` (`draft-no-hooks` e `draft-hooks`, com `ATOMIC_SKILLS_HOME` isolado, Node real no PATH e `PYTHONDONTWRITEBYTECODE=1`). O corpo de `skills/core/workstream.md` foi renderizado para `claude-code` (`renderTemplate`): 13079 bytes, nenhum `{{...}}` residual (`Bash` e `AskUserQuestion tool` resolvidos).

**Limite honesto:** trata-se de dogfood **executado pelo agente** simulando o papel do operador e o fixture do orquestrador com o CLI e payloads de hook reais — não é a sessão humana ao vivo numa IDE com o registro de hooks do Claude Code instalado. A parte estritamente humana do F4/T-002 continua pendente.

## Fase A — sem hooks (`say`)

`init` → `list --json` → `add decision D1` → `add inbox IN1` → painel (`status`/`next`/`inbox --json`) → fixture `batch open 1` → `say --text "yes" --json` → `decide D1 --message <id>` → reuso do id recusado (exit 2) → `triage IN1 --no-demand` → `add operator_task NEXT-OP --next` (em `outside`) → leitura de prontidão + handoff explícito para `/atomic-skills:batch` (sem `approve`/`batch` pelo operador) → fixture em sessão separada (`ATOMIC_SKILLS_SESSION=orch-1`) `say` + `approve --message <yes-id>` → reuso do yes-id recusado (`message "..." was already used`, exit 2) → `batch close 1` (`LEVA 1 FECHADA. Agora: /clear`, `carried: NEXT-OP`) → entre levas (`outside` ausente, `batch.open=false`) → `batch open 2` (`adopted: NEXT-OP`) → `done NEXT-OP` → `batch close 2` → `workstream close` (exit 0). Todos os passos passaram.

## Fase B — com hooks (payloads reais)

`init WS2` → `SessionStart` (painel + `next` texto) → `UserPromptSubmit` (`workstream WS2: captured as m-636638f3; untriaged: m-636638f3`) → `inbox --json` (`source: "hook"`, `triaged: false`) → `Stop` (bloqueio com `m-636638f3: yes, decide D2` e formulários de triagem) → `add decision D2` → `decide D2 --answer yes --message <id-do-hook>` → `Stop` (silencioso após triagem) → `workstream close` (exit 0). Todos os passos passaram.

## Atritos registrados (follow-up, não bloqueantes)

1. `workstream add` exige `--id`; no primeiro attempt o comando falhou por omission. `skills/core/delegate.md` documenta `--id`, mas o fluxo `add` de `skills/core/workstream.md` não menciona explicitamente que é obrigatório. Follow-up: acrescentar uma frase no fluxo `add`.
2. `workstream init --home <worktree>` exige que o worktree seja do mesmo repositório do cwd; ao rodar de fora foi recusado (`not in the same repository`). Não existe helper para criar o home em `<repo>-delegate/<slug>` (item F5). O agente operador deve `cd` para o worktree casa antes de `init`/comandos; a resolução fixa por cwd/branch funciona como especificado.
3. O `Stop` hook imprime texto de mensagem sem triagem (até 80 caracteres) na razão do bloqueio — está documentado em `skills/core/workstream.md:138` e `delegate.md:362`, mas vale atenção de privacidade em sessões compartilhadas; com `store_messages: false` nada é commitado.
4. Reutilizar o id de uma mensagem depois de `decide` já ter respondido bate primeiro em `decision "<id>" is already answered` (exit 2) antes da checagem de single-use por `triaged_ids`; o efeito (recusa sem escrita) é o mesmo, mas a mensagem pode confundir quem espera "message already used".
5. `batch close` sem `--package-branch` imprime `package PR not checked` — esperado em levas de decisões/operador, mas o texto pode parecer alerta para o operador.

## Conclusão

Nenhum defeito bloqueante no laço operador ↔ orquestrador; os fluxos sem hooks (`say`) e com hooks, o handoff para `/batch`, a adoção de `--next` na próxima leva e as recusas single-use funcionaram no CLI entregue. Ainda pendente: o dogfood **humano ao vivo** em IDE (sessões reais `/atomic-skills:workstream` e `/atomic-skills:batch`, com e sem hooks registrados).

## Continuação em outro computador / outro agente (27/12/2026)

- **Fonte de verdade:** branch `main`; plano `docs/plans/2026-12-18-workstream-operator-control.md`, design `docs/design/delegate-workstream-operator.md`, esta memória e `reference-workstream-operator-control-2026-12-18.md`. Cartões, outputs e `runs.jsonl` do delegate são **locais** (`~/.atomic-skills/delegate/`) e não viajam no git — não dependa deles noutra máquina.
- **Para retomar:** só falta o F4/T-002 (dogfood humano ao vivo em IDE). PRs #119, #120 e #118 mesclados em 27/12/2026; F5 implementada em `feat/workstream-operator-f5`.
- **Ambiente de verificação:** usar o binário real do Node no início do PATH (não shim `yerd`, que falha com `HOME` sobrescrito), `PYTHONDONTWRITEBYTECODE=1`, e suíte com `--test-concurrency=4` para evitar a corrida de `tests/progress-collector.test.js`. Worktree novo do delegate precisa de `node_modules/` e `qa/.venv/` ignorados (diretórios de symlinks para o checkout principal). `agy` só executa `command(git)`: docs gerados e gates rodam no host.

## Correções após a análise do PR #120 (27/12/2026)

- **Gravação em workstream fechado.** O vínculo fixo casa também com workstream fechado, e `say`/`add` gravavam nele com exit 0. Agora `writes_open_workstream` (`ws_cli.py`) recusa com exit 2 todo comando de escrita em workstream fechado, ou cuja casa não mostra mais os eventos (worktree removido ou em outro branch). Leituras continuam.
- **Consentimento single-use sob o lock.** `decide`/`approve` checavam o id antes do lock; dois comandos simultâneos consumiam a mesma mensagem (reproduzido em teste). A checagem e a escrita agora ocorrem sob o mesmo lock.
- Atrito 1 e medium `F03` resolvidos. Atrito 4 descartado: a mensagem "already answered" está correta.
- **Mantido de propósito:** `init` recusa para sempre o `home` e o branch de um workstream fechado (vínculo imutável do plano).
- **Revisão:** por decisão do operador, Claude implementou e o `agy` revisaria. O `agy` terminou `permission_denied` (tentou rodar os testes que o cartão pedia; no modo headless ele só tem comandos git de leitura), então um Claude em contexto limpo revisou. Cartão para `agy` não deve pedir execução de testes.

## F5 entregue (27/12/2026)

- Comandos novos: `policy set`, `edit`, `overview [--json]` e `init --create-home [--home-branch]` (`ws_owner.py`, `ws_home.py`); fluxos `edit`, `policy` e `wait-ci` em `skills/core/workstream.md`.
- Decisões tomadas pelo agente: `policy set` exige `--message` single-use; `edit` só muda decisão aberta, e mensagem dita antes da mudança não responde mais a ela; `overview` mostra só workstreams abertos e casas ilegíveis; o branch padrão da casa criada é `workstream/<id>`.
- `ws_cli.py` está perto do teto de 800 linhas: comando novo vai em módulo próprio.
- O teste "stops on SIGINT during a fetch" do progress falhou no macOS do CI porque esperava só o primeiro dos dois arquivos de pid; agora espera o segundo.
- Um gate pesado por sessão: gates de várias sessões ao mesmo tempo esgotaram a memória do Mac e derrubaram o app.

---
name: reference-workstream-operator-control-2026-12-18
description: Plano revisado de controle do workstream pelo operador (skill workstream + list/inbox/say/add --next + vínculo fixo + single-use); C01–C21 resolvidos via delegate; aguardando re-aprovação explícita do operador antes de implementar
type: reference
---

# Controle do workstream pelo operador (plano de 18/12/2026, revisado em 24/12/2026)

## Onde está

- Plano: `docs/plans/2026-12-18-workstream-operator-control.md` (PT-BR com comandos/identificadores em inglês). **Status: `revised — aguardando re-aprovação explícita do operador`**; Leva 1 bloqueada até a re-aprovação. **Não implementar antes do sim explícito do operador.**
- Branch: `feat/workstream-operator-control` (base `origin/main` `95e716ef`, release 2.9.0), sem código de produto alterado; a revisão do plano foi feita no worktree `wso-plan-fix` (commits `e8d904f1`, `88c650f6`, `52032f5c`) e mesclada na branch.
- Revisão adversarial original (3× `flash-review` cegos): `.atomic-skills/reviews/2026-12-24-1515-workstream-operator-control-adversarial.md`; 39 achados → 21 clusters C01–C21, todos resolvidos no plano revisado. Correção via `flash` (`WSO-PLAN-FIX`) e revisão `hy4-flash-review`: `WSO-PLAN-FIX-REV2` achou 2 majors (F01 ordem do teste F4/T-001; F02 título contraditório), corrigidos em `52032f5c`; follow-up `WSO-PLAN-FIX-FIX-REV` → `FINDINGS 0`. Gate do host: `git diff --check` + `bash scripts/qa.sh fast` exit 0.
- Ground-truth do plano revisado: `## Reviews` → `- ground-truth: complete-with-findings | mode=ground-truth | fp=c52cee13c6ac | premises=48 | impacts=12 @ uncommitted (2026-12-24T19:18:38Z)`; detector `find-plans-missing-ground-truth.js` exit 0. Re-rodar Flow E se o plano mudar de novo.
- Review local antiga: `.atomic-skills/reviews/2026-12-18-2020-workstream-operator-control.md` (histórico; aprovou com ressalvas o plano anterior).
- Saídas delegate: `~/.atomic-skills/delegate/out/atomic-skills/WSO-OP-R{1,2,3}.out.md` e `~/.atomic-skills/delegate/out/wso-plan-fix/WSO-PLAN-FIX*.out.md`.

## Desenho revisado (decisões consolidadas)

- **Ponto central:** `skills/core/workstream.md` (`/atomic-skills:workstream`) é a única superfície do operador; nunca roda `pipeline`, `advance`, `run`, `record`, `resume`, `kill`, `wait-ci`, merge, `workstream batch open/usage/close` nem `workstream approve`; não inicia nada sozinho/em background.
- **Start:** pedido explícito do operador (“iniciar próxima leva”) → handoff para `/atomic-skills:batch` na mesma conversa ou em sessão orquestradora separada; `/batch` mostra a tabela, espera o sim explícito, roda `batch open/usage/close`, registra `workstream approve --message <id>` com a mensagem do sim (hook ou `say`) e imprime a linha fixa. A skill operadora só mostra prontidão (`can_close`, motivos, `state_file`, `spent`/budget) e cita a linha fixa quando o runner imprime.
- **Vínculo fixo:** `workstream init` grava `home` + `branch` do worktree (recusa detached HEAD, `home` duplicado e branch duplicado); vários workstreams abertos por repositório são normais. Resolução somente leitura: `--workstream` → `ATOMIC_SKILLS_WORKSTREAM` → worktree atual = `home` → branch atual = `branch` → único aberto → exit 2 listando abertos. Sem ponteiro mutável, sem `workstream bind` para selecionar/trocar; `list` tem `branch` e `bound` por worktree/branch.
- **Novos pedidos com leva aberta:** `workstream add --next` cria item fora da leva atual (`outside`, não bloqueia `batch close`, adotado pela próxima leva via `--item`/estado vivo/carried). A skill operadora usa `--next` por padrão com leva aberta; entrar na leva atual só com pedido explícito + aviso; mensagens `inbox` capturadas por hook continuam na leva atual.
- **Consentimento:** `decide`/`approve` single-use — recusam exit 2 id já em `triaged_ids(events)` (inclui `triage`); `say` grava `source: "cli"`, hook `source: "hook"`; legado sem `source` segue válido. Documentado que `say --text` não prova autoria humana (garantia procedural + single-use + auditoria).
- **Privacidade:** texto de **mensagem** fica local em `inbox.jsonl`; `store_messages:false` mantém texto fora de eventos (`decide`: `message`+`message_sha256`; `approve`: `message:{id,sha256}`). Texto de **item** `inbox` (`add inbox --text`) é commitado em `item_created` e volta em `status --json`, mas não é impresso em `status`/`next` texto nem no hook.
- **Módulos/contratos:** `ws_inbox.py` (capture_message, untriaged_line, formatador da linha de captura), `ws_session.py` (helpers de sessão; import lazy de `ws_limits.py` atualizado), `ws_cli_read.py` (handlers de `list`/`inbox`/`say`; `ws_cli.py` 691/800 linhas). `list.batch` = `{id, open, can_close}` via `batch_value(..., refresh=False)`; `inbox --json` omite `source` ausente; linhas escapam CR/LF como `\n` literal.
- **Catálogo/docs:** `version_added: 2.10.0`, `argument_hint: [status|decide|triage|add|start|close]`; T-005 com contrato mecânico (Iron Law, HARD-GATE com verbos proibidos, literais `delegate.py` só permitidos).

## Decisões (D1–D7 consolidadas)

- D1 `workstream` (aprovada). D2 ponto central `/workstream`; mesma sessão ou sessão orquestradora separada (revisada — aguardando re-aprovação). D3 `source: "hook" | "cli"` (aprovada). D4 só `/batch` fecha leva e registra `approve --message <id>`; skill operadora só mostra prontidão/linha fixa impressa (aprovada com esclarecimento). D5 policy/item_changed em F5 (aprovada). D6 `list`/`inbox` sem `gh`; `status`/`next` mantêm `gh` (aprovada). D7 mensagens locais vs itens `inbox` commitados (aprovada com esclarecimento).

## Próximo passo

1. **Operador re-aprovar explicitamente o plano revisado** em `docs/plans/2026-12-18-workstream-operator-control.md` (status atual aguarda essa re-aprovação; nada implementado).
2. Após o sim: F0/T-002 (documentar papel do agente operador) e F0/T-003 (cartões/rota da Leva 1).
3. **Leva 1 (F1+F2):** vínculo fixo/resolução, `list`/`inbox`/`say` em `ws_cli_read.py`, `ws_inbox.py`, `ws_session.py`, `add --next`, single-use, testes e docs da tabela; gate `npm run test:delegate` + `npm test` + `bash scripts/qa.sh fast`.
4. **Leva 2 (F3+F4):** skill `workstream`, catálogo, ponteiros (`delegate.md`/`batch.md`), docs gerados, testes de contrato/integração, changelog e dogfood; gate `npm test` + `validate-skills` + `check-docs` + `bash scripts/qa.sh fast`.
5. F5 só quando o operador pedir. Lembretes de ambiente: o worktree novo precisa de `node_modules`/`qa/.venv` (podem ser symlinks ignorados do checkout primário) para `scripts/qa.sh fast`; a branch está em `feat/workstream-operator-control`.

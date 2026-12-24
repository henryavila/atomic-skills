---
name: reference-workstream-operator-control-2026-12-18
description: Plano de controle do workstream pelo operador via agente de IA (skill workstream + list/inbox/say) revisado e com D1–D7 aprovadas, mas com o desenho de interação em revisão (correções de 24/12/2026); repensar antes de implementar
type: reference
---

# Controle do workstream pelo operador (plano de 18/12/2026)

## Onde está

- Plano: `docs/plans/2026-12-18-workstream-operator-control.md` (PT-BR com comandos/identificadores em inglês). **Status: needs-revision** — D1–D7 aprovadas em 2026-12-24, mas correções desta sessão pedem repensar o desenho de interação antes de implementar (ver § Correções abaixo).
- **Branch preparada (não implementar ainda):** `feat/workstream-operator-control`, criada de `origin/main` (`95e716ef`, release 2.9.0), com plano + review + memória.
- Review local (`review-plan --mode=both`, perna externa codex abortada): `.atomic-skills/reviews/2026-12-18-2020-workstream-operator-control.md`; `INDEX.md` atualizado. Veredito `approve_with_caveats`: 1 crítico + 8 significativos + 8 menores aplicados inline; 62 `verified_by:` + 1 `unverified:`; 0 bare.
- Ground-truth no corpo do plano: `## Ground-truth review` + `## Reviews` (`- ground-truth: complete-with-findings | mode=ground-truth | fp=e499ab6e5506 | premises=38 | impacts=9 @ uncommitted`). Detector `find-plans-missing-ground-truth.js` exit 0; re-rodar se o plano mudar (fp stale).
- Codex externo: CLI usou o modelo configurado `gpt-6-astra` e abortou com "model is not supported when using Codex with a ChatGPT account"; o catálogo sugeria `gpt-6.2-sol`. Rodar leg externo só se o operador pedir (`--mode=codex --model gpt-6.2-sol`).

## O que o plano propõe

- Agente operador separado do orquestrador: skill nova `skills/core/workstream.md` (`/atomic-skills:workstream`), CLI `delegate.py workstream` como único escritor.
- Fases:
  - **F0** fechar D1–D7 e documentar contrato/HARD-GATEs.
  - **F1** `workstream list [--json]` (sem `gh`, `{workstreams:[]}`, `bound` booleano) e `workstream inbox [--json] [--all]` (`{workstream,messages,items}`, texto completo local). Mover helpers de binding de `ws_hooks.py` para módulo baixo e atualizar import lazy em `ws_limits.py`.
  - **F2** `workstream say --text ...` para capturar a fala literal do operador sem hook (compartilhar `capture_message` e formatador de linha de captura sem ciclo de import), destravando `decide`/`approve` em qualquer IDE; privacidade: `store_messages` default `false`, inbox só local.
  - **F3** skill + catálogo (`meta/catalog.yaml`), ponteiros em `delegate.md`/`batch.md`, docs gerados (`npm run generate-docs`), testes de contrato.
  - **F4** teste de integração do laço operador↔orquestrador, dogfood, changelog.
  - **F5** opcional: policy edit/item_changed/overview/dashboard.
- Matriz de verbos: agente operador pode `list/status/next/inbox/say/decide/approve/triage/add(inbox,decision,operator_task,wait)/done/drop/close`; NÃO pode `pipeline/advance/run/record/resume/kill` nem `batch open/usage/close` (leva continua no `/batch`). Nunca editar eventos/`STATUS.md`.

## Decisões aprovadas em 2026-12-24 (D1–D7)

- D1 nome da skill: `workstream`.
- D2 sessão separada do operador como padrão; mesma sessão permitida via skill (HARD-GATE sempre).
- D3 `source: "hook" | "cli"` na inbox; ausente = antigo/hook.
- D4 só orquestrador fecha leva via `/atomic-skills:batch`.
- D5 edição de `policy`/itens adiada para F5.
- D6 `list` não chama `gh`.
- D7 `inbox` mostra texto completo só local/`--json`; `status`/`next` seguem ids/contagens; `store_messages` default `false`.

## Correções de 24/12 (revisar antes de qualquer implementação)

1. **Ponto central de interação, não automação.** O operador inicia/continua a leva por ação explícita num ponto central (ex.: “iniciar próxima leva”); nada roda em background, acorda sessão nem abre leva sozinho. O start continua passando pela tabela e pelo sim do `/atomic-skills:batch`.
2. **Vários workstreams ativos no repositório.** É normal haver mais de um workstream aberto/ativo ao mesmo tempo; **nunca limitar a um por repositório**.
3. **Vínculo fixo por worktree/branch.** Cada workstream é vinculado ao seu worktree/branch uma vez e esse vínculo **não muda** (cada um tem um trabalho diferente). Não existe ponteiro mutável de “workstream ativo” nem troca/atualização de vínculo ao selecionar. Para outro workstream, outro worktree/branch/sessão.
4. **Novos pedidos viram itens do workstream.** Novos recursos/demandas entram como itens; o orquestrador transforma em cartões. Regra quando a leva já está aberta (leva atual × próxima/backlog) em aberto.
5. **Fronteira operator skill × `/batch` a revisar.** D2 (sessão separada × mesma sessão), D4 (quem fecha leva), fluxo de `start` no ponto central e texto de F1/F3 (`bound` por sessão/env) precisam ser revistos à luz dessas restrições.

## Próximo passo (próxima sessão)

1. Confirmar branch atual `feat/workstream-operator-control` (base `origin/main` 2.9.0).
2. **Prioridade zero: repensar o plano com o operador** usando as correções acima; re-aprovar o desenho antes de qualquer código.
3. Revisar D2/D4, o fluxo do ponto central (`start`/continuar leva) e F1/F3; só depois retomar F0 (T-002/T-003) e as levas F1+F2 e F3+F4.
4. Risco residual registrado: `ws_cli.py` está em 691 linhas contra teto de 800 em `qa/ceilings.tsv`; `scripts/qa.sh fast` precisa ficar verde após os três comandos novos.
5. Gates: `npm run test:delegate`, `npm test`, `npm run validate-skills`, `npm run check-docs`, `bash scripts/qa.sh fast`.

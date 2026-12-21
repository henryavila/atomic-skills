---
name: reference-workstream-operator-control-2026-12-18
description: Plano de controle do workstream pelo operador via agente de IA (skill workstream + list/inbox/say), revisado local + ground-truth; próximo passo é decidir D1–D7 e implementar por levas de delegate
type: reference
---

# Controle do workstream pelo operador (plano de 18/12/2026)

## Onde está

- Plano: `docs/plans/2026-12-18-workstream-operator-control.md` (311 linhas, PT-BR com comandos/identificadores em inglês).
- Review local (`review-plan --mode=both`, perna externa codex abortada): `.atomic-skills/reviews/2026-12-18-2020-workstream-operator-control.md`; `INDEX.md` atualizado. Veredito `approve_with_caveats`: 1 crítico + 8 significativos + 8 menores aplicados inline; 62 `verified_by:` + 1 `unverified:`; 0 bare.
- Ground-truth no corpo do plano: `## Ground-truth review` + `## Reviews` (`- ground-truth: complete-with-findings | mode=ground-truth | fp=7a27c1fd8745 | premises=38 | impacts=9 @ uncommitted`). Detector `find-plans-missing-ground-truth.js` exit 0; re-rodar se o plano mudar (fp stale).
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

## Decisões abertas para a próxima sessão (D1–D7 no plano)

- D1 nome da skill: `workstream` (recomendado).
- D2 sessão separada do operador como padrão; mesma sessão permitida via skill.
- D3 `source: "hook" | "cli"` na inbox; ausente = antigo/hook.
- D4 só orquestrador fecha leva via `/atomic-skills:batch`.
- D5 edição de `policy`/itens adiada para F5.
- D6 `list` não chama `gh`.
- D7 `inbox` mostra texto completo só local; `status`/`next` seguem ids/contagens.

## Próximo passo

1. Operador confirmar D1–D7 (ou aceitar recomendações).
2. Implementar por levas de `atomic-skills:delegate` (Leva 1 = F1+F2; Leva 2 = F3+F4), conforme `AGENTS.md` (orquestrador escreve cartão, executor implementa, gate no host + revisão cross-family).
3. Risco residual registrado: `ws_cli.py` está em 691 linhas contra teto de 800 em `qa/ceilings.tsv`; `scripts/qa.sh fast` precisa ficar verde após os três comandos novos.
4. Gates: `npm run test:delegate`, `npm test`, `npm run validate-skills`, `npm run check-docs`, `bash scripts/qa.sh fast`.

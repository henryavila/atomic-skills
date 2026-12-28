---
name: decisao-review-via-delegate-2026-12-25
description: review-code e review-plan passaram a delegar revisores pelo `delegate.py review`; o envelope cross-model próprio foi removido
metadata:
  type: project
---

# Revisão pelas skills via delegate (25/12/2026)

Decisão do Henry: `review-code` e `review-plan` não orquestram mais revisores por conta própria. Usam o mecanismo do delegate.

- **Estrutura central:** `delegate_lib/review_walk.py` é o laço único que percorre uma rota de revisão (pula família do autor, cooling, não ofertado; limite passa para o próximo; revisor que altera a árvore encerra). Usado por `pipeline_review.py`, `pending_review.py` e `skill_review.py`. Não duplicar esse laço.
- **Subcomando:** `delegate.py review --kind code|plan` (`skill_review.py`). Código: `--diff-range` ou `--artifact <diff capturado>` (wip/all). Plano: `--artifact` (≥10 linhas). `--reviewers N` (padrão 1, famílias diferentes). `--show-route` mostra a tabela sem lançar. Saída: um JSON, também no log como `kind: review`.
- **Cartões:** `delegate-assets/review-code-card.md` e `review-plan-card.md`.
- **agy e claude sem diff:** `requires_review_diff` agora aceita `--attach` (o material vai no prompt). Escolha do Henry: anexar no prompt.
- **Modos das skills:** `local` (subagente do host, mantido), `delegate`, `both` (padrão). `ground-truth` do review-plan não mudou. Modos `codex|grok|claude|agy|both-*|external-both` são recusados.
- **Sem Grok:** o delegate não tem perfil Grok; o Henry aceitou usar só os perfis do delegate.
- **Removidos:** `skills/shared/codex-bridge-assets/` (o `anti-framing-directive.txt` foi para `local-review-assets/`), `src/cross-model-host-default.js`, `src/external-both-merge.js`, `scripts/merge-external-both.js`, `src/resolve-review-model.js`, `src/review-model-catalog.js`, `scripts/list-review-models.js`, `src/provider-limit-failure.js`, `scripts/classify-provider-limit.js`, `src/review-provider-field.js` e os testes deles. Guarda: `tests/review-skills-delegate.test.js`.
- O recibo de plano agora é `- delegated (<revisores>):`; linhas antigas `- codex:` / `- cross-model (...)` ficam como histórico.

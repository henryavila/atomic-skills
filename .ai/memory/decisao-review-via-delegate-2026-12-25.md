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
- **Modos das skills (desde 28/12/2026):** só a revisão delegada; `local`, `both` e `--max-iterations` são recusados. `review-plan` mantém `--mode=ground-truth`. Direção do Henry em 28/12/2026: as skills de revisão agem só pelo delegate, sem a estratégia antiga.
- **Sem Grok:** o delegate não tem perfil Grok; o Henry aceitou usar só os perfis do delegate.
- **Removidos:** `skills/shared/codex-bridge-assets/` (o `anti-framing-directive.txt` e o `briefing-template.txt` saíram em 28/12/2026), `src/cross-model-host-default.js`, `src/external-both-merge.js`, `scripts/merge-external-both.js`, `src/resolve-review-model.js`, `src/review-model-catalog.js`, `scripts/list-review-models.js`, `src/provider-limit-failure.js`, `scripts/classify-provider-limit.js`, `src/review-provider-field.js` e os testes deles. Guarda: `tests/review-skills-delegate.test.js`.
- O recibo de plano agora é `- delegated (<revisores>):`; linhas antigas `- codex:` / `- cross-model (...)` ficam como histórico.

## O que mudou em 28/12/2026

- **Uma correção só.** Major confirmado vira um cartão `fix` com uma revisão de seguimento; média e menor ficam registradas. O plano é editado uma vez pelo host, com os achados aceitos.
- **`review --workstream <id>`** (`review_consent.py`): o sim vem da rota aprovada; revisor fora dela é recusado mesmo com `--confirmed`. Achados e revisões não concluídas viram pontas soltas do workstream.
- **`review_checkout.py`**: a faixa vira ids de commit e, se o checkout está em outro commit ou sujo, o revisor lê um worktree temporário na ponta.
- **`--source`** (plano, repetível) leva PRD e spec ao revisor. As 20 checagens do antigo laço local estão em `review-plan-card.md`; o arquivo composto leva o frontmatter inteiro de cada iniciativa.
- **O revisor do delegate não devolve bloco de veredito:** toda revisão termina com `severity-rubric.md`, que proíbe escrever severidade. Por isso o crítico do `brainstorm` não tem nível de outra família.
- **Rodar a suíte com `node` do Yerd:** os testes trocam o `HOME` e o atalho do Yerd falha com `node is not available`. Ponha antes no `PATH` a pasta de `node -p process.execPath`.

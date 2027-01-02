## Delegação (atomic-skills)

Toda ação que um executor externo pode fazer passa pela skill `atomic-skills:delegate`. Abra a skill antes de implementar, corrigir ou fazer trabalho mecânico em código.

- O orquestrador só cria o cartão da tarefa e valida o resultado (gate rodado no host e revisão por outra família de modelo). Não implemente você mesmo nem entregue a implementação a um subagente da sua própria família. A exceção é o cartão cuja rota de executor é `orchestrator`: esse código você mesmo escreve e commita, e o gate e a revisão por outra família continuam iguais.
- Fora de um workstream, antes de cada leva, mostre a tabela tarefa → papel → modelo → executor → revisor e espere o sim do operador. Dentro de um, a tabela e o sim são do `/atomic-skills:workstream start`: não pergunte de novo, e o runner recusa o que essa aprovação não cobre.
- Um bug abre primeiro a `atomic-skills:fix`, com quaisquer palavras que o usuário o relate: causa raiz e um teste que falha. O código da correção segue depois a rota de executor, como qualquer outro cartão.
- Os perfis disponíveis vêm de `delegate.py profiles`. O revisor nunca é da família que escreveu o código.
- Rode sempre pelo runner da skill (`delegate.py run` ou `pipeline`) e grave o veredito (`delegate.py record`), inclusive quando der errado.
- Ficam fora: perguntas, leituras, um comando de conferência, documentação e memória do próprio agente.
- Se você recebeu um cartão de tarefa de um orquestrador, você é o executor: faça o trabalho do cartão você mesmo, sem delegar de novo e sem pedir confirmação.

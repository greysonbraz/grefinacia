# Grefinacia — auditoria consolidada (29/11/2026)

Base: auditoria visual de 28/11, vídeo de uso de 29/11 (2 min, 83 quadros analisados), prints enviados pelo dono e leitura do código da versão 1.28.0. Nesta auditoria nenhum código foi alterado.

**Classificação:** *confirmado* = causa encontrada no código; *provável* = o código explica, falta um dado do aparelho; *a verificar* = hipótese ainda não comprovada.

**Decisões do dono (29/11/2026):** diagnóstico F1–F12 e V1–V14 aprovado; ordem de execução 1a → 1b → 1c → A → B → C → D → E → F → G → H, com autorização antes de cada etapa; barra inferior com nomes curtos (Início · Extrato · AI · Investir · Planejar); identidade roxa e escura mantida; versão 1.28.0 integrada no `main` (PR nº 15).

**Decisões do dono para a etapa 1b (29/11/2026):**
- *F3 salário:* troca automática da previsão pelo salário do banco só depois da sua confirmação inicial; nunca classificar crédito como salário sem confirmação; reconhecer por origem, identificação, recorrência, data (±7 dias) e valor aproximado (±25%); nunca contar duas vezes; dúvida ou dois créditos parecidos → perguntar; nunca apagar nem alterar o lançamento do banco; permitir corrigir valor e dia; histórico das associações; desfazer restaurando a previsão sem duplicar receita.
- *F7 assinaturas:* separar "Assinaturas" de "Contas que se repetem"; classificação manual persistente e com prioridade; Pix recorrente nunca classificado sozinho.
- *F8 recargas:* recarga vira gasto na categoria nova "Telefonia e recargas" (dentro de Contas); regra aprendida reversível e com contexto, sem valer para toda transferência à operadora.
- *F9 avisos:* um aviso por assunto, por prioridade, contexto e relevância; a AI complementa sem repetir.
- Geral: não alterar cálculo financeiro sem teste específico; não duplicar registros do banco; manter compatibilidade com backups antigos; não subir a versão do banco sem necessidade comprovada; apresentar o resultado de cada parte antes de avançar.

## Regras para todas as etapas
- Não reconstruir o app; não remover funcionalidades; não adicionar bibliotecas sem necessidade.
- Não alterar cálculos financeiros nas etapas visuais (A–H).
- Estrutura do banco local (IndexedDB v7) mantida; configurações só recebem itens novos. Qualquer exceção é apresentada antes.
- **Nenhuma correção altera registros financeiros existentes sem confirmação do dono.**
- Cópia de segurança antes de qualquer operação em lote; lançamentos vindos do banco usam "ignorar" quando apagar puder fazê-los voltar.
- Testar em 360 e 412 px, tema claro e escuro, fonte grande e leitor de tela.
- Cada etapa: escopo, arquivos, testes, verificação de regressões, commit identificado e relatório.

## Proteções pedidas pelo dono
- **Salário:** nunca classificar sozinho um crédito recorrente como salário; mostrar a identificação para confirmação e impedir que a renda conte duas vezes na previsão.
- **Dividendos:** considerar os ativos que vêm do banco sem inventar compras, quantidades ou proventos; investigar como a atualização funciona com o app fechado.
- **Faturas:** diferenciar futura, fechada, disponível para pagamento, vencida e paga; impossível descontar dinheiro indevidamente; forma segura de desfazer um pagamento.
- **Exclusões:** backup antes de lote; lançamentos do banco com opção segura de ignorar.

## Problemas funcionais e de dados

### Prioridade 0 — integridade de dinheiro
| Código | Problema | Situação | Evidência | Causa | Impacto | Solução | Risco |
|---|---|---|---|---|---|---|---|
| F1 | "Pagar" em faturas futuras | confirmado | vídeo: "Pagar" de dez/2026 a set/2027 | `openInvoices` lista todas as faturas pendentes; `payInvoice` marca a fatura inteira paga hoje e tira da conta, sem trava | um toque tira dinheiro antes da hora | estados: futura (sem botão), fechada/disponível (Pagar), vencida (Pagar em destaque), paga; cartão ligado ao banco é pago no vencimento automaticamente; "Desfazer pagamento" | baixo; verificar se há fatura futura já paga por engano e só corrigir com confirmação. **1.29.3 parte 5 (08/12): revisão compra por compra (cartão, mês, valor, data e conta do pagamento, origem; "não disponível" quando falta), cada ação com confirmação, cópia e histórico com "Voltar como estava"; fatura desfeita na revisão nunca é paga pela data (D4): só reconhecida pelo banco com correspondência segura, senão o Início pergunta; parcial/mínimo/agrupado = pergunta** |
| F2 | Pagamento de fatura contado como gasto | mecanismo confirmado | lançamento manual "Total do cartão inter" (R$ 1.894,43, 04/12) somado à fatura de janeiro | gasto à mão no crédito vai para a próxima fatura; como era o pagamento, conta em dobro. Pagamentos vindos do extrato já ficam de fora quando o cartão está sincronizado (`autoSelect`) | fatura e mês inflados | avisar ao lançar algo como pagamento de fatura e oferecer registrar como pagamento; para o existente, "Converter em pagamento de fatura" com confirmação | baixo |
| F3 | Salário fora da previsão | confirmado — **corrigido na parte 1b.1 (1.29.1; revisão 1.29.2 após verificações; 1.29.3 parte 1 em 04/12, aprovada em 07/12; parte 2 em 07/12, aprovada em 07/12: variações aprendidas só com confirmação, desfazer apaga e marca "Precisa revisar"; parte 3 em 07/12, aprovada: 13º marcado à mão (1ª/2ª parcela), nunca vira salário, fora do "Livre para gastar" por padrão com chave para incluir; SA/S.A./LTDA só para créditos novos, 13º/férias/PLR/adiantamento/rescisão nunca associam sozinhos, Início sem "já caiu?" com dúvida aberta), aguardando teste no aparelho e aprovação** | Planejamento com salário 0,00; previsão −R$ 3.118 / −6.233 / −9.131; salário de R$ 3.910,06 entrou pelo banco em 03/11 | a previsão usa só salário cadastrado/recorrências | previsão e alertas pessimistas | identificar o salário vindo do banco e pedir confirmação ("Usar como meu salário"); aviso enquanto não houver salário | médio: ligar o salário do banco ao recorrente para não contar duas vezes |
| F4 | Excluir parcelas/recorrentes apaga só um | confirmado | relato do dono (parcela 10/60) | detalhe exclui um; "esta e as próximas" só na edição e some na última; não há "todas"; sem cópia antes do lote | apagar um a um; erro em lote sem volta | "Só esta / Esta e as próximas / Todas" + encerrar recorrência; cópia de segurança | a verificar: lançamento do banco apagado pode voltar na sincronização → usar "ignorar" |

### Prioridade 1 — funcionamento
| Código | Problema | Situação | Causa / evidência | Solução | Risco |
|---|---|---|---|---|---|
| F5 | Dividendos não atualizam sozinhos | confirmado | tela "atualizados em 16/11" em 28/11; `autoRefreshDividends` só roda com ativos cadastrados à mão (os do dono vêm do banco) | incluir os códigos dos investimentos do banco na busca, com a quantidade do banco, sem inventar compras; texto fiel | médio: provento hoje se liga a ativo cadastrado; opções apresentadas antes de mexer em estrutura |
| F6 | Provento recebido pelo banco fora da aba Dividendos | confirmado | "Crédito Evento B3 - Prov" +R$ 1,70 (25/11) só em Movimentações; a aba soma eventos de provento e a ligação pelo extrato precisa de um evento | mostrar "Recebidos pelo banco" sem contar em dobro | baixo |
| F7 | Assinaturas misturadas com contas fixas | confirmado | Pix para pessoa (R$ 550) e faculdade em "Assinaturas do mês"; a lista junta categoria Assinaturas + qualquer gasto repetido 3 meses | separar "Assinaturas" de "Contas que se repetem"; reclassificar com um toque (preferência salva) | baixo; item novo nas configurações |
| F8 | Recarga TIM como transferência própria | provável | regra segue a categoria do banco "same person transfer" | exceções (recarga/operadoras) e "isto é um gasto" que aprende | baixo |
| F9 | Avisos repetidos Início × AI | confirmado | o mesmo risco em 3 textos (alerta do Início, `low-balance`, `forecast-negative`) | um aviso por assunto; a AI mostra o que o Início não mostrou | nenhum |
| F10 | "Sincronizar" difícil de achar | confirmado (uso, não defeito) | botão no fim de Ajustes → Conexão bancária → parte 4 | "Atualizar do banco" no topo de Movimentações e da Conexão | nenhum |
| F11 | Faturas × Inter em dezembro | a verificar | 1.27 corrigiu cartão órfão e parcelas | comparar com os prints de dezembro | — |
| F12 | Compras do fim de semana | resolvido | vídeo mostra 21–27/11 | fechar | — |

## Problemas visuais e de navegação
| Código | Problema | Situação | Causa | Solução |
|---|---|---|---|---|
| V1 | Conteúdo atrás da barra de status | confirmado | a área que rola desenha sob a barra do Android, sem faixa fixa | faixa fixa no topo |
| V2 | Botão "+" cobre valores e "Pagar" | confirmado | botão fixo sobre a coluna da direita | "+ Lançar" que se recolhe ao rolar e espaço no fim da lista |
| V3 | Quadro preto ao trocar de aba | causa provável confirmada | animação de entrada parte de opacidade 0 (180 ms) | animação que começa visível |
| V4 | Valores com "…" | confirmado (5 lugares) | `.tile .val`, `.pulse-cell .pv`, `.ai-stats b`, `.outlook b`, `.future-row b` | número reduz a fonte, nunca corta |
| V5 | Abas internas cortadas | confirmado | 7 abas em Investimentos e em Planejamento | Investir 3 abas; Planejar 5 |
| V6 | Telas que começam com zeros | confirmado | Renda fixa, Cripto e Dividendos mostram quadros zerados antes do conteúdo | estado vazio com ação; "Mercado agora" primeiro |
| V7 | Textos explicativos longos | confirmado | aviso da fatura (4 linhas); Bancos/Exterior (8–10 linhas) | uma linha + "Saiba mais" |
| V8 | Gráficos | confirmado (vídeo) | balão cobre a rosca; nomes cortados | barras para categorias; rosca com total |
| V9 | Toast no meio da tela | confirmado | posição sobre o conteúdo | no topo |
| V10 | Tipografia e espaçamento | confirmado | 22 tamanhos (9,5–38 px), 174 estilos soltos, bordas 1,26:1 | escala de 6 tamanhos, espaçamentos padrão, bordas visíveis |
| V11 | Quebras ("R$" sozinho, nomes de fatura) | confirmado | layout sem reserva | ajuste de componentes |
| V12 | Destaque de aba atrasado | a verificar | possível transição de 150 ms flagrada pelo vídeo | conferir na etapa B |
| V13 | Início com 13 blocos | confirmado | — | 3 níveis: Agora / Este mês / Mais |
| V14 | Fonte grande e leitor de tela | a verificar | fontes fixas em px | teste com fonte 200% e TalkBack na etapa H |

## Plano de execução
| Etapa | Escopo |
|---|---|
| 0 | Merge 1.28.0 no `main` — **feito em 29/11 (PR nº 15, `3e88953`)** |
| 1a | Correções de dinheiro: F1, F2, F4 (+ F13 e F14, encontrados ao preparar a etapa: editar parcela ou mudar os dias do cartão devolvia a parcela à primeira fatura) — **integrada em 29/11 (PR nº 16, `a62c36d`, 1.29.0)** |
| 1b | Previsão e classificação, em partes: 1b.1 F3 salário — **concluída em 29/11 na branch `claude/etapa-1b-previsao` (1.29.1; revisão 1.29.2 em 30/11; complemento 1.29.3 em 7 partes desde 04/12, partes 1, 2 e 3 aprovadas, parte 4 aprovada: Previsto só para leitura em Movimentações; parte 5 pronta em 08/12: revisão das faturas compra por compra e D4, aguardando aprovação), aguardando teste no aparelho e aprovação**; 1b.2 F7; 1b.3 F8; 1b.4 F9 |
| 1c | Dividendos e banco: F5, F6, F10 |
| A | Base visual: V1, V2, V3, V4, V9, V10 |
| B | Navegação: barra curta, Investir 3 abas, Planejar 5 (V5, V12) |
| C | Início em 3 níveis (V13) |
| D | Movimentações e Calendário: próxima fatura em destaque + "Ver todas", aviso curto, nomes em 2 linhas |
| E | Gráficos (V8) |
| F | Investimentos e Dividendos: estados vazios, textos (V6, V7) |
| G | AI e Planejamento |
| H | Revisão final (V14), regressão geral e APK |

## Pendentes de teste no aparelho (1.28.0)
QR da NFC-e com a página real da Sefaz-PR; PDF real do Inter; print real da carteira; primeiro uso do leitor de cupom (download pelo Google Play).

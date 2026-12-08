import { createRequire } from 'node:module';
// Playwright: usa o que estiver instalado no projeto (GitHub Actions) ou o caminho indicado em PW_ROOT
// (máquinas que já têm o Playwright instalado fora do projeto).
let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  ({ chromium } = createRequire(process.env.PW_ROOT + '/')('playwright'));
}
import { spawn } from 'node:child_process';
const srv = spawn('npx', ['vite', 'preview', '--port', '4173', '--strictPort'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 2500));
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
const page = await ctx.newPage();
const errors = [];
let expectCspBlock = false; // durante o teste da CSP, o bloqueio aparece no console e é o resultado esperado
// queda do canal ao vivo da Binance (rede externa) não é erro do app: a tela cai para a CoinGecko
// limite de consultas de serviço público (ex.: CoinGecko, 429) também não é erro do app: a tela usa a última cotação
// a CoinGecko, quando limita, responde sem cabeçalho CORS: o navegador mostra "blocked by CORS policy" + "ERR_FAILED"
const externalNet = (t, url = '') => /WebSocket connection to 'wss:\/\/data-stream\.binance\.vision/.test(t) || /status of 429 \(Too Many Requests\)/.test(t) || /^Access to fetch at 'https:\/\/api\.coingecko\.com\/.*blocked by CORS policy/.test(t) || (/net::ERR_FAILED/.test(t) && /^https:\/\/api\.coingecko\.com\//.test(url));
page.on('console', (m) => m.type() === 'error' && !(expectCspBlock && /Content Security Policy/i.test(m.text())) && !externalNet(m.text(), m.location()?.url) && errors.push(m.text()));
page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
const ok = (c, msg) => { if (!c) { errors.push('ASSERT ' + msg); console.log('FALHOU:', msg); } else console.log('ok:', msg); };
const shot = (n) => page.screenshot({ path: `shots/${n}.png` });
const tab = (n) => page.getByRole('navigation', { name: 'Principal' }).getByRole('button', { name: n, exact: true }).click();
const seg = (n) => page.locator('.seg button', { hasText: n }).first().click();
const text = async () => (await page.locator('body').innerText()).replace(/ /g, ' ');
try {
  await page.goto('http://localhost:4173/');
  // onboarding
  await page.waitForSelector('.logomark');
  await shot('00-boas-vindas');
  await page.fill('input[name=saldo]', '2.500,00');
  await page.getByRole('button', { name: 'Continuar' }).click();
  await page.getByText('Agora não, entrar sem PIN').click();
  await page.waitForSelector('nav.nav');
  ok((await text()).includes('R$ 2.500,00'), 'saldo inicial aparece no painel');

  // salário
  await tab('Planejamento');
  await page.fill('input[name=salario]', '3500');
  await page.fill('input[name=dia]', '20');
  await page.getByRole('button', { name: 'Salvar plano' }).click();
  await page.waitForTimeout(600);

  // despesas: fixa recorrente 1500, variável 200
  await tab('Movimentações');
  const addTx = async (kind, desc, val, extra) => {
    await page.locator('.fab').click();
    await page.locator('.sheet select').first().selectOption(kind);
    await page.fill('input[name=descricao]', desc);
    await page.fill('input[name=valor]', val);
    if (extra) await extra();
    await page.getByRole('button', { name: 'Salvar', exact: true }).click();
    await page.waitForTimeout(500);
  };
  await addTx('fixa', 'Aluguel', '1.500,00');
  await addTx('variavel', 'Mercado', '200');
  ok((await text()).includes('R$ 1.700,00'), 'despesas do mês somam 1.700');
  await seg('Recorrentes');
  ok((await text()).includes('Aluguel'), 'despesa fixa virou recorrente');
  await seg('Calendário');
  await page.waitForTimeout(300);
  ok((await text()).includes('Contas e faturas no mês') && (await text()).includes('Aluguel'), 'calendário financeiro mostra as contas do mês');
  await shot('03b-calendario');
  await seg('Gráficos');
  await page.waitForTimeout(600);
  await shot('03-movimentacoes-graficos');
  // tocar numa categoria abre os lançamentos dela; marcar e mover
  await page.locator('.catrow').first().click();
  ok(await page.locator('.full').isVisible() && (await page.locator('.full .selrow').count()) > 0, 'categoria abre com os lançamentos');
  await page.locator('.full .selrow input[type=checkbox]').first().check();
  ok(await page.getByText(/Mover 1 para/).isVisible(), 'marcar mostra a troca de categoria');
  await page.waitForTimeout(300);
  await shot('03c-categoria');
  await page.locator('.full').getByRole('button', { name: 'Voltar', exact: true }).click();
  await page.getByRole('button', { name: 'Grupos' }).click();
  ok((await text()).includes('Moradia e contas'), 'gráficos por grupos');
  await page.getByRole('button', { name: 'Categorias', exact: true }).click();
  await seg('Recorrentes');
  await page.waitForTimeout(300);
  ok((await text()).includes('Parcelamentos em andamento'), 'recorrentes: assinaturas e parcelamentos');
  await shot('03d-recorrentes');
  await seg('Lançamentos');
  await shot('02-movimentacoes');
  // detalhe em tela própria
  await page.locator('.screen .group button.row').filter({ hasText: /−|\+/ }).first().click();
  ok(await page.getByRole('dialog', { name: 'Movimentação' }).isVisible(), 'detalhe da movimentação em tela própria');
  await page.waitForTimeout(600);
  await shot('02b-detalhe');
  await page.getByRole('dialog', { name: 'Movimentação' }).getByRole('button', { name: 'Voltar', exact: true }).click();
  // filtro por período
  await page.getByRole('button', { name: 'Filtros' }).click();
  await page.getByLabel('Período').selectOption('90');
  await page.getByRole('button', { name: 'Aplicar' }).click();
  ok(await page.getByRole('button', { name: /Últimos 90 dias/ }).isVisible(), 'filtro: últimos 90 dias');
  await page.getByRole('button', { name: 'Limpar filtros' }).click();

  // plano: 3500 - 1500 = 2000 → 20% 400, 20% 400, livre 1200, restante 1000
  await tab('Planejamento');
  let t = await text();
  ok(t.includes('R$ 400,00') && t.includes('R$ 1.200,00') && t.includes('R$ 1.000,00'), 'plano salarial: guardar 400, investir 400, livre 1.200, resta 1.000');
  await shot('06-planejamento-salario');

  // reserva
  await seg('Reservas');
  await page.locator('.fab').click();
  await page.fill('input[name=objetivo]', 'Reserva de emergência');
  await page.fill('input[name=meta]', '10.000');
  await page.fill('input[name=inicial]', '2.000');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: 'Depositar ou retirar' }).click();
  await page.fill('input[name=valor_reserva]', '500');
  await page.getByRole('button', { name: 'Confirmar' }).click();
  await page.waitForTimeout(400);
  t = await text();
  ok(t.includes('R$ 2.500,00 de R$ 10.000,00') && t.includes('25,0%'), 'reserva: 2.500 de 10.000 = 25%');
  await shot('07-reservas');

  // dívida
  await seg('Dívidas');
  await page.locator('.fab').click();
  await page.fill('input[name=divida]', 'Empréstimo pessoal');
  await page.fill('input[name=saldo_devedor]', '10.000');
  await page.fill('input[name=parcela]', '528,71');
  await page.fill('input[name=parcelas]', '24');
  await page.fill('input[name=juros]', '2');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await page.waitForTimeout(400);
  await page.locator('.row', { hasText: 'Empréstimo pessoal' }).click();
  await page.fill('input[name=nova_taxa]', '1,2');
  await page.waitForTimeout(300);
  t = await text();
  ok(t.includes('24 meses') && t.includes('Economia total'), 'simulações da dívida aparecem (24 meses, portabilidade)');
  await shot('08-divida-simulacoes');
  await page.getByRole('button', { name: 'Voltar', exact: true }).click();

  // investimentos
  await tab('Investimentos');
  await seg('Bolsa (B3)');
  const addOp = async (tk, type, q, p) => {
    await page.locator('.fab').click();
    await page.fill('input[name=ticker]', tk);
    await page.locator('.sheet select').first().selectOption(type);
    await page.fill('input[name=quantidade]', q);
    await page.fill('input[name=preco]', p);
    await page.fill('input[name=corretora]', 'XP');
    await page.getByRole('button', { name: 'Salvar', exact: true }).click();
    await page.waitForTimeout(400);
  };
  await addOp('ITSA4', 'acao', '100', '10,00');
  await addOp('MXRF11', 'fii', '200', '10,00');
  t = await text();
  ok(t.includes('R$ 3.000,00') && t.includes('sem cotação'), 'carteira: investido 3.000 e ativos marcados "sem cotação" (sem dados inventados)');
  ok(t.includes('Desempenho') && t.includes('CDI') && t.includes('IPCA'), 'bolsa: quadro de desempenho comparando com CDI e IPCA');
  await shot('04-investimentos');
  await seg('Visão geral');
  await page.waitForTimeout(400);
  t = await text();
  ok(t.includes('Seus investimentos hoje') && t.includes('Maiores posições') && t.includes('Fundos imobiliários'), 'visão geral dos investimentos');
  await shot('04a-visao-geral');
  await seg('Bolsa (B3)');
  // cripto: compra fracionada informando o total pago
  await seg('Cripto');
  await page.locator('.fab').click();
  await page.locator('.sheet select[name=moeda]').selectOption('bitcoin');
  await page.fill('input[name=quantidade]', '0,01');
  await page.fill('input[name=valor]', '3.000,00');
  t = await text();
  ok(t.includes('Preço por unidade: R$ 300.000,00'), 'cripto: total pago ÷ quantidade = preço por unidade');
  await page.fill('input[name=corretora]', 'Exchange');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await page.waitForTimeout(500);
  t = await text();
  ok(t.includes('Bitcoin') && t.includes('0,01 BTC') && t.includes('R$ 3.000,00') && t.includes('sem cotação'), 'cripto: 0,01 BTC por R$ 3.000, marcado "sem cotação"');
  await shot('04b-cripto');
  ok(t.includes('Mercado agora') && t.includes('Ethereum') && t.includes('Dogecoin'), 'cripto: mercado agora com as principais moedas');
  await page.locator('.row', { hasText: 'Bitcoin' }).first().click();
  t = await text();
  ok(t.includes('Preço médio') && t.includes('R$ 300.000,00'), 'cripto: detalhe com preço médio');
  await page.getByRole('button', { name: 'Voltar', exact: true }).click();
  // provento manual MXRF11 0,10 pagamento mês que vem
  await seg('Dividendos');
  await page.getByRole('button', { name: 'Cadastrar' }).click();
  await page.locator('.sheet select').first().selectOption({ label: 'MXRF11' });
  await page.fill('input[name=valor_cota]', '0,10');
  const d = new Date(); d.setMonth(d.getMonth() + 1, 15);
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-15`;
  await page.locator('.sheet input[type=date]').nth(1).fill(iso);
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await page.waitForTimeout(500);
  t = await text();
  ok(t.includes('R$ 20,00') && t.includes('anunciado') && t.includes('ITSA4'), 'previsão: 200 cotas × 0,10 = R$ 20,00 anunciado; ITSA4 sem histórico');
  await page.locator('.cal .has').first().scrollIntoViewIfNeeded();
  await shot('05-dividendos');
  t = await text();
  ok(t.includes('Recebido no mês') && t.includes('Aguardando confirmação') && t.includes('Pagamento previsto'), 'proventos: painel separa recebido de previsto; status "Pagamento previsto"');
  await page.locator('.divmain', { hasText: 'MXRF11' }).first().click();
  t = await text();
  ok(t.includes('Quantidade elegível') && t.includes('informado por você') && t.includes('Recebi') && t.includes('Cancelar'), 'proventos: detalhe com quantidade elegível, origem e ações');
  await page.locator('.divdetail').scrollIntoViewIfNeeded();
  await shot('05b-proventos-historico');
  await seg('Bolsa (B3)');
  t = await text();
  ok(t.includes('Rentabilidade total') && t.includes('Proventos futuros') && t.includes('Patrimônio atual'), 'bolsa: rentabilidade total separando patrimônio, recebido e futuro');
  await seg('Dividendos');

  // chat
  await tab('Grefinacia AI');
  await page.waitForTimeout(300);
  await shot('09a-ai-inicio');
  await page.getByText('Quanto posso gastar até o próximo salário?').click();
  await page.waitForTimeout(500);
  t = await text();
  ok(t.includes('R$ 1.000,00') && t.includes('Livre no mês'), 'chat responde com R$ 1.000,00 e mostra o cálculo');
  await page.fill('.composer input', 'Posso comprar uma moto de R$ 15.000?');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  ok((await text()).includes('Valor da compra: R$ 15.000,00'), 'chat analisa compra com valor');
  await shot('09-grefinacia-ai');
  await page.fill('.composer input', 'Como fica meu saldo nos próximos meses?');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  t = await text();
  ok(t.includes('Saldo de hoje') && t.includes('Gasto do dia a dia estimado'), 'chat responde a previsão de caixa com a conta');
  await seg('Raio-X');
  await page.waitForTimeout(400);
  t = await text();
  ok(t.includes('Previsão de caixa') && t.includes('Cobranças em dobro') && t.includes('Assinaturas e cobranças mensais') && t.includes('Raio-X da carteira'), 'Raio-X: previsão, cobranças em dobro, assinaturas e carteira');
  await shot('09b-raio-x');

  // comparador de empréstimos
  await tab('Planejamento');
  await seg('Dívidas');
  await page.getByRole('button', { name: /Comparar empréstimos/ }).click();
  await page.waitForTimeout(400); // animação de entrada da tela
  await page.fill('input[name=taxa_0]', '2');
  await page.fill('input[name=taxa_1]', '3');
  await page.fill('input[name=tarifas_1]', '0');
  t = await text();
  ok(t.includes('R$ 945,60') && t.includes('menor custo efetivo') && t.includes('CET estimado'), 'comparador: 10 mil em 12× a 2% = R$ 945,60 e aponta o menor CET');
  await shot('10-comparador');
  await page.getByRole('button', { name: 'Voltar', exact: true }).click();

  // importar extrato (CSV) com prévia e desfazer
  await tab('Movimentações');
  await page.getByRole('button', { name: 'Importar extrato' }).click();
  await page.waitForTimeout(400);
  const csv = 'Data;Histórico;Descrição;Valor\n02/11/2026;Pix enviado;Padaria Pão Quente;-12,50\n03/11/2026;Compra;UBER *TRIP;-23,50\n04/11/2026;Pagamento de fatura;Cartão;-500,00\n';
  await page.locator('input[type=file]').setInputFiles({ name: 'extrato.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8') });
  await page.waitForTimeout(400);
  t = await text();
  ok(t.includes('Importar 2 lançamentos') && t.includes('Pagamento de fatura') && t.includes('UBER *TRIP'), 'importação: prévia com 2 marcados e pagamento de fatura desmarcado');
  ok((await page.locator('select[aria-label="Categoria de Compra - UBER *TRIP"]').inputValue()) === 'transporte', 'importação: Uber sugerido como Transporte');
  await shot('11-importar');
  await page.getByRole('button', { name: 'Importar 2 lançamentos' }).click();
  await page.waitForTimeout(500);
  t = await text();
  ok(t.includes('Importações anteriores') && t.includes('extrato.csv') && t.includes('Desfazer'), 'importação: aparece no histórico com Desfazer');
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: /Desfazer/ }).click();
  await page.waitForTimeout(500);
  ok((await text()).includes('desfeita'), 'importação: desfeita');
  // extrato em PDF: gera um PDF de verdade e lê com o pdf.js dentro do app (worker sob a CSP)
  {
    const p2 = await page.context().newPage();
    await p2.setContent('<div style="font:14px sans-serif">Extrato da conta<br>16 de novembro de 2026 Saldo do dia: R$ 3,77<br>Pix enviado: Padaria Central -R$ 18,90 R$ 3,77<br>Pix recebido: Fulano R$ 50,00 R$ 53,77</div>');
    const pdf = await p2.pdf();
    await p2.close();
    await page.locator('input[type=file]').setInputFiles({ name: 'extrato.pdf', mimeType: 'application/pdf', buffer: pdf });
    await page.waitForTimeout(1500);
    t = await text();
    ok(t.includes('Padaria Central') && t.includes('Importar 2 lançamentos'), 'importação: extrato em PDF lido no aparelho');
    await shot('11b-importar-pdf');
  }
  await page.getByRole('button', { name: 'Voltar', exact: true }).click();

  // Etapa 1b.1: salário pelo banco — sugere, só associa depois de você confirmar, mostra o histórico e desfaz
  {
    const pad = (x) => String(x).padStart(2, '0');
    // a data vem do navegador (fuso de São Paulo, o mesmo do app), não do Node
    const [yy, mm] = await page.evaluate(() => [new Date().getFullYear(), new Date().getMonth()]);
    const now = new Date(yy, mm, 1);
    const prev = new Date(yy, mm - 1, 1);
    const br = (d) => `01/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
    const csvSal = `Data;Histórico;Descrição;Valor\n${br(prev)};Pix recebido;ACME LTDA 12.345.678/0001-90;3.900,00\n${br(now)};Pix recebido;ACME LTDA 12.345.678/0001-90;3.900,00\n`;
    await tab('Movimentações');
    await page.getByRole('button', { name: 'Importar extrato' }).click();
    await page.waitForTimeout(400);
    await page.locator('input[type=file]').setInputFiles({ name: 'salario.csv', mimeType: 'text/csv', buffer: Buffer.from(csvSal, 'utf8') });
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: /^Importar \d+ lançamentos?$/ }).click();
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: 'Voltar', exact: true }).click();
    await tab('Início');
    await page.waitForTimeout(300);
    t = await text();
    ok(t.includes('Este crédito é o seu salário?') && !t.includes('Salário pelo banco'), 'salário: sugere o crédito e não classifica sozinho');
    await page.getByText('Este crédito é o seu salário?').click();
    await page.waitForTimeout(200);
    t = await text();
    ok(t.includes('Visto em') && t.includes('2 meses') && t.includes('Não é salário'), 'salário: mostra a identificação para confirmar');
    await shot('12-salario-confirmar');
    await page.locator('.sheet').getByRole('button', { name: 'Sim, é meu salário' }).click();
    await page.waitForTimeout(600);
    ok(!(await text()).includes('Este crédito é o seu salário?'), 'salário: depois de confirmar, a sugestão some');
    await tab('Planejamento');
    await seg('Salário');
    await page.waitForTimeout(300);
    t = await text();
    ok(t.includes('Salário pelo banco') && t.includes('Associações') && t.includes('automática') && t.includes('Desfazer'), 'salário: histórico da associação com Desfazer');
    await shot('13-salario-banco');
    await page.locator('.card', { hasText: 'Salário pelo banco' }).getByRole('button', { name: 'Desfazer' }).click();
    await page.locator('.sheet').getByRole('button', { name: 'Desfazer' }).click();
    await page.waitForTimeout(500);
    t = await text();
    ok(t.includes('desfeita') && t.includes('Associar de novo'), 'salário: desfazer devolve a previsão e permite associar de novo');
    await page.getByRole('button', { name: 'Associar um crédito à mão' }).click();
    await page.waitForTimeout(200);
    t = await text();
    ok(t.includes('Associar um crédito') && t.includes('de qualquer valor') && t.includes('R$ 3.900,00'), 'salário: escolha à mão lista os créditos do banco, sem valor mínimo');
    await shot('14-salario-escolher');
    await page.locator('.sheet').getByRole('button', { name: 'Fechar' }).click().catch(() => page.keyboard.press('Escape'));
    // 1.29.3: sem dúvida aberta no mês, o atalho "Seu salário já caiu?" continua no Início
    await tab('Início');
    await page.waitForTimeout(300);
    t = await text();
    ok(t.includes('Seu salário já caiu?') && !t.includes('Dúvida sobre o salário'), 'salário: sem dúvida aberta, o Início oferece "Seu salário já caiu?"');
  }

  // Etapa 1a: cartão, compra parcelada, fatura em destaque, sem Pagar antes de fechar, excluir "todas", aviso de pagamento de fatura
  {
    await tab('Início');
    await page.getByRole('button', { name: 'Ajustes' }).click();
    await page.getByRole('button', { name: '+ Adicionar cartão' }).click();
    await page.fill('input[name=cartao]', 'Cartão Teste');
    await page.fill('input[name=fechamento]', '30');
    await page.fill('input[name=vencimento]', '7');
    await page.locator('.sheet').getByRole('button', { name: 'Salvar' }).click();
    await page.waitForTimeout(300);
    await page.getByRole('dialog', { name: 'Ajustes' }).getByRole('button', { name: 'Voltar', exact: true }).click();
    await tab('Movimentações');
    await page.locator('.fab').click();
    await page.getByLabel('Tipo').selectOption('parcelada');
    await page.fill('input[name=valor]', '100,00');
    await page.getByLabel('Descrição').fill('Geladeira');
    await page.getByLabel('Forma de pagamento').selectOption('credito');
    await page.getByLabel('Número de parcelas').fill('3');
    await page.locator('.sheet').getByRole('button', { name: 'Salvar' }).click();
    await page.waitForTimeout(400);
    t = await text();
    ok(t.includes('Fatura Cartão Teste') && t.includes('Ver todas as faturas') && t.includes('3 faturas'), 'faturas: só a próxima em destaque e "Ver todas" (3 faturas)');
    await page.getByRole('button', { name: /Ver todas as faturas/ }).click();
    await page.waitForTimeout(400);
    t = await text();
    ok(t.includes('Fechamento') && /Aberta|Futura/.test(t) && (await page.getByRole('button', { name: /^Pagar/ }).count()) === 0, 'faturas: aberta/futura sem botão Pagar');
    await shot('03e-faturas');
    await page.getByRole('dialog', { name: 'Faturas' }).getByRole('button', { name: 'Voltar', exact: true }).click();
    await page.locator('.screen .group button.row', { hasText: 'Geladeira' }).first().click();
    await page.getByRole('dialog', { name: 'Movimentação' }).getByRole('button', { name: 'Excluir', exact: true }).last().click();
    await page.getByRole('radio', { name: /Todas as parcelas/ }).click();
    ok(await page.getByText(/3 lançamentos · R\$\s300,00/).first().isVisible(), 'excluir: mostra quantos e quanto antes de confirmar');
    await shot('03f-excluir');
    await page.getByRole('button', { name: 'Excluir 3' }).click();
    await page.waitForTimeout(400);
    ok(!(await text()).includes('Geladeira'), 'excluir: "todas as parcelas" apaga as 3');
    await page.locator('.fab').click();
    await page.fill('input[name=valor]', '50,00');
    await page.getByLabel('Descrição').fill('Total do cartão teste');
    await page.locator('.sheet').getByRole('button', { name: 'Salvar' }).click();
    await page.waitForTimeout(200);
    ok((await text()).includes('Isso parece o pagamento da fatura'), 'aviso: pagamento de fatura lançado como gasto');
    await page.getByRole('button', { name: 'Lançar mesmo assim' }).click();
    await page.locator('.sheet').getByRole('button', { name: 'Salvar' }).click();
    await page.waitForTimeout(400);
    ok((await text()).includes('parece pagamento de fatura'), 'revisão: lançamento suspeito aparece em Movimentações');
    await page.getByRole('button', { name: /parece pagamento de fatura/ }).click();
    await page.locator('.sheet').getByRole('button', { name: 'Excluir', exact: true }).click();
    await page.waitForTimeout(400);
    ok((await text()).includes('Tudo revisado'), 'revisão: excluído com cópia de segurança');
    await page.locator('.sheet').getByRole('button', { name: /Fechar/ }).first().click().catch(() => page.keyboard.press('Escape'));
    await page.waitForTimeout(300);
  }

  // relatórios
  await tab('Planejamento');
  await seg('Relatórios');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Relatório mensal em PDF/ }).click()]);
  const path = await dl.path();
  const { statSync, readFileSync } = await import('node:fs');
  ok(readFileSync(path).subarray(0, 5).toString() === '%PDF-' && statSync(path).size > 2000, 'PDF de fechamento gerado');
  await shot('10-relatorios');
  await seg('Liberdade');
  await page.waitForTimeout(500);
  await shot('11-liberdade');
  ok((await text()).includes('Meu futuro') && (await text()).includes('Para chegar a R$ 1 milhão'), 'liberdade: meu futuro e R$ 1 milhão');
  await seg('Desafios');
  await page.getByRole('button', { name: /7 dias sem comer fora/ }).click();
  await page.waitForTimeout(400);
  ok((await text()).includes('7 dias sem alimentação fora'), 'desafio começou');
  await shot('11b-desafios');

  // início + notificações planejadas
  await tab('Início');
  await page.waitForTimeout(900);
  await shot('01-inicio');
  // resto do Início (a tela rola dentro de .screen)
  for (const [i, y] of [[2, 900], [3, 1800], [4, 2700], [5, 3600]]) {
    await page.evaluate((top) => document.querySelector('.screen')?.scrollTo(0, top), y);
    await page.waitForTimeout(250);
    await shot(`01-inicio-${i}`);
  }
  await page.evaluate(() => document.querySelector('.screen')?.scrollTo(0, 0));
  t = await text();
  ok(t.includes('Patrimônio total') && t.includes('Dívidas') && t.includes('R$ 10.000,00') && t.includes('Saúde financeira'), 'painel mostra patrimônio, dívidas e saúde financeira');
  // ocultar valores (olho) e mostrar de novo
  await page.getByRole('button', { name: 'Ocultar valores' }).click();
  ok((await page.evaluate(() => document.documentElement.dataset.hide)) === '1', 'olho oculta os valores');
  await page.getByRole('button', { name: 'Mostrar valores' }).click();
  ok(t.includes('Gastos de') && t.includes('Previsão de'), 'início mostra gastos do mês e previsão do mês que vem');
  // aba Dólar: conta em dólar e ETF
  await seg('US$ Dólar');
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: 'Adicionar', exact: true }).click();
  await page.locator('.sheet input').nth(0).fill('Conta Global Inter');
  await page.locator('.sheet input').nth(1).fill('250,00');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await page.waitForTimeout(300);
  t = await text();
  ok(t.includes('Total em dólar') && t.includes('$250.00'), 'aba Dólar soma a conta em dólar');
  await shot('01b-dolar');
  // renda fixa em dólar (Porquinho): vencimento e estimativa
  await page.getByRole('button', { name: 'Adicionar', exact: true }).click();
  await page.locator('.sheet select').first().selectOption('deposito');
  await page.getByLabel('Nome').fill('TD Meu Porquinho 90 dias');
  await page.getByLabel('Valor de hoje (US$)').fill('10,95');
  await page.getByLabel('Valor aplicado (US$)').fill('10,90');
  await page.getByLabel('Rentabilidade (% ao ano)').fill('3,8');
  await page.getByLabel('Aplicação').fill('2026-10-05');
  await page.getByLabel('Vencimento').fill('2027-01-03');
  await page.getByRole('button', { name: 'Salvar' }).click();
  await page.waitForTimeout(300);
  t = await text();
  ok(t.includes('03/01/2027') && t.includes('Rendeu até agora') && t.includes('No vencimento'), 'Porquinho: vencimento, rendimento e estimativa');
  await page.locator('.deposit').scrollIntoViewIfNeeded();
  await shot('01c-porquinho');
  await seg('R$ Reais');
  // tema claro + persistência
  await page.getByRole('button', { name: 'Ajustes' }).click();
  await seg('Claro');
  ok((await page.evaluate(() => document.documentElement.dataset.theme)) === 'light', 'tema claro aplicado');
  await page.getByRole('switch', { name: 'IA no aparelho (Gemini Nano)' }).scrollIntoViewIfNeeded();
  await page.getByRole('switch', { name: 'IA no aparelho (Gemini Nano)' }).click();
  await page.waitForTimeout(400);
  t = await text();
  ok(t.includes('Só funciona no app Android') && t.includes('métricas de uso'), 'Gemini Nano: opção com aviso de métricas; no navegador avisa que é só no Android');
  await shot('12-gemini-nano');
  await page.locator('.kv', { hasText: 'Conexão bancária (Meu Pluggy)' }).getByRole('button', { name: 'Abrir' }).click();
  await page.waitForTimeout(400);
  t = await text();
  ok(t.includes('Chaves da sua aplicação na Pluggy') && t.includes('Um Item ID por banco'.replace('Um', 'um')) && t.includes('No navegador a conexão não funciona'), 'conexão bancária: tela com chaves, bancos e aviso de que só funciona no Android');
  await page.fill('input[name=pluggy_item]', 'nao-e-um-id');
  await page.getByRole('button', { name: 'Adicionar banco' }).click();
  await page.waitForTimeout(300);
  ok((await text()).includes('O Item ID tem o formato'), 'conexão bancária: recusa Item ID em formato errado');
  await shot('13-conexao-bancaria');
  await page.getByRole('button', { name: 'Voltar', exact: true }).last().click(); // fecha a tela de cima
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: 'Voltar', exact: true }).click();
  await page.waitForTimeout(500);
  await shot('12-inicio-claro');
  await page.reload();
  await page.waitForSelector('nav.nav');
  await page.waitForTimeout(500);
  t = await text();
  ok(t.includes('Patrimônio total') && t.includes('R$ 10.000,00') && (await page.evaluate(() => document.documentElement.dataset.theme)) === 'light', 'dados e tema persistem após recarregar');
  // segurança: a política de conteúdo está no app compilado e bloqueia script embutido e eval
  const csp = await page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '');
  ok(csp.includes("script-src 'self'") && !csp.includes('unsafe-eval') && csp.includes("object-src 'none'"), 'CSP presente, sem eval e sem plugins');
  expectCspBlock = true;
  // as tentativas rodam num setTimeout, fora da chamada de depuração do Playwright (que ignora a CSP para eval)
  await page.evaluate(() => {
    setTimeout(() => {
      const el = document.createElement('script');
      el.textContent = 'window.__inlineRan = true';
      document.head.appendChild(el);
      try { window.__evalRan = (0, eval)('1 + 1') === 2; } catch { window.__evalRan = false; }
      window.__cspChecked = true;
    }, 0);
  });
  await page.waitForFunction(() => window.__cspChecked === true);
  const tried = await page.evaluate(() => ({ inline: window.__inlineRan === true, evalRan: window.__evalRan === true }));
  await page.waitForTimeout(200);
  expectCspBlock = false;
  ok(!tried.inline, 'script embutido é bloqueado pela CSP');
  ok(!tried.evalRan, 'eval é bloqueado pela CSP');
  // overflow horizontal
  ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'sem rolagem horizontal em 412px');
  // celular pequeno (360px) e "reduzir movimento": nada vaza para os lados em nenhuma aba
  await page.setViewportSize({ width: 360, height: 760 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const name of ['Início', 'Movimentações', 'Investimentos', 'Grefinacia AI', 'Planejamento']) {
    await tab(name);
    await page.waitForTimeout(250);
    const wide = await page.evaluate(() => {
      const vw = window.innerWidth;
      return [...document.querySelectorAll('.screen *')].filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0) return false;
        // faixas que rolam de propósito (abas, atalhos, mercado) ficam de fora
        if (el.closest('.seg, .shortcuts, .mstrip, .chips, .qchips')) return false;
        return r.right > vw + 1;
      }).map((el) => el.className || el.tagName).slice(0, 3);
    });
    ok(wide.length === 0, `360px sem vazamento em ${name}${wide.length ? ': ' + wide.join(', ') : ''}`);
  }
  await tab('Início');
  await shot('99-inicio-360');
} catch (e) { errors.push('EXCEPTION ' + e.message); await shot('erro'); }

// 1.29.3, parte 2 (D2): variação da descrição aprendida só com a sua confirmação; desfazer quem ensinou apaga a variação
// e deixa as associações que dependeram dela como "Precisa revisar" (nada é desfeito sozinho). Navegador separado, com a
// data simulada (dezembro → janeiro) e dados fictícios.
try {
  const ctx2 = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  let p2;
  const open2 = async (iso) => {
    if (p2) await p2.close();
    p2 = await ctx2.newPage();
    p2.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
    await p2.clock.setFixedTime(new Date(iso));
    await p2.goto('http://localhost:4173/');
  };
  const tab2 = (n) => p2.getByRole('navigation', { name: 'Principal' }).getByRole('button', { name: n, exact: true }).click();
  const text2 = async () => (await p2.locator('body').innerText()).replace(/ /g, ' ');
  const card2 = () => p2.locator('.card', { hasText: 'Salário pelo banco' });
  const salaryTab = async () => { await tab2('Planejamento'); await p2.locator('.seg button', { hasText: 'Salário' }).first().click(); await p2.waitForTimeout(400); };
  const import2 = async (csv) => {
    await tab2('Movimentações');
    await p2.getByRole('button', { name: 'Importar extrato' }).click();
    await p2.waitForTimeout(400);
    await p2.locator('input[type=file]').setInputFiles({ name: 'v.csv', mimeType: 'text/csv', buffer: Buffer.from('Data;Histórico;Descrição;Valor\n' + csv, 'utf8') });
    await p2.waitForTimeout(500);
    // o importador deixa desmarcado o crédito que parece a previsão "Salário" do mesmo dia: marcar à mão
    for (const cb of await p2.locator('.improw input[type=checkbox]').all()) if (!(await cb.isChecked())) await cb.check();
    await p2.getByRole('button', { name: /^Importar \d+ lançamentos?$/ }).click();
    await p2.waitForTimeout(600);
    await p2.getByRole('button', { name: 'Voltar', exact: true }).click();
  };
  await open2('2026-12-07T15:00:00-03:00');
  await p2.waitForSelector('.logomark');
  await p2.fill('input[name=saldo]', '1.000,00');
  await p2.getByRole('button', { name: 'Continuar' }).click();
  await p2.getByText('Agora não, entrar sem PIN').click();
  await p2.waitForSelector('nav.nav');
  await import2('05/10/2026;Pix recebido;Salario ALFA ALIMENTOS S.A.;3.900,00\n05/11/2026;Pix recebido;Salario ALFA ALIMENTOS S.A.;3.900,00\n05/12/2026;Pix recebido;ALFA ALIMENT;3.900,00\n');
  await tab2('Início');
  await p2.getByText('Este crédito é o seu salário?').click();
  await p2.fill('input[name=dia-banco]', '5');
  await p2.locator('.sheet').getByRole('button', { name: 'Sim, é meu salário' }).click();
  await p2.waitForTimeout(900);
  await p2.getByText('Dúvida sobre o salário').click();
  await p2.waitForTimeout(300);
  ok((await text2()).includes('o app aprende esta descrição como o mesmo pagador'), 'variação: a dúvida avisa que confirmar ensina a descrição');
  await p2.locator('.sheet .rowbtn', { hasText: 'ALIMENT' }).first().click();
  await p2.waitForTimeout(900);
  await salaryTab();
  ok((await card2().innerText()).includes('Descrição aprendida'), 'variação: aprendida só depois da sua confirmação');
  await open2('2027-01-06T15:00:00-03:00');
  await p2.waitForSelector('nav.nav');
  await import2('05/01/2027;Pix recebido;ALFA ALIMENT;3.900,00\n');
  await open2('2027-01-06T15:10:00-03:00'); // a conferência do salário roda ao abrir o app (e após a sincronização com o banco)
  await p2.waitForSelector('nav.nav');
  await salaryTab();
  ok((await card2().innerText()).includes('automática (descrição aprendida)'), 'variação: o mês seguinte associa sozinho pela descrição aprendida');
  await card2().locator('.kv', { hasText: 'Dezembro' }).getByRole('button', { name: 'Desfazer' }).click();
  await p2.locator('.sheet').getByRole('button', { name: 'Desfazer' }).click();
  await p2.waitForTimeout(900);
  let c2 = await card2().innerText();
  ok(c2.includes('Precisa revisar') && !c2.includes('Descrição aprendida'), 'variação: desfazer quem ensinou apaga a descrição e marca o mês seguinte "Precisa revisar" sem desfazer');
  await card2().getByRole('button', { name: 'Revisar' }).click();
  await p2.locator('.sheet').getByRole('button', { name: 'Manter' }).click();
  await p2.waitForTimeout(900);
  c2 = await card2().innerText();
  ok(!c2.includes('Precisa revisar') && c2.includes('revisada: mantida por você') && !c2.includes('Descrição aprendida'), 'variação: "Manter" fica com a associação e não recria a descrição');
  await ctx2.close();
} catch (e) { errors.push('EXCEPTION (variação) ' + e.message); }

// 1.29.3, parte 3 (D3): 13º marcado à mão (o lançamento do banco não muda), nunca vira salário, fora do "Livre para
// gastar" por padrão com opção para incluir; desmarcar. Navegador separado, data simulada (19/12) e dados fictícios.
try {
  const ctx3 = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  const p3 = await ctx3.newPage();
  p3.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  await p3.clock.setFixedTime(new Date('2026-12-19T15:00:00-03:00'));
  await p3.goto('http://localhost:4173/');
  const tab3 = (n) => p3.getByRole('navigation', { name: 'Principal' }).getByRole('button', { name: n, exact: true }).click();
  const text3 = async () => (await p3.locator('body').innerText()).replace(/ /g, ' ');
  const card13 = () => p3.locator('.card', { hasText: '13º salário' });
  const division = async () => (await p3.locator('.card', { hasText: 'Divisão de' }).innerText()).replace(/ /g, ' ');
  const salaryTab3 = async () => { await tab3('Planejamento'); await p3.locator('.seg button', { hasText: 'Salário' }).first().click(); await p3.waitForTimeout(400); };
  const openTx = async (desc) => { await tab3('Movimentações'); await p3.waitForTimeout(300); await p3.locator('.screen .group button.row', { hasText: desc }).first().click(); await p3.waitForTimeout(300); };
  const back3 = () => p3.getByRole('button', { name: 'Voltar', exact: true }).click();
  await p3.waitForSelector('.logomark');
  await p3.fill('input[name=saldo]', '1.000,00');
  await p3.getByRole('button', { name: 'Continuar' }).click();
  await p3.getByText('Agora não, entrar sem PIN').click();
  await p3.waitForSelector('nav.nav');
  await tab3('Movimentações');
  await p3.getByRole('button', { name: 'Importar extrato' }).click();
  await p3.waitForTimeout(400);
  await p3.locator('input[type=file]').setInputFiles({ name: 'v.csv', mimeType: 'text/csv', buffer: Buffer.from('Data;Histórico;Descrição;Valor\n05/10/2026;Pix recebido;Salario ALFA ALIMENTOS S.A.;3.900,00\n05/11/2026;Pix recebido;Salario ALFA ALIMENTOS S.A.;3.900,00\n05/12/2026;Pix recebido;Salario ALFA ALIMENTOS S.A.;3.900,00\n18/12/2026;Pix recebido;13 SALARIO ALFA ALIMENTOS;1.600,00\n', 'utf8') });
  await p3.waitForTimeout(500);
  for (const cb of await p3.locator('.improw input[type=checkbox]').all()) if (!(await cb.isChecked())) await cb.check();
  await p3.getByRole('button', { name: /^Importar \d+ lançamentos?$/ }).click();
  await p3.waitForTimeout(600);
  await back3();
  await tab3('Início');
  await p3.getByText('Este crédito é o seu salário?').click();
  await p3.fill('input[name=dia-banco]', '5');
  await p3.locator('.sheet').getByRole('button', { name: 'Sim, é meu salário' }).click();
  await p3.waitForTimeout(900);
  await salaryTab3();
  ok((await p3.locator('.card', { hasText: 'Salário pelo banco' }).innerText()).includes('Salario ALFA ALIMENTOS S.A.'), '13º: o nome do pagador sugerido não vem do crédito "13 SALARIO"');
  ok((await card13().count()) === 1 && (await card13().innerText()).includes('Marcar um crédito como 13º'), '13º: cartão "13º salário" em Planejar → Salário');
  ok((await division()).includes('Receita recebida: R$ 5.500,00'), '13º: sem marcação, o crédito "13 SALARIO" contava como salário (R$ 5.500,00 no plano)');
  // marcar pelo detalhe do lançamento (dica porque a descrição fala em 13º; nada é marcado sozinho)
  await openTx('13 SALARIO');
  ok((await text3()).includes('A descrição fala em 13º'), '13º: dica no detalhe quando a descrição fala em 13º');
  await p3.getByRole('button', { name: 'Marcar como 13º' }).click();
  await p3.waitForTimeout(300);
  ok(await p3.locator('.sheet').getByRole('button', { name: 'Marcar como 13º' }).isDisabled(), '13º: a parcela não vem escolhida (nada pelo valor ou pela data)');
  await p3.locator('.sheet .seg button', { hasText: '2ª parcela' }).click();
  await p3.screenshot({ path: 'shots/p3-marcar-13.png' });
  await p3.locator('.sheet').getByRole('button', { name: 'Marcar como 13º' }).click();
  await p3.waitForTimeout(800);
  let t3 = await text3();
  ok(t3.includes('2ª parcela do 13º de 2026') && t3.includes('+R$ 1.600,00'), '13º: marcado; o lançamento do banco continua igual (+R$ 1.600,00)');
  await back3();
  // o salário associado não oferece marcar como 13º
  await openTx('Salario ALFA ALIMENTOS');
  ok(!(await text3()).includes('Marcar como 13º'), '13º: o crédito associado ao salário não oferece "Marcar como 13º"');
  await back3();
  await salaryTab3();
  let d3 = await division();
  ok(d3.includes('Receita recebida: R$ 3.900,00') && d3.includes('13º de R$ 1.600,00 fora do Livre para gastar'), '13º: fora do Livre para gastar por padrão (plano com o salário, R$ 3.900,00)');
  ok((await card13().innerText()).includes('2ª parcela do 13º de 2026'), '13º: marcação listada no cartão');
  ok((await p3.locator('.card', { hasText: 'Salário pelo banco' }).innerText()).includes('Dezembro'), '13º: a associação do salário de dezembro continua');
  await card13().scrollIntoViewIfNeeded();
  await p3.screenshot({ path: 'shots/p3-cartao-13.png' });
  await p3.getByRole('switch', { name: 'Incluir o 13º no Livre para gastar' }).click();
  await p3.waitForTimeout(500);
  d3 = await division();
  ok(d3.includes('R$ 5.500,00') && d3.includes('de 13º)'), '13º: com a opção ligada, entra uma vez no Livre para gastar');
  await tab3('Início');
  await p3.waitForTimeout(300);
  ok((await text3()).includes('com o 13º'), '13º: o Início avisa que o Livre para gastar inclui o 13º');
  await salaryTab3();
  await p3.getByRole('switch', { name: 'Incluir o 13º no Livre para gastar' }).click();
  await p3.waitForTimeout(500);
  await card13().getByRole('button', { name: 'Desmarcar' }).click();
  await p3.locator('.sheet').getByRole('button', { name: 'Desmarcar' }).click();
  await p3.waitForTimeout(800);
  ok((await card13().innerText()).includes('desmarcado') && (await division()).includes('R$ 5.500,00'), '13º: desmarcar volta o crédito a ser receita comum (fica no histórico)');
  await ctx3.close();
  // "É o 13º?" dentro da dúvida do salário: Cancelar volta para a dúvida; marcar resolve a dúvida sem associar
  const ctx4 = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  const p4 = await ctx4.newPage();
  p4.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  await p4.clock.setFixedTime(new Date('2026-12-07T15:00:00-03:00'));
  await p4.goto('http://localhost:4173/');
  const tab4 = (n) => p4.getByRole('navigation', { name: 'Principal' }).getByRole('button', { name: n, exact: true }).click();
  await p4.waitForSelector('.logomark');
  await p4.fill('input[name=saldo]', '1.000,00');
  await p4.getByRole('button', { name: 'Continuar' }).click();
  await p4.getByText('Agora não, entrar sem PIN').click();
  await p4.waitForSelector('nav.nav');
  await tab4('Movimentações');
  await p4.getByRole('button', { name: 'Importar extrato' }).click();
  await p4.waitForTimeout(400);
  await p4.locator('input[type=file]').setInputFiles({ name: 'v.csv', mimeType: 'text/csv', buffer: Buffer.from('Data;Histórico;Descrição;Valor\n05/10/2026;Pix recebido;Salario ALFA ALIMENTOS S.A.;3.900,00\n05/11/2026;Pix recebido;Salario ALFA ALIMENTOS S.A.;3.900,00\n04/12/2026;Pix recebido;ALFA ALIMENT;3.900,00\n', 'utf8') });
  await p4.waitForTimeout(500);
  for (const cb of await p4.locator('.improw input[type=checkbox]').all()) if (!(await cb.isChecked())) await cb.check();
  await p4.getByRole('button', { name: /^Importar \d+ lançamentos?$/ }).click();
  await p4.waitForTimeout(600);
  await p4.getByRole('button', { name: 'Voltar', exact: true }).click();
  await tab4('Início');
  await p4.getByText('Este crédito é o seu salário?').click();
  await p4.fill('input[name=dia-banco]', '5');
  await p4.locator('.sheet').getByRole('button', { name: 'Sim, é meu salário' }).click();
  await p4.waitForTimeout(900);
  await p4.getByText('Dúvida sobre o salário').click();
  await p4.waitForTimeout(300);
  await p4.locator('.sheet').getByRole('button', { name: 'É o 13º? Marcar como 13º' }).click();
  await p4.waitForTimeout(300);
  ok((await p4.locator('.sheet header h2').innerText()) === 'Marcar como 13º', '13º: a dúvida do salário oferece "É o 13º?"');
  await p4.locator('.sheet').getByRole('button', { name: 'Cancelar' }).click();
  await p4.waitForTimeout(300);
  ok((await p4.locator('.sheet header h2').innerText()).startsWith('Salário de'), '13º: Cancelar volta para a dúvida (nada muda)');
  await p4.locator('.sheet').getByRole('button', { name: 'É o 13º? Marcar como 13º' }).click();
  await p4.locator('.sheet .seg button', { hasText: '1ª parcela' }).click();
  await p4.locator('.sheet').getByRole('button', { name: 'Marcar como 13º' }).click();
  await p4.waitForTimeout(900);
  ok((await p4.locator('.sheet').count()) === 0 && !(await p4.locator('body').innerText()).includes('Dúvida sobre o salário'), '13º: marcado na dúvida, a dúvida some e nada é associado ao salário');
  await tab4('Planejamento');
  await p4.locator('.seg button', { hasText: 'Salário' }).first().click();
  await p4.waitForTimeout(400);
  const sb = await p4.locator('.card', { hasText: 'Salário pelo banco' }).innerText();
  ok(!sb.includes('Associações') && (await p4.locator('.card', { hasText: '13º salário' }).innerText()).includes('1ª parcela do 13º de 2026'), '13º: sem associação de salário; marcação listada');
  await ctx4.close();
} catch (e) { errors.push('EXCEPTION (13º) ' + e.message); }

// 1.29.3, parte 4: "Previsto (não é dinheiro recebido)" em Movimentações nos meses futuros, só leitura, com a mesma
// conta da Previsão de caixa do Raio-X. Navegador separado, data simulada (07/12) e dados fictícios.
try {
  const ctx5 = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  const p5 = await ctx5.newPage();
  p5.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  await p5.clock.setFixedTime(new Date('2026-12-07T15:00:00-03:00'));
  await p5.goto('http://localhost:4173/');
  const tab5 = (n) => p5.getByRole('navigation', { name: 'Principal' }).getByRole('button', { name: n, exact: true }).click();
  const text5 = async () => (await p5.locator('body').innerText()).replace(/ /g, ' ');
  const area = () => p5.locator('section.card', { hasText: 'Previsto (não é dinheiro recebido)' });
  const kvVal = async (label) => (await area().locator('.kv', { hasText: label }).locator('b').innerText()).replace(/ /g, ' ');
  const next = async (k = 1) => { for (let i = 0; i < k; i++) await p5.getByRole('button', { name: 'Próximo mês' }).click(); await p5.waitForTimeout(250); };
  const flow = async (label) => (await p5.locator('.flow-row', { hasText: label }).first().locator('.num').innerText()).replace(/ /g, ' ');
  const txCount = () => p5.evaluate(() => new Promise((res) => { const r = indexedDB.open('grefinacia'); r.onsuccess = () => { const q = r.result.transaction('transactions').objectStore('transactions').count(); q.onsuccess = () => { res(q.result); r.result.close(); }; }; r.onerror = () => res(-1); }));
  await p5.waitForSelector('.logomark');
  await p5.fill('input[name=saldo]', '1.000,00');
  await p5.getByRole('button', { name: 'Continuar' }).click();
  await p5.getByText('Agora não, entrar sem PIN').click();
  await p5.waitForSelector('nav.nav');
  await tab5('Planejamento');
  await p5.fill('input[name=salario]', '3.900,00');
  await p5.fill('input[name=dia]', '5');
  await p5.getByRole('button', { name: 'Salvar plano' }).click();
  await p5.waitForTimeout(800);
  await tab5('Movimentações');
  await p5.waitForTimeout(300);
  ok((await area().count()) === 0, 'previsto: o mês atual não tem a área (Receitas e Despesas de sempre)');
  const before = await txCount();
  await next(2); // fevereiro: nada lançado ainda
  ok((await area().count()) === 1, 'previsto: mês futuro mostra a área "Previsto (não é dinheiro recebido)"');
  const febIn = await kvVal('Entra (previsto)');
  const febEnd = await kvVal('Saldo previsto no fim do mês');
  ok((await flow('Receitas')) === 'R$ 0,00' && febIn === 'R$ 3.900,00', 'previsto: o salário previsto de fevereiro não entra em Receitas (R$ 0,00) e aparece no Previsto (R$ 3.900,00)');
  await area().getByRole('button', { name: /^Ver o que compõe/ }).click();
  await p5.waitForTimeout(200);
  const at = (await area().innerText()).replace(/ /g, ' ');
  ok(at.includes('Salário') && at.includes('recorrente, ainda não lançado') && at.includes('previsto') && (await area().locator('button.row, input, select').count()) === 0, 'previsto: lista do que compõe, sem botões de ação (só leitura)');
  await area().scrollIntoViewIfNeeded();
  await p5.screenshot({ path: 'shots/p4-previsto.png' });
  await next(10); // dezembro do ano que vem: 12 meses à frente
  ok((await area().count()) === 0 && (await text5()).includes('O previsto vai até 11 meses à frente'), 'previsto: além do alcance do Raio-X mostra só um aviso');
  ok((await txCount()) === before, 'previsto: navegar pelos meses futuros não cria nenhum lançamento');
  // a mesma conta do Raio-X (12 meses)
  await tab5('Grefinacia AI');
  await p5.locator('.seg button', { hasText: 'Raio-X' }).first().click();
  await p5.waitForTimeout(400);
  await p5.locator('.card', { hasText: 'Previsão de caixa' }).locator('.seg button', { hasText: '12 meses' }).click();
  await p5.waitForTimeout(300);
  const row = (await p5.locator('.card', { hasText: 'Previsão de caixa' }).locator('tbody tr', { hasText: 'fev/27' }).innerText()).replace(/ /g, ' ');
  ok(row.includes(febIn) && row.includes(febEnd), 'previsto: entrada e saldo de fevereiro iguais aos do Raio-X (' + row.replace(/\s+/g, ' ') + ')');
  await ctx5.close();
} catch (e) { errors.push('EXCEPTION (previsto) ' + e.message); }
// 1.29.3, parte 5: revisão das faturas pagas antes do vencimento, compra por compra, e a decisão D4 (fatura desfeita
// na revisão nunca é paga pela data; o Início pergunta). Dados fictícios gravados como uma versão antiga os deixaria.
try {
  const ctx6 = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  const p6 = await ctx6.newPage();
  p6.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  await p6.clock.setFixedTime(new Date('2026-12-08T15:00:00-03:00'));
  await p6.goto('http://localhost:4173/');
  const tab6 = (n) => p6.getByRole('navigation', { name: 'Principal' }).getByRole('button', { name: n, exact: true }).click();
  const norm = (s) => s.replace(/ /g, ' ');
  const sheet6 = () => p6.locator('.sheet');
  const sheetText = async () => norm(await sheet6().innerText());
  // leitura e escrita direto no banco do navegador (sem eval: a CSP do app proíbe, e deve proibir)
  const getAll = (store) => p6.evaluate((name) => new Promise((ok, no) => { const r = indexedDB.open('grefinacia'); r.onerror = () => no(r.error); r.onsuccess = () => { const db = r.result; const q = db.transaction(name).objectStore(name).getAll(); q.onsuccess = () => { ok(q.result); db.close(); }; q.onerror = () => no(q.error); }; }), store);
  const seedDb = (arg) => p6.evaluate(({ card, seed }) => new Promise((ok, no) => { const r = indexedDB.open('grefinacia'); r.onerror = () => no(r.error); r.onsuccess = () => { const db = r.result; const t = db.transaction(['cards', 'transactions'], 'readwrite'); t.objectStore('cards').put(card); for (const x of seed) t.objectStore('transactions').put(x); t.oncomplete = () => { ok(true); db.close(); }; t.onerror = () => no(t.error); }; }), arg);
  const txs6 = async () => JSON.stringify((await getAll('transactions')).sort((x, y) => x.id.localeCompare(y.id)));
  const tx6 = async (id) => (await getAll('transactions')).find((t) => t.id === id);
  const copies6 = async () => (await getAll('safety')).length;
  await p6.waitForSelector('.logomark');
  await p6.fill('input[name=saldo]', '1.000,00');
  await p6.getByRole('button', { name: 'Continuar' }).click();
  await p6.getByText('Agora não, entrar sem PIN').click();
  await p6.waitForSelector('nav.nav');
  const acc = (await getAll('accounts'))[0];
  const base = { type: 'expense', kind: 'cartao', categoryId: 'compras', paymentMethod: 'credito', cardId: 'k', status: 'paid', paidDate: '2026-11-20', accountId: acc.id };
  const seed = [
    { ...base, id: 'e2e-j1', description: 'ALFA MERCADO', amountCents: 12345, date: '2026-11-05', dueDate: '2027-01-07', fitId: 'of:J1', source: 'import', createdAt: 1 },
    { ...base, id: 'e2e-j2', description: 'BETA FARMA', amountCents: 4000, date: '2026-11-06', dueDate: '2027-01-07', createdAt: 2 },
    { ...base, id: 'e2e-f1', description: 'STREAMING ACME', amountCents: 3990, date: '2027-01-02', dueDate: '2027-02-07', recurrenceId: 'r-e2e', recurrenceMonth: '2027-01', paidDate: undefined, accountId: undefined, createdAt: 3 },
  ];
  await seedDb({ card: { id: 'k', name: 'Cartão Roxo', closingDay: 30, dueDay: 7, accountId: acc.id }, seed: seed.map((x) => JSON.parse(JSON.stringify(x))) });
  await p6.reload();
  await p6.waitForSelector('nav.nav');
  await tab6('Movimentações');
  await p6.waitForTimeout(400);
  const alert6 = p6.locator('button.alert', { hasText: 'marcadas como pagas' });
  ok((await alert6.count()) === 1 && norm(await alert6.innerText()).includes('2 faturas que ainda não venceram'), 'revisão: aviso das faturas pagas antes do vencimento (dados de versão antiga)');
  const before6 = await txs6();
  const copiesBefore = await copies6();
  await alert6.click();
  await p6.waitForTimeout(400);
  let r6 = await sheetText();
  ok((await txs6()) === before6 && (await copies6()) === copiesBefore, 'revisão: abrir não altera nada (lançamentos e cópias iguais)');
  const jan = sheet6().locator('[data-bill="2027-01-07"]');
  const alfa = norm(await jan.locator('[data-tx="e2e-j1"]').innerText());
  ok(norm(await jan.innerText()).includes('Janeiro de 2027 · vence 07/01/2027') && alfa.includes('ALFA MERCADO') && alfa.includes('R$ 123,45') && alfa.includes('Cartão Roxo') && alfa.includes('20/11/2026') && alfa.includes(acc.name) && alfa.includes('Banco (conexão)'), 'revisão: cartão, mês, compra, valor, data em que foi paga, conta e origem');
  const strm = norm(await sheet6().locator('[data-tx="e2e-f1"]').innerText());
  ok((strm.match(/não disponível/g) || []).length === 2 && strm.includes('Recorrente') && norm(await jan.locator('[data-tx="e2e-j2"]').innerText()).includes('Lançado à mão'), 'revisão: "não disponível" quando falta a data ou a conta; origem recorrente e lançado à mão');
  await sheet6().screenshot({ path: 'shots/p5-revisao.png' });
  // desfazer uma compra: confirmação; Cancelar volta para a revisão sem mudar nada
  await jan.locator('[data-tx="e2e-j2"]').getByRole('button', { name: 'Desfazer esta compra' }).click();
  await p6.waitForTimeout(300);
  r6 = await sheetText();
  ok((await sheet6().locator('header h2').innerText()) === 'Desfazer pagamento' && r6.includes('R$ 40,00 · 1 compra') && r6.includes('As outras compras não mudam') && r6.includes('cópia de segurança'), 'revisão: desfazer pede confirmação, mostra o valor e a cópia de segurança');
  await p6.screenshot({ path: 'shots/p5-desfazer.png' });
  await sheet6().getByRole('button', { name: 'Cancelar' }).click();
  await p6.waitForTimeout(300);
  ok((await sheet6().locator('header h2').innerText()) === 'Revisão das faturas' && (await txs6()) === before6, 'revisão: Cancelar volta para a revisão e nada muda');
  await jan.locator('[data-tx="e2e-j2"]').getByRole('button', { name: 'Desfazer esta compra' }).click();
  await sheet6().getByRole('button', { name: 'Desfazer', exact: true }).click();
  await p6.waitForTimeout(800);
  const j2 = await tx6('e2e-j2');
  const j1 = await tx6('e2e-j1');
  ok(j2.status === 'pending' && j2.paidVia === 'desfeito' && j2.paidDate === undefined && j1.status === 'paid' && j1.paidDate === '2026-11-20' && !j1.paidVia && (await copies6()) >= Math.min(copiesBefore + 1, 3), 'revisão: desfazer BETA FARMA não mexe na ALFA MERCADO; cópia de segurança feita');
  // depois de confirmar, a revisão continua aberta; manter a outra fatura
  ok((await sheet6().locator('header h2').innerText()) === 'Revisão das faturas' && (await jan.locator('[data-tx]').count()) === 1, 'revisão: depois de confirmar volta para a revisão, com a compra desfeita fora da lista');
  await sheet6().locator('[data-tx="e2e-f1"]').getByRole('button', { name: 'Manter esta' }).click();
  await sheet6().getByRole('button', { name: 'Manter', exact: true }).click();
  await p6.waitForTimeout(800);
  const f1 = await tx6('e2e-f1');
  ok(f1.status === 'paid' && f1.paidVia === 'app' && f1.paidDate === undefined && (await sheet6().locator('[data-bill="2027-02-07"]').count()) === 0, 'revisão: "Manter" deixa como estava (paga) e tira a fatura da revisão');
  r6 = await sheetText();
  ok(r6.includes('Faturas desfeitas na revisão') && r6.includes('Vence 07/01/2027. O app não a marca como paga pela data.') && r6.includes('Histórico da revisão') && r6.includes('Pagamento desfeito') && r6.includes('Mantida como paga') && (await sheet6().locator('[data-bill="2027-02-07"]').count()) === 0, 'revisão: histórico e fatura desfeita (D4) listados');
  await sheet6().screenshot({ path: 'shots/p5-historico.png' });
  // D4: depois do vencimento continua a pagar e o Início pergunta
  await p6.clock.setFixedTime(new Date('2027-01-09T09:00:00-03:00'));
  await p6.reload();
  await p6.waitForSelector('nav.nav');
  await p6.waitForTimeout(500);
  const ask6 = p6.locator('button.alert', { hasText: 'Foi paga?' });
  ok((await ask6.count()) === 1 && norm(await ask6.innerText()).includes('A fatura de Cartão Roxo venceu. Foi paga?') && (await tx6('e2e-j2')).status === 'pending', 'D4: venceu, continua a pagar (nunca pela data) e o Início pergunta');
  await ask6.scrollIntoViewIfNeeded();
  await p6.screenshot({ path: 'shots/p5-pergunta.png' });
  const beforeAns = await txs6();
  await ask6.click();
  await p6.waitForTimeout(300);
  ok((await sheetText()).includes('O banco ainda não mostrou o pagamento desta fatura.') && await sheet6().getByRole('button', { name: 'Confirmar' }).isDisabled(), 'D4: a pergunta explica que não há comprovante do banco e não vem respondida');
  await sheet6().getByRole('radio', { name: 'Paguei só uma parte ou o mínimo' }).click();
  await sheet6().screenshot({ path: 'shots/p5-resposta.png' });
  await sheet6().getByRole('button', { name: 'Confirmar' }).click();
  await p6.waitForTimeout(800);
  ok((await ask6.count()) === 0 && (await txs6()) === beforeAns, 'D4: "só uma parte ou o mínimo" não associa nem muda lançamento; a pergunta some');
  // perguntar de novo e responder que pagou tudo
  await tab6('Movimentações');
  await p6.waitForTimeout(300);
  await p6.locator('button.row', { hasText: 'Revisão das faturas' }).click();
  await p6.waitForTimeout(300);
  await sheet6().getByRole('button', { name: 'Perguntar de novo' }).click();
  await p6.waitForTimeout(600);
  await sheet6().getByRole('button', { name: 'Responder' }).click();
  await p6.waitForTimeout(300);
  await sheet6().getByRole('radio', { name: 'Sim, paguei a fatura toda' }).click();
  await sheet6().locator('input[type=date]').fill('2027-01-07');
  await sheet6().getByRole('button', { name: 'Confirmar' }).click();
  await p6.waitForTimeout(800);
  const j2b = await tx6('e2e-j2');
  ok(j2b.status === 'paid' && j2b.paidVia === 'app' && j2b.paidDate === '2027-01-07' && j2b.accountId === acc.id && (await tx6('e2e-j1')).paidDate === '2026-11-20', 'D4: "paguei a fatura toda" marca só a compra desfeita, na data e conta escolhidas');
  ok((await sheetText()).includes('Paga: você confirmou o pagamento em 07/01/2027'), 'D4: a revisão mostra a fatura como paga por sua confirmação');
  await sheet6().getByRole('button', { name: 'Fechar' }).click();
  await p6.waitForTimeout(300);
  await tab6('Início');
  await p6.waitForTimeout(300);
  ok((await p6.locator('button.alert', { hasText: 'Foi paga?' }).count()) === 0, 'D4: respondida, a pergunta não volta');
  await ctx6.close();
} catch (e) { errors.push('EXCEPTION (faturas) ' + e.message); }
console.log('\nERROS:', errors.length ? errors : 'nenhum');
await browser.close(); srv.kill();
process.exit(errors.length ? 1 : 0);

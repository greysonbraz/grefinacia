import { beforeEach, describe, expect, it } from 'vitest';
import { deleteDB } from 'idb';
import { extraPayKind, payerMatch, reconcileSalary, salaryCandidates, salaryDoubtMonths, salaryKey } from '../src/domain/salary';
import { computeOverview } from '../src/domain/overview';
import { closeDB, listSafetyCopies, mergeSettings } from '../src/db/db';
import { validateImported } from '../src/services/validate';
import { DEFAULT_SETTINGS, emptyData } from '../src/lib/defaults';
import { addMonthsYM, makeDate, monthOf } from '../src/lib/dates';
import type { AppData, Recurrence, Settings, Transaction } from '../src/lib/types';
import { answerSalaryQuestion, confirmSalaryFromBank, getState, init, reconcileSalaryNow, rollDay, upsert } from '../src/state/store';

// Versão 1.29.3 — Parte 1: SA/S.A./S/A/LTDA (só créditos novos, decisão D1), 13º/férias/PLR/adiantamento/rescisão
// nunca associam sozinhos, e o Início não oferece "Seu salário já caiu?" com dúvida aberta.
// Pagador fictício "ALFA ALIMENTOS", conta "a", salário previsto de R$ 3.900 no dia 5. Nenhum dado real.
let n = 0;
const credit = (p: Partial<Transaction>): Transaction => ({ id: 'c' + n++, type: 'income', kind: 'outro_rendimento', description: 'Salario ALFA ALIMENTOS SA', amountCents: 300000, categoryId: 'outros_rec', date: '2026-12-01', paymentMethod: 'pix', status: 'paid', paidDate: '2026-12-01', accountId: 'a', source: 'import', fitId: 'f' + n, createdAt: n, ...p });
// confirmado a partir de "Salário ALFA ALIMENTOS S.A." (o "S.A." some da identificação: letras soltas não contam)
const SRC = { key: salaryKey('Salário ALFA ALIMENTOS S.A.'), label: 'Salário ALFA ALIMENTOS S.A.', accountId: 'a', confirmedAt: '2026-11-01T00:00:00.000Z' };
const REC: Recurrence = { id: 'salary', type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', paymentMethod: 'transferencia', accountId: 'a', dayOfMonth: 5, startMonth: '2026-12', active: true, source: 'salary' };
const forecast = (ym: string, p: Partial<Transaction> = {}): Transaction => ({ id: 'prev-' + ym, type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', date: makeDate(ym, 5), paymentMethod: 'transferencia', status: 'pending', accountId: 'a', recurrenceId: 'salary', recurrenceMonth: ym, source: 'salary', createdAt: 1, ...p });
const base = (): AppData => { const d = emptyData(); d.accounts = [{ id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' }]; return d; };
const withSalary = (s: Partial<Settings['salary']> = {}): Settings => ({ ...DEFAULT_SETTINGS, salary: { ...DEFAULT_SETTINGS.salary, amountCents: 390000, payDay: 5, bank: SRC, ...s } });
const TODAY = '2026-12-04';
const ACTIVATED = '2026-12-04'; // dia em que a 1.29.3 começou a valer no aparelho (exemplo)

describe('1 — SA, S.A., S/A e LTDA não diferenciam o pagador (regra nova)', () => {
  it('a identificação confirmada a partir de "S.A." não tem o sufixo; "SA" escrito junto vira palavra', () => {
    expect(SRC.key).toBe('alfa alimentos');
    expect(salaryKey('Salario ALFA ALIMENTOS SA')).toBe('alfa alimentos sa');
  });
  it('com a regra nova, as variações do sufixo são o mesmo pagador', () => {
    for (const d of ['Salario ALFA ALIMENTOS SA', 'PIX RECEBIDO ALFA ALIMENTOS S/A', 'TED ALFA ALIMENTOS S.A.', 'Alfa Alimentos Ltda', 'ALFA ALIMENTOS LTDA.', 'ALFA ALIMENTOS LTDA ME', 'ALFA ALIMENTOS EIRELI', 'Credito salario ALFA ALIMENTOS'])
      expect([d, payerMatch(SRC, d, true)]).toEqual([d, 'mesmo']);
    // pagador confirmado com "SA" escrito junto: "S.A." e "LTDA" também são o mesmo
    const srcSA = { ...SRC, key: salaryKey('ALFA ALIMENTOS SA') };
    for (const d of ['ALFA ALIMENTOS S.A.', 'ALFA ALIMENTOS LTDA', 'ALFA ALIMENTOS S/A'])
      expect([d, payerMatch(srcSA, d, true)]).toEqual([d, 'mesmo']);
  });
  it('sem a regra nova (créditos antigos) o comportamento da 1.29.2 continua: "SA" × "S.A." só pergunta', () => {
    expect(payerMatch(SRC, 'Salario ALFA ALIMENTOS SA')).toBe('parecido');
    expect(payerMatch(SRC, 'ALFA ALIMENTOS LTDA')).toBe('parecido');
    expect(payerMatch(SRC, 'TED ALFA ALIMENTOS S.A.')).toBe('mesmo'); // igual ao confirmado: sempre foi o mesmo
  });
  it('CPF/CNPJ diferente continua sendo só "parecido", mesmo com o sufixo igual ou trocado', () => {
    const srcDoc = { ...SRC, doc: '12345678000190' };
    expect(payerMatch(srcDoc, 'ALFA ALIMENTOS SA 99.999.999/0001-99', true)).toBe('parecido');
    expect(payerMatch(srcDoc, 'ALFA ALIMENTOS S.A. 99.999.999/0001-99', true)).toBe('parecido');
    expect(payerMatch(srcDoc, 'ALFA ALIMENTOS SA 12.345.678/0001-90', true)).toBe('mesmo');
  });
  it('nome de uma palavra só (sem o sufixo): só é o mesmo com o mesmo CNPJ; sem CNPJ, pergunta', () => {
    const acme = { key: 'acme ltda', label: 'ACME LTDA', accountId: 'a', confirmedAt: '2026-11-01T00:00:00.000Z' };
    const acmeDoc = { ...acme, doc: '12345678000190' };
    expect(payerMatch(acmeDoc, 'PIX RECEBIDO ACME', true)).toBe('parecido'); // igual ao teste da 1.29.2
    expect(payerMatch(acmeDoc, 'PIX RECEBIDO ACME SA', true)).toBe('parecido');
    expect(payerMatch(acme, 'PIX RECEBIDO ACME S/A', true)).toBe('parecido');
    expect(payerMatch(acmeDoc, 'PIX ACME S.A. 12.345.678/0001-90', true)).toBe('mesmo');
    expect(payerMatch(acmeDoc, 'PIX ACME SA 99.999.999/0001-99', true)).toBe('parecido');
  });
  it('outro nome ou palavra a mais continua diferente (o sufixo não aproxima pagadores)', () => {
    expect(payerMatch(SRC, 'BETA ALIMENTOS SA', true)).toBe('parecido');
    expect(payerMatch(SRC, 'ALFA ALIMENTOS COMERCIO SA', true)).toBe('parecido');
    expect(payerMatch(SRC, 'PIX RECEBIDO BETA SA', true)).toBe('outro');
    expect(payerMatch({ ...SRC, key: 'acme ltda' }, 'PIX RECEBIDO BETA LTDA', true)).toBe('outro');
  });
});

describe('1 — D1: a regra nova só vale para créditos com data a partir da atualização', () => {
  const run = (txs: Transaction[], s: Partial<Settings['salary']> = {}, today = TODAY, months = ['2026-12']) => {
    const d = base();
    d.recurrences = [REC];
    d.transactions = [...months.map((m) => forecast(m)), ...txs];
    return reconcileSalary(d, withSalary(s), today);
  };
  it('crédito de 01/12 ("SA") antes da atualização: a dúvida de dezembro continua igual (não associa sozinho)', () => {
    const c = credit({ id: 'dez' });
    const before = run([c]);
    expect(before.link).toEqual([]);
    expect(before.questions).toMatchObject([{ kind: 'parecido', month: '2026-12', txs: [{ id: 'dez' }] }]);
    // depois da atualização: exatamente a mesma dúvida
    expect(run([c], { rulesFrom: ACTIVATED })).toEqual(before);
  });
  it('crédito que chega depois da atualização com "SA" no lugar de "S.A.": associa sozinho', () => {
    const r = run([credit({ id: 'jan', date: '2027-01-05', paidDate: '2027-01-05' })], { rulesFrom: ACTIVATED }, '2027-01-06', ['2026-12', '2027-01']);
    expect(r.questions).toEqual([]);
    expect(r.link).toMatchObject([{ month: '2027-01', tx: { id: 'jan' }, forecast: { id: 'prev-2027-01' } }]);
  });
  it('dezembro com dúvida e janeiro novo: dezembro continua perguntando, janeiro associa', () => {
    const r = run([credit({ id: 'dez' }), credit({ id: 'jan', date: '2027-01-05', paidDate: '2027-01-05' })], { rulesFrom: ACTIVATED }, '2027-01-06', ['2026-12', '2027-01']);
    expect(r.questions).toMatchObject([{ kind: 'parecido', month: '2026-12', txs: [{ id: 'dez' }] }]);
    expect(r.link.map((l) => [l.month, l.tx.id])).toEqual([['2027-01', 'jan']]);
  });
  it('crédito novo com CNPJ diferente ou valor fora da margem continua sendo pergunta', () => {
    const srcDoc = { ...SRC, doc: '12345678000190' };
    const later = { date: '2027-01-05', paidDate: '2027-01-05' };
    const a = run([credit({ ...later, description: 'ALFA ALIMENTOS SA 99.999.999/0001-99' })], { rulesFrom: ACTIVATED, bank: srcDoc }, '2027-01-06', ['2027-01']);
    expect(a.link).toEqual([]);
    expect(a.questions).toMatchObject([{ kind: 'parecido', month: '2027-01' }]);
    const b = run([credit({ ...later, amountCents: 600000 })], { rulesFrom: ACTIVATED }, '2027-01-06', ['2027-01']);
    expect(b.link).toEqual([]);
    expect(b.questions).toMatchObject([{ kind: 'valor', month: '2027-01' }]);
  });
  it('sem conta confirmada, a identificação continua sem associar sozinha', () => {
    const r = run([credit({ date: '2027-01-05' })], { rulesFrom: ACTIVATED, bank: { ...SRC, accountId: undefined } }, '2027-01-06', ['2027-01']);
    expect(r.link).toEqual([]);
    expect(r.questions).toMatchObject([{ kind: 'parecido', month: '2027-01' }]);
  });
});

describe('4 — 13º, férias, PLR, adiantamento e rescisão nunca associam sozinhos', () => {
  it('reconhece as palavras na descrição original', () => {
    const cases: [string, string][] = [
      ['13º SALARIO ALFA ALIMENTOS SA', '13'], ['PGTO 13O SAL ALFA', '13'], ['13° salário', '13'], ['1ª PARC 13ª ALFA', '13'], ['CRED 13 SALARIO ALFA', '13'],
      ['DECIMO TERCEIRO ALFA ALIMENTOS', '13'], ['Décimo terceiro', '13'], ['DEC TERC SAL', '13'],
      ['FERIAS ALFA ALIMENTOS SA', 'ferias'], ['Pagamento de férias', 'ferias'], ['1/3 FERIAS', 'ferias'],
      ['PLR 2026 ALFA', 'plr'], ['Participação nos lucros', 'plr'], ['PARTICIPACAO RESULTADOS', 'plr'], ['PPR ALFA', 'plr'],
      ['ADIANTAMENTO SALARIAL ALFA', 'adiantamento'], ['ADIANT SAL ALFA', 'adiantamento'], ['ADTO SALARIO', 'adiantamento'], ['ADIANTAMENTO 13 SALARIO', '13'],
      ['RESCISAO ALFA ALIMENTOS', 'rescisao'], ['Verbas rescisórias', 'rescisao'], ['TRCT ALFA', 'rescisao'],
    ];
    for (const [d, k] of cases) expect([d, extraPayKind(d)]).toEqual([d, k]);
  });
  it('datas, valores e números comuns não são lidos como 13º', () => {
    for (const d of ['Salario 13/11 ALFA ALIMENTOS', 'PIX RECEBIDO ALFA 13/11/2026', 'SALARIO REF 11/13', 'CRED R$ 13,00', 'TED 2013 ALFA', 'NF 1313 ALFA', 'Pix recebido - ACME LTDA 12.345.678/0001-90', 'Salário ALFA ALIMENTOS S.A.', 'CONTA 0013-5 SALARIO', 'AGENCIA 13 SALVADOR', 'FERIADO ALFA', 'PAGUE ADIANTE', 'SIMPLR LTDA', 'CRED 13.5 SAL'])
      expect([d, extraPayKind(d)]).toEqual([d, undefined]);
  });
  const run = (txs: Transaction[], s: Partial<Settings['salary']> = {}) => {
    const d = base();
    d.recurrences = [REC];
    d.transactions = [forecast('2026-12'), ...txs];
    return reconcileSalary(d, withSalary(s), TODAY);
  };
  it('13º com o nome exato do pagador e valor de salário: pergunta, não associa (qualquer data, mesmo antes da atualização)', () => {
    // "13º" sai da identificação (números não contam): pela regra da 1.29.2 isto seria associado sozinho
    const c = credit({ id: 'x13', description: '13º SALARIO ALFA ALIMENTOS S.A.' });
    expect(payerMatch(SRC, c.description)).toBe('mesmo');
    for (const s of [{}, { rulesFrom: '2026-11-01' }, { rulesFrom: ACTIVATED }]) {
      const r = run([c], s);
      expect(r.link).toEqual([]);
      expect(r.questions).toMatchObject([{ kind: 'parecido', month: '2026-12', txs: [{ id: 'x13' }] }]);
    }
  });
  it('férias, PLR, adiantamento e rescisão do mesmo pagador também só perguntam', () => {
    for (const desc of ['FERIAS ALFA ALIMENTOS S.A.', 'PLR ALFA ALIMENTOS S.A.', 'ADIANTAMENTO ALFA ALIMENTOS S.A.', 'RESCISAO ALFA ALIMENTOS S.A.', 'ADTO ALFA ALIMENTOS SA']) {
      const r = run([credit({ description: desc })], { rulesFrom: '2026-11-01' });
      expect([desc, r.link]).toEqual([desc, []]);
      expect(r.questions.map((q) => q.kind)).toEqual(['parecido']);
    }
  });
  it('salário e 13º no mesmo período (créditos novos): o salário associa e o 13º fica como receita normal, sem pergunta', () => {
    const r = run([credit({ id: 'sal', date: '2026-12-01' }), credit({ id: 'd13', date: '2026-11-30', paidDate: '2026-11-30', amountCents: 195000, description: '13 SALARIO ALFA ALIMENTOS SA' })], { rulesFrom: '2026-11-01' });
    expect(r.questions).toEqual([]);
    expect(r.link.map((l) => l.tx.id)).toEqual(['sal']);
  });
  it('os mesmos dois créditos com data antes da atualização: continua a pergunta da 1.29.2 (dois créditos)', () => {
    const r = run([credit({ id: 'sal', date: '2026-12-01', description: 'Salario ALFA ALIMENTOS S.A.' }), credit({ id: 'd13', date: '2026-11-30', amountCents: 195000, description: '13 SALARIO ALFA ALIMENTOS S.A.' })], { rulesFrom: ACTIVATED });
    expect(r.link).toEqual([]);
    expect(r.questions).toMatchObject([{ kind: 'dois', month: '2026-12' }]);
  });
  it('13º sozinho com valor fora da margem: pergunta pelo valor, nunca associa', () => {
    const r = run([credit({ amountCents: 195000, description: '13º SALARIO ALFA ALIMENTOS S.A.' })], { rulesFrom: '2026-11-01' });
    expect(r.link).toEqual([]);
    expect(r.questions.map((q) => q.kind)).toEqual(['valor']);
  });
  it('a data "13/11" na descrição não bloqueia o salário', () => {
    const r = run([credit({ description: 'Salario 13/11 ALFA ALIMENTOS S.A.' })], { rulesFrom: '2026-11-01' });
    expect(r.questions).toEqual([]);
    expect(r.link).toHaveLength(1);
  });
});

describe('5 — Início: "Seu salário já caiu?" some enquanto houver dúvida sobre o salário do mês', () => {
  const setup = (txs: Transaction[], months = ['2026-12']) => {
    const d = base();
    d.recurrences = [{ ...REC, startMonth: months[0] }];
    d.transactions = [...months.map((m) => forecast(m)), ...txs];
    return d;
  };
  const today = '2026-12-06';
  it('com dúvida aberta no mês, o atalho não aparece; sem dúvida, aparece', () => {
    const withDoubt = setup([credit({ id: 'dez' })]);
    expect([...salaryDoubtMonths(withDoubt, withSalary(), today)]).toEqual(['2026-12']);
    expect(computeOverview(withDoubt, withSalary(), today).salaryPending).toBeUndefined();
    const noCredit = setup([]);
    expect(computeOverview(noCredit, withSalary(), today).salaryPending?.id).toBe('prev-2026-12');
    // sem salário pelo banco o atalho continua como antes
    expect(computeOverview(withDoubt, withSalary({ bank: undefined }), today).salaryPending?.id).toBe('prev-2026-12');
  });
  it('respondida a dúvida ("não é o salário"), o atalho volta para o mês', () => {
    const d = setup([credit({ id: 'dez' })]);
    expect(computeOverview(d, withSalary({ notSalaryTxIds: ['dez'] }), today).salaryPending?.id).toBe('prev-2026-12');
  });
  it('dúvida de um mês não esconde a previsão de outro mês', () => {
    const d = setup([credit({ id: 'nov', date: '2026-11-03', paidDate: '2026-11-03' })], ['2026-11', '2026-12']);
    expect([...salaryDoubtMonths(d, withSalary(), today)]).toEqual(['2026-11']);
    expect(computeOverview(d, withSalary(), today).salaryPending?.id).toBe('prev-2026-12');
  });
});

describe('compatibilidade (backups e configurações)', () => {
  it('a data das regras novas é guardada só quando válida; backups antigos continuam aceitos', () => {
    expect(mergeSettings({ salary: { ...DEFAULT_SETTINGS.salary, rulesFrom: '2026-12-04' } }).salary.rulesFrom).toBe('2026-12-04');
    expect(mergeSettings({ salary: { ...DEFAULT_SETTINGS.salary, rulesFrom: 'ontem' } } as unknown as Partial<Settings>).salary.rulesFrom).toBeUndefined();
    expect(mergeSettings({ salary: { amountCents: 100, payDay: 3, savePct: 0, investPct: 0 } } as Partial<Settings>).salary.rulesFrom).toBeUndefined();
    const { settings } = validateImported({ schema: 6, data: { transactions: [] }, settings: { salary: { amountCents: 100, payDay: 3, savePct: 0, investPct: 0, rulesFrom: '2026-12-04' } } });
    expect(mergeSettings(settings as Partial<Settings>).salary.rulesFrom).toBe('2026-12-04');
  });
});

describe('no aparelho: nada é alterado sem você', () => {
  beforeEach(async () => {
    await closeDB();
    await deleteDB('grefinacia');
    await init();
    await upsert('accounts', { id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' });
  });
  const T = () => getState().today;
  const ym = () => monthOf(T());
  const snapshot = (id: string) => JSON.stringify(getState().data.transactions.find((t) => t.id === id));
  const occ = () => getState().data.transactions.filter((t) => t.recurrenceId === 'salary' && t.recurrenceMonth === ym());

  it('a data das regras novas só é gravada com salário pelo banco ativo, uma vez só', async () => {
    await rollDay();
    await reconcileSalaryNow();
    expect(getState().settings.salary.rulesFrom).toBeUndefined();
    await upsert('transactions', [credit({ id: 'old', description: 'Pix recebido - ACME LTDA', amountCents: 390000, date: makeDate(addMonthsYM(ym(), -1), 1) }), credit({ id: 'cur', description: 'Pix recebido - ACME LTDA', amountCents: 390000, date: makeDate(ym(), 1), paidDate: makeDate(ym(), 1) })]);
    const c = salaryCandidates(getState().data, getState().settings, T())[0];
    await confirmSalaryFromBank(c, 390000, 1);
    expect(getState().settings.salary.rulesFrom).toBe(T());
    await reconcileSalaryNow();
    expect(getState().settings.salary.rulesFrom).toBe(T());
  });

  it('13º do mesmo pagador: não associa, o crédito fica igual, o salário cadastrado não muda e o Início pergunta em vez de oferecer "já caiu?"', async () => {
    await upsert('transactions', [
      credit({ id: 'old', description: 'Pix recebido - ACME LTDA', amountCents: 390000, date: makeDate(addMonthsYM(ym(), -1), 1), paidDate: makeDate(addMonthsYM(ym(), -1), 1) }),
      credit({ id: 'x13', description: '13 SALARIO ACME LTDA', amountCents: 390000, date: makeDate(ym(), 1), paidDate: makeDate(ym(), 1) }),
    ]);
    const before = snapshot('x13');
    const c = salaryCandidates(getState().data, getState().settings, T())[0];
    expect(c.key).toBe('acme ltda');
    await confirmSalaryFromBank(c, 390000, 1);
    expect(getState().settings.salary.amountCents).toBe(390000);
    expect(getState().settings.salary.links).toEqual([]); // nada associado sozinho
    expect(snapshot('x13')).toBe(before); // lançamento do banco intacto
    expect(occ()).toHaveLength(1); // a previsão do mês continua
    const q = reconcileSalary(getState().data, getState().settings, T()).questions;
    expect(q).toMatchObject([{ kind: 'parecido', month: ym(), txs: [{ id: 'x13' }] }]);
    expect(computeOverview(getState().data, getState().settings, T()).salaryPending).toBeUndefined();
    // você responde "não é o salário": nada é apagado, e o atalho do mês volta
    const copies = (await listSafetyCopies()).length;
    await answerSalaryQuestion(q[0], 'nenhum');
    expect(snapshot('x13')).toBe(before);
    expect(getState().settings.salary.links).toEqual([]);
    expect(computeOverview(getState().data, getState().settings, T()).salaryPending?.id).toBe(occ()[0].id);
    expect((await listSafetyCopies()).length).toBeGreaterThanOrEqual(copies);
  });
});

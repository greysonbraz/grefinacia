import { beforeEach, describe, expect, it } from 'vitest';
import { deleteDB } from 'idb';
import { reconcileSalary, salaryCandidates, salaryKey, spendableView } from '../src/domain/salary';
import { monthSummary } from '../src/domain/ledger';
import { cashForecast } from '../src/domain/analysis';
import { planNotifications } from '../src/domain/notifications';
import { closeDB, listSafetyCopies, mergeSettings } from '../src/db/db';
import { validateImported } from '../src/services/validate';
import { DEFAULT_SETTINGS, emptyData } from '../src/lib/defaults';
import { addMonthsYM, makeDate, monthOf } from '../src/lib/dates';
import type { AppData, Recurrence, Settings, Transaction } from '../src/lib/types';
import { answerSalaryQuestion, confirmSalaryFromBank, getState, init, markPaid, reconcileSalaryNow, relinkSalary, rollDay, saveSalary, undoSalaryLink, upsert } from '../src/state/store';

// Etapa 1b.1 — salário pelo banco (F3). Pagador "ACME LTDA", conta "a", salário de R$ 3.900 por volta do dia 5.
let n = 0;
const credit = (p: Partial<Transaction>): Transaction => ({ id: 'b' + n++, type: 'income', kind: 'outro_rendimento', description: 'Pix recebido - ACME LTDA 12.345.678/0001-90', amountCents: 390000, categoryId: 'outros_rec', date: '2026-11-05', paymentMethod: 'pix', status: 'paid', paidDate: '2026-11-05', accountId: 'a', source: 'import', fitId: 'f' + n, createdAt: n, ...p });
const SRC = { key: 'acme ltda', label: 'Pix recebido - ACME LTDA', accountId: 'a', confirmedAt: '2026-11-01T00:00:00.000Z' };
const REC: Recurrence = { id: 'salary', type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', paymentMethod: 'transferencia', accountId: 'a', dayOfMonth: 5, startMonth: '2026-10', active: true, source: 'salary' };
const forecast = (ym: string, p: Partial<Transaction> = {}): Transaction => ({ id: 'prev-' + ym, type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', date: makeDate(ym, 5), paymentMethod: 'transferencia', status: 'pending', accountId: 'a', recurrenceId: 'salary', recurrenceMonth: ym, source: 'salary', createdAt: 1, ...p });
const base = (): AppData => { const d = emptyData(); d.accounts = [{ id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' }]; return d; };
const withSalary = (s: Partial<Settings['salary']> = {}): Settings => ({ ...DEFAULT_SETTINGS, salary: { ...DEFAULT_SETTINGS.salary, amountCents: 390000, payDay: 5, bank: SRC, ...s } });
const TODAY = '2026-11-29';

describe('identificação do pagador e sugestão (nunca classifica sozinho)', () => {
  it('a identificação tira "Pix recebido", "salário", números e pontuação', () => {
    expect(salaryKey('Pix recebido - ACME LTDA 12.345.678/0001-90')).toBe('acme ltda');
    expect(salaryKey('TED CRÉDITO SALÁRIO ACME LTDA')).toBe('acme ltda');
    expect(salaryKey('PIX RECEBIDO Maria da Silva')).toBe('maria silva');
  });
  it('sugere o pagador que credita em 2 meses ou que o banco chamou de salário; ignora valores pequenos e lançamentos à mão', () => {
    const d = base();
    d.transactions = [credit({ date: '2026-10-05' }), credit({ date: '2026-11-04', amountCents: 400000 }), credit({ description: 'Pix recebido Fulano', amountCents: 50000, date: '2026-11-10' }), credit({ description: 'Pix recebido Fulano', amountCents: 20000, date: '2026-10-10' }), credit({ description: 'Bico', source: 'manual', date: '2026-10-02' }), credit({ description: 'Bico', source: 'manual', date: '2026-11-02' })];
    const c = salaryCandidates(d, DEFAULT_SETTINGS, TODAY);
    expect(c.map((x) => x.key)).toEqual(['acme ltda']); // Fulano: R$ 200 abaixo do mínimo num dos meses → 1 mês só; "Bico" foi lançado à mão
    expect(c[0]).toMatchObject({ accountId: 'a', months: 2, payDay: 4, amountCents: 390000, bankSaysSalary: false });
    // um mês só, mas o banco classificou como salário
    const d2 = base();
    d2.transactions = [credit({ categoryId: 'salario', kind: 'salario' })];
    expect(salaryCandidates(d2, DEFAULT_SETTINGS, TODAY)[0]).toMatchObject({ months: 1, bankSaysSalary: true });
  });
  it('"não é salário" na sugestão: o pagador não volta a ser sugerido', () => {
    const d = base();
    d.transactions = [credit({ date: '2026-10-05' }), credit({})];
    const s = { ...DEFAULT_SETTINGS, salary: { ...DEFAULT_SETTINGS.salary, dismissedKeys: ['acme ltda'] } };
    expect(salaryCandidates(d, s, TODAY)).toEqual([]);
  });
  it('sem a sua confirmação nada é associado, mesmo com previsão e crédito iguais', () => {
    const d = base();
    d.recurrences = [REC];
    d.transactions = [forecast('2026-11'), credit({})];
    const r = reconcileSalary(d, withSalary({ bank: undefined }), TODAY);
    expect(r).toEqual({ link: [], questions: [] });
  });
});

describe('associação do salário com a previsão (data ±7 dias, valor ±25%)', () => {
  const run = (txs: Transaction[], s: Partial<Settings['salary']> = {}, today = TODAY) => {
    const d = base();
    d.recurrences = [{ ...REC, startMonth: '2026-11' }];
    d.transactions = [forecast('2026-11'), ...txs];
    return reconcileSalary(d, withSalary(s), today);
  };
  it('salário variável dentro da margem: associa sozinho', () => {
    for (const cents of [300000, 390000, 480000]) {
      const r = run([credit({ amountCents: cents, date: '2026-11-07' })]);
      expect(r.questions).toEqual([]);
      expect(r.link).toHaveLength(1);
      expect(r.link[0].forecast?.id).toBe('prev-2026-11');
    }
  });
  it('valor fora da margem: pergunta (não associa)', () => {
    const r = run([credit({ amountCents: 600000 })]);
    expect(r.link).toEqual([]);
    expect(r.questions[0]).toMatchObject({ kind: 'valor', month: '2026-11' });
  });
  it('fora da janela de ±7 dias ou de outro pagador/conta: não mexe', () => {
    expect(run([credit({ date: '2026-11-20' })])).toEqual({ link: [], questions: [] });
    expect(run([credit({ description: 'Pix recebido OUTRA EMPRESA' })])).toEqual({ link: [], questions: [] });
    expect(run([credit({ accountId: 'b' })])).toEqual({ link: [], questions: [] });
  });
  it('bônus perto do dia do salário: dois créditos → pergunta qual é o salário', () => {
    const r = run([credit({ date: '2026-11-05' }), credit({ date: '2026-11-08', amountCents: 150000 })]);
    expect(r.link).toEqual([]);
    expect(r.questions[0]).toMatchObject({ kind: 'dois', month: '2026-11' });
    if (r.questions[0].kind === 'dois') expect(r.questions[0].txs).toHaveLength(2);
    // bônus com outra descrição ("... ACME LTDA BONUS") é outro pagador: o salário associa e o bônus fica como receita normal
    const r2 = run([credit({ date: '2026-11-05' }), credit({ date: '2026-11-08', amountCents: 150000, description: 'PIX RECEBIDO ACME LTDA BONUS' })]);
    expect(r2.link.map((l) => l.tx.amountCents)).toEqual([390000]);
    expect(r2.questions).toEqual([]);
  });
  it('bônus longe do dia do salário (ex.: 13º no dia 20): o salário associa e o bônus fica como receita normal', () => {
    const r = run([credit({ date: '2026-11-05' }), credit({ date: '2026-11-20', amountCents: 195000 })]);
    expect(r.link).toHaveLength(1);
    expect(r.link[0].tx.date).toBe('2026-11-05');
    expect(r.questions).toEqual([]);
  });
  it('crédito duplicado (mesmo valor e dia, ex.: importado duas vezes): pergunta, não associa os dois', () => {
    const r = run([credit({ fitId: 'dup1' }), credit({ fitId: 'dup2' })]);
    expect(r.link).toEqual([]);
    expect(r.questions.map((q) => q.kind)).toEqual(['dois']);
  });
  it('classificação manual vale: "não é salário", "os dois estão certos" e mês desfeito não são associados de novo', () => {
    const c = credit({});
    expect(run([c], { notSalaryTxIds: [c.id] })).toEqual({ link: [], questions: [] });
    expect(run([c], { keepBothMonths: ['2026-11'] })).toEqual({ link: [], questions: [] });
    const undone = { month: '2026-11', txId: 'outro', amountCents: 1, date: '2026-11-05', forecastCents: 1, how: 'auto' as const, at: 'x', undoneAt: 'y' };
    expect(run([c], { links: [undone] })).toEqual({ link: [], questions: [] });
  });
  it('previsão já confirmada por você + crédito do banco: pergunta (salário em dobro)', () => {
    const d = base();
    d.recurrences = [{ ...REC, startMonth: '2026-11' }];
    d.transactions = [forecast('2026-11', { status: 'paid', paidDate: '2026-11-05' }), credit({})];
    const r = reconcileSalary(d, withSalary(), TODAY);
    expect(r.link).toEqual([]);
    expect(r.questions[0]).toMatchObject({ kind: 'dobro', month: '2026-11' });
  });
  it('salário que cai antes do dia (fim do mês anterior) é do mês seguinte', () => {
    const d = base();
    d.recurrences = [{ ...REC, startMonth: '2026-11', dayOfMonth: 1 }];
    d.transactions = [forecast('2026-12', { date: '2026-12-01' }), credit({ date: '2026-11-28' })];
    const r = reconcileSalary(d, withSalary({ payDay: 1 }), TODAY);
    expect(r.link.map((l) => l.month)).toEqual(['2026-12']);
  });
  it('reajuste: dois meses seguidos acima de 10% → sugere atualizar; recusado, não pergunta de novo para valor parecido', () => {
    const link = (month: string, amountCents: number) => ({ month, txId: 't' + month, amountCents, date: makeDate(month, 5), forecastCents: 390000, how: 'auto' as const, at: 'x' });
    const d = base();
    d.recurrences = [{ ...REC, startMonth: '2026-11' }];
    const links = [link('2026-10', 450000), link('2026-11', 450000)];
    expect(reconcileSalary(d, withSalary({ links }), TODAY).questions).toEqual([{ kind: 'reajuste', newCents: 450000, months: ['2026-11', '2026-10'] }]);
    expect(reconcileSalary(d, withSalary({ links, ignoredRaiseCents: 440000 }), TODAY).questions).toEqual([]);
    // um mês só diferente (variação normal) não sugere
    expect(reconcileSalary(d, withSalary({ links: [link('2026-10', 390000), link('2026-11', 450000)] }), TODAY).questions).toEqual([]);
  });
});

describe('não conta duas vezes', () => {
  it('com a associação, a renda do mês é só o crédito do banco; a previsão dos próximos meses continua', () => {
    const d = base();
    d.recurrences = [{ ...REC, startMonth: '2026-11', skipMonths: ['2026-11'] }];
    d.transactions = [credit({})]; // a previsão de novembro saiu
    const s = withSalary({ links: [{ month: '2026-11', txId: d.transactions[0].id, amountCents: 390000, date: '2026-11-05', forecastCents: 390000, how: 'auto', at: 'x' }] });
    expect(monthSummary(d, '2026-11').incomeCents).toBe(390000);
    const f = cashForecast(d, TODAY, 3);
    expect(f.months[0].incomeCents).toBe(0); // novembro: nada a receber
    expect(f.months[1].incomeCents).toBe(390000); // dezembro: previsão do salário
    expect(spendableView(d, s, '2026-11', TODAY).incomeSource).toBe('recebido');
    // não lembra "dia de salário" de um mês que já chegou pelo banco
    const notes = planNotifications(d, { ...s, notifications: { ...s.notifications, enabled: true } }, new Date('2026-11-01T08:00:00'), '2026-11-01');
    expect(notes.some((x) => x.key === 'salary:2026-11')).toBe(false);
    const d2 = { ...d, transactions: [forecast('2026-11')], recurrences: [{ ...REC, startMonth: '2026-11' }] };
    const s2 = { ...s, salary: { ...s.salary, links: [] } };
    expect(planNotifications(d2, { ...s2, notifications: { ...s2.notifications, enabled: true } }, new Date('2026-11-01T08:00:00'), '2026-11-01').some((x) => x.key === 'salary:2026-11')).toBe(true);
  });
});

describe('compatibilidade com backups e o banco atual', () => {
  it('configurações antigas (sem os campos novos) continuam valendo', () => {
    const old = { salary: { amountCents: 300000, payDay: 5, savePct: 20, investPct: 10 } } as Partial<Settings>;
    const m = mergeSettings(old);
    expect(m.salary).toMatchObject({ amountCents: 300000, payDay: 5, savePct: 20, investPct: 10, dismissedKeys: [], links: [], notSalaryTxIds: [], keepBothMonths: [] });
    expect(m.salary.bank).toBeUndefined();
  });
  it('valores estranhos vindos de arquivo são descartados', () => {
    const bad = { salary: { ...DEFAULT_SETTINGS.salary, bank: { key: '' }, links: [{ month: '2026-11' }, null, { month: '2026-11', txId: 'x', amountCents: 1, forecastCents: 1 }], dismissedKeys: 'x', ignoredRaiseCents: -5 } } as unknown as Partial<Settings>;
    const m = mergeSettings(bad);
    expect(m.salary.bank).toBeUndefined();
    expect(m.salary.links).toHaveLength(1);
    expect(m.salary.dismissedKeys).toEqual([]);
    expect(m.salary.ignoredRaiseCents).toBeUndefined();
  });
  it('backup antigo (formato 6, sem salário pelo banco) é aceito', () => {
    const { settings } = validateImported({ schema: 6, data: { transactions: [] }, settings: { salary: { amountCents: 100, payDay: 3, savePct: 0, investPct: 0 } } });
    expect(mergeSettings(settings as Partial<Settings>).salary.links).toEqual([]);
  });
});

describe('salário pelo banco no aparelho (confirmar, desfazer, perguntas)', () => {
  beforeEach(async () => {
    await closeDB();
    await deleteDB('grefinacia');
    await init();
    await upsert('accounts', { id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' });
  });
  const T = () => getState().today;
  const ym = () => monthOf(T());
  // crédito no dia 1 do mês (sempre no passado ou hoje, qualquer que seja a data do teste)
  const thisMonth = (p: Partial<Transaction> = {}) => credit({ date: makeDate(ym(), 1), paidDate: makeDate(ym(), 1), ...p });
  const occ = () => getState().data.transactions.filter((t) => t.recurrenceId === 'salary' && t.recurrenceMonth === ym());
  const snapshot = (id: string) => JSON.stringify(getState().data.transactions.find((t) => t.id === id));

  it('sem confirmação: nada muda; confirmando: a previsão do mês sai, o crédito do banco fica igual e há cópia de segurança', async () => {
    const prev = credit({ id: 'old', date: makeDate(addMonthsYM(ym(), -1), 1) });
    const cur = thisMonth({ id: 'cur' });
    await upsert('transactions', [prev, cur]);
    await rollDay();
    expect(getState().settings.salary.bank).toBeUndefined();
    expect(getState().settings.salary.links).toEqual([]);
    const c = salaryCandidates(getState().data, getState().settings, T())[0];
    expect(c.key).toBe('acme ltda');
    const before = snapshot('cur');
    const copies = (await listSafetyCopies()).length;
    await confirmSalaryFromBank(c, 390000, 1);
    expect(getState().settings.salary).toMatchObject({ amountCents: 390000, payDay: 1, bank: { key: 'acme ltda', accountId: 'a' } });
    expect(occ()).toEqual([]); // previsão deste mês saiu
    expect(getState().settings.salary.links).toMatchObject([{ month: ym(), txId: 'cur', how: 'auto', amountCents: 390000 }]);
    expect(snapshot('cur')).toBe(before); // lançamento do banco intacto
    expect((await listSafetyCopies()).length).toBeGreaterThan(copies);
    expect(monthSummary(getState().data, ym()).incomeCents).toBe(390000 + (monthOf(prev.date) === ym() ? 390000 : 0));
  });

  it('desfazer devolve a previsão (uma só), não associa de novo sozinho e não toca no crédito; dá para associar de novo', async () => {
    await upsert('transactions', [credit({ id: 'old', date: makeDate(addMonthsYM(ym(), -1), 1) }), thisMonth({ id: 'cur' })]);
    const c = salaryCandidates(getState().data, getState().settings, T())[0];
    await confirmSalaryFromBank(c, 390000, 1);
    const removedId = getState().settings.salary.links![0].restore?.id;
    const before = snapshot('cur');
    expect(await undoSalaryLink(ym())).toBeNull();
    expect(occ()).toHaveLength(1);
    expect(occ()[0]).toMatchObject({ status: 'pending', amountCents: 390000 });
    if (removedId) expect(occ()[0].id).toBe(removedId); // a mesma previsão de antes
    expect(getState().settings.salary.links![0].undoneAt).toBeTruthy();
    await rollDay();
    await reconcileSalaryNow();
    expect(occ()).toHaveLength(1); // nem duplicou, nem associou de novo
    expect(getState().settings.salary.links!.filter((l) => !l.undoneAt)).toEqual([]);
    expect(snapshot('cur')).toBe(before);
    expect(await relinkSalary(ym(), 'cur')).toBeNull();
    expect(occ()).toEqual([]);
    expect(getState().settings.salary.links!.filter((l) => !l.undoneAt)).toMatchObject([{ month: ym(), txId: 'cur', how: 'voce' }]);
  });

  it('salário em dobro: você confirmou "já caiu" e depois veio do banco → pergunta; "é o mesmo" fica o do banco, e desfazer devolve o seu', async () => {
    await saveSalary(390000, 1, 0, 0, 'a');
    const mine = occ()[0];
    await markPaid(mine, 'a', makeDate(ym(), 1));
    const s = getState().settings.salary;
    await confirmSalaryFromBank({ key: 'acme ltda', label: 'ACME', accountId: 'a' }, s.amountCents, s.payDay);
    await upsert('transactions', thisMonth({ id: 'cur' }));
    await reconcileSalaryNow();
    const q = reconcileSalary(getState().data, getState().settings, T()).questions;
    expect(q.map((x) => x.kind)).toEqual(['dobro']);
    expect(monthSummary(getState().data, ym()).incomeCents).toBe(780000); // ainda em dobro até você responder
    await answerSalaryQuestion(q[0], 'mesmo');
    expect(monthSummary(getState().data, ym()).incomeCents).toBe(390000);
    expect(occ()).toEqual([]);
    await undoSalaryLink(ym());
    expect(occ()).toMatchObject([{ id: mine.id, status: 'paid' }]); // volta exatamente como você tinha confirmado
  });

  it('bônus (dois créditos): você escolhe o salário; o outro fica como receita normal', async () => {
    await confirmSalaryFromBank({ key: 'acme ltda', label: 'ACME', accountId: 'a' }, 390000, 1);
    await upsert('transactions', [thisMonth({ id: 'sal' }), thisMonth({ id: 'bonus', amountCents: 200000, date: makeDate(ym(), 2) > T() ? makeDate(ym(), 1) : makeDate(ym(), 2) })]);
    await reconcileSalaryNow();
    const q = reconcileSalary(getState().data, getState().settings, T()).questions;
    expect(q[0]?.kind).toBe('dois');
    const bonus = snapshot('bonus');
    await answerSalaryQuestion(q[0], 'sal');
    expect(getState().settings.salary.links).toMatchObject([{ txId: 'sal', how: 'voce' }]);
    expect(snapshot('bonus')).toBe(bonus);
    expect(monthSummary(getState().data, ym()).incomeCents).toBe(590000); // salário + bônus, sem a previsão
  });

  it('"não é o salário" (valor muito diferente): fica guardado e não pergunta de novo', async () => {
    await confirmSalaryFromBank({ key: 'acme ltda', label: 'ACME', accountId: 'a' }, 390000, 1);
    await upsert('transactions', thisMonth({ id: 'big', amountCents: 900000 }));
    const q = reconcileSalary(getState().data, getState().settings, T()).questions;
    expect(q[0]?.kind).toBe('valor');
    await answerSalaryQuestion(q[0], 'nao');
    expect(getState().settings.salary.notSalaryTxIds).toContain('big');
    expect(reconcileSalary(getState().data, getState().settings, T()).questions).toEqual([]);
    expect(occ()).toHaveLength(1); // a previsão continua
  });

  it('salvar o plano do salário mantém o salário pelo banco e não recria a previsão do mês associado (nem ao zerar e voltar)', async () => {
    await upsert('transactions', [credit({ id: 'old', date: makeDate(addMonthsYM(ym(), -1), 1) }), thisMonth({ id: 'cur' })]);
    await confirmSalaryFromBank(salaryCandidates(getState().data, getState().settings, T())[0], 390000, 1);
    await saveSalary(400000, 1, 20, 10, 'a');
    expect(getState().settings.salary.bank?.key).toBe('acme ltda');
    expect(getState().settings.salary.links).toHaveLength(1);
    expect(occ()).toEqual([]);
    await saveSalary(0, 1, 20, 10, 'a');
    await saveSalary(400000, 1, 20, 10, 'a');
    expect(occ()).toEqual([]);
    expect(monthSummary(getState().data, ym()).incomeCents).toBe(390000 + (monthOf(makeDate(addMonthsYM(ym(), -1), 1)) === ym() ? 390000 : 0));
  });
});

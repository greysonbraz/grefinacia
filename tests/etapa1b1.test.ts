import { beforeEach, describe, expect, it } from 'vitest';
import { deleteDB } from 'idb';
import { bankCreditsForPick, candidateFromTx, payerDoc, payerMatch, reconcileSalary, salaryCandidates, salaryKey, spendableView, weakPayer } from '../src/domain/salary';
import { monthSummary } from '../src/domain/ledger';
import { cashForecast } from '../src/domain/analysis';
import { planNotifications } from '../src/domain/notifications';
import { closeDB, listSafetyCopies, mergeSettings } from '../src/db/db';
import { validateImported } from '../src/services/validate';
import { DEFAULT_SETTINGS, emptyData } from '../src/lib/defaults';
import { addMonthsYM, makeDate, monthOf } from '../src/lib/dates';
import type { AppData, Recurrence, Settings, Transaction } from '../src/lib/types';
import { answerSalaryQuestion, confirmSalaryFromBank, getState, init, linkSalaryManually, markPaid, reconcileSalaryNow, relinkSalary, remove, rollDay, saveSalary, undoSalaryLink, upsert } from '../src/state/store';

// Etapa 1b.1 — salário pelo banco (F3). Pagador "ACME LTDA", conta "a", salário de R$ 3.900 por volta do dia 5.
let n = 0;
const credit = (p: Partial<Transaction>): Transaction => ({ id: 'b' + n++, type: 'income', kind: 'outro_rendimento', description: 'Pix recebido - ACME LTDA 12.345.678/0001-90', amountCents: 390000, categoryId: 'outros_rec', date: '2026-11-05', paymentMethod: 'pix', status: 'paid', paidDate: '2026-11-05', accountId: 'a', source: 'import', fitId: 'f' + n, createdAt: n, ...p });
const SRC = { key: 'acme ltda', label: 'Pix recebido - ACME LTDA', accountId: 'a', confirmedAt: '2026-11-01T00:00:00.000Z' };
const REC: Recurrence = { id: 'salary', type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', paymentMethod: 'transferencia', accountId: 'a', dayOfMonth: 5, startMonth: '2026-10', active: true, source: 'salary' };
const forecast = (ym: string, p: Partial<Transaction> = {}): Transaction => ({ id: 'prev-' + ym, type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', date: makeDate(ym, 5), paymentMethod: 'transferencia', status: 'pending', accountId: 'a', recurrenceId: 'salary', recurrenceMonth: ym, source: 'salary', createdAt: 1, ...p });
const base = (): AppData => { const d = emptyData(); d.accounts = [{ id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' }]; return d; };
const withSalary = (s: Partial<Settings['salary']> = {}): Settings => ({ ...DEFAULT_SETTINGS, salary: { ...DEFAULT_SETTINGS.salary, amountCents: 390000, payDay: 5, bank: SRC, ...s } });
const TODAY = '2026-11-29';
const NONE = { link: [], repoint: [], questions: [] };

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
    expect(r).toEqual(NONE);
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
    expect(run([credit({ date: '2026-11-20' })])).toEqual(NONE);
    expect(run([credit({ description: 'Pix recebido OUTRA EMPRESA' })])).toEqual(NONE);
    expect(run([credit({ accountId: 'b' })])).toEqual(NONE);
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
    expect(run([c], { notSalaryTxIds: [c.id] })).toEqual(NONE);
    expect(run([c], { keepBothMonths: ['2026-11'] })).toEqual(NONE);
    const undone = { month: '2026-11', txId: 'outro', amountCents: 1, date: '2026-11-05', forecastCents: 1, how: 'auto' as const, at: 'x', undoneAt: 'y' };
    expect(run([c], { links: [undone] })).toEqual(NONE);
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
    d.transactions = ['2026-10', '2026-11'].map((m) => credit({ id: 't' + m, date: makeDate(m, 5) }));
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

// ======================= verificações pedidas pelo dono antes da aprovação (30/11/2026) =======================
describe('verificação 3 — salário abaixo de R$ 300 e identificação à mão', () => {
  it('abaixo de R$ 300 não é sugerido sozinho, mas aparece para escolher à mão e funciona igual depois de confirmado', () => {
    const d = base();
    d.transactions = [credit({ amountCents: 25000, date: '2026-10-05' }), credit({ id: 'small', amountCents: 25000 })];
    expect(salaryCandidates(d, DEFAULT_SETTINGS, TODAY)).toEqual([]);
    const pick = bankCreditsForPick(d, DEFAULT_SETTINGS, TODAY);
    expect(pick.map((t) => t.id)).toContain('small');
    const c = candidateFromTx(d, pick.find((t) => t.id === 'small')!);
    expect(c).toMatchObject({ key: 'acme ltda', amountCents: 25000, payDay: 5, months: 2 });
    d.recurrences = [{ ...REC, startMonth: '2026-11', amountCents: 25000 }];
    d.transactions.push(forecast('2026-11', { amountCents: 25000 }));
    const r = reconcileSalary(d, withSalary({ amountCents: 25000, bank: { ...SRC, key: c.key } }), TODAY);
    expect(r.link.map((l) => l.tx.id)).toEqual(['small']);
  });
  it('descrição sem nome do pagador ("CRED SALARIO"): só à mão, e o app pergunta todo mês (nunca associa sozinho)', () => {
    const d = base();
    const tx = credit({ description: 'CRED SALARIO', categoryId: 'salario', kind: 'salario' });
    d.transactions = [tx, forecast('2026-11')];
    d.recurrences = [{ ...REC, startMonth: '2026-11' }];
    expect(salaryCandidates(d, DEFAULT_SETTINGS, TODAY)).toEqual([]);
    const c = candidateFromTx(d, tx);
    expect(c.key).toBe('frase:cred salario');
    expect(weakPayer(c)).toBe(true);
    const r = reconcileSalary(d, withSalary({ bank: { ...SRC, key: c.key } }), TODAY);
    expect(r.link).toEqual([]);
    expect(r.questions).toMatchObject([{ kind: 'parecido', month: '2026-11' }]);
  });
});

describe('verificação 4 — mudanças na descrição do pagador', () => {
  const SRCDOC = { ...SRC, doc: '12345678000190' };
  it('o mesmo pagador escrito de jeitos diferentes continua sendo o mesmo', () => {
    for (const d of ['Pix recebido - ACME LTDA 12.345.678/0001-90', 'PIX RECEBIDO ACME LTDA', 'TED ACME LTDA FOLHA 11/2026', 'Crédito de salário ACME LTDA', 'Pix recebido: "Cp :00000000-ACME LTDA"', 'PIX REC ACME LTDA', 'Pix recebido - ACME LTDA (filial)', 'LTDA ACME - SALARIO NOV'])
      expect([d, payerMatch(SRCDOC, d)]).toEqual([d, 'mesmo']);
  });
  it('outro CNPJ, palavra a mais ou a menos: "parecido" (só pergunta); outro nome: nada', () => {
    expect(payerDoc('Pix recebido - ACME LTDA 99.999.999/0001-99')).toBe('99999999000199');
    expect(payerMatch(SRCDOC, 'Pix recebido - ACME LTDA 99.999.999/0001-99')).toBe('parecido');
    expect(payerMatch(SRCDOC, 'PIX RECEBIDO ACME COMERCIO LTDA')).toBe('parecido');
    expect(payerMatch(SRCDOC, 'PIX RECEBIDO ACME')).toBe('parecido');
    expect(payerMatch(SRCDOC, 'PIX RECEBIDO BETA LTDA')).toBe('outro'); // só o "LTDA" em comum não aproxima
    expect(payerMatch(SRCDOC, 'Pix recebido Maria Souza')).toBe('outro');
  });
  const run = (txs: Transaction[], src: Settings['salary']['bank'] = SRCDOC) => {
    const d = base();
    d.recurrences = [{ ...REC, startMonth: '2026-11' }];
    d.transactions = [forecast('2026-11'), ...txs];
    return reconcileSalary(d, withSalary({ bank: src }), TODAY);
  };
  it('crédito parecido com valor e dia de salário: pergunta, nunca associa sozinho', () => {
    for (const desc of ['Pix recebido - ACME LTDA 99.999.999/0001-99', 'PIX RECEBIDO ACME COMERCIO LTDA']) {
      const r = run([credit({ description: desc })]);
      expect(r.link).toEqual([]);
      expect(r.questions).toMatchObject([{ kind: 'parecido', month: '2026-11' }]);
    }
  });
  it('outro pagador com o mesmo valor e no mesmo dia: ignorado', () => {
    expect(run([credit({ description: 'PIX RECEBIDO BETA SERVICOS LTDA' })])).toEqual(NONE);
  });
  it('pagador de uma palavra só e sem CPF/CNPJ ("PIX RECEBIDO MARIA"): sempre pergunta', () => {
    const src = { ...SRC, key: salaryKey('PIX RECEBIDO MARIA') };
    expect(weakPayer(src)).toBe(true);
    const r = run([credit({ description: 'PIX RECEBIDO MARIA' })], src);
    expect(r.link).toEqual([]);
    expect(r.questions.map((q) => q.kind)).toEqual(['parecido']);
    // com CPF na descrição a identificação fica forte
    const strong = { ...SRC, key: 'maria', doc: '12345678900' };
    expect(run([credit({ description: 'PIX RECEBIDO MARIA 123.456.789-00' })], strong).link).toHaveLength(1);
  });
  it('sem conta definida no pagador: pergunta em vez de associar', () => {
    const r = run([credit({})], { ...SRC, accountId: undefined });
    expect(r.link).toEqual([]);
    expect(r.questions.map((q) => q.kind)).toEqual(['parecido']);
  });
  it('salário do pagador certo + crédito parecido no mesmo período: associa só o certo; o parecido fica como receita normal', () => {
    const r = run([credit({ id: 'ok' }), credit({ id: 'other', description: 'Pix recebido - ACME LTDA 99.999.999/0001-99', amountCents: 380000 })]);
    expect(r.link.map((l) => l.tx.id)).toEqual(['ok']);
    expect(r.questions).toEqual([]);
  });
});

describe('verificação 5 — desfazer e associar de novo nunca duplicam', () => {
  beforeEach(async () => {
    await closeDB();
    await deleteDB('grefinacia');
    await init();
    await upsert('accounts', { id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' });
  });
  const T = () => getState().today;
  const ym = () => monthOf(T());
  const occ = () => getState().data.transactions.filter((t) => t.recurrenceId === 'salary' && t.recurrenceMonth === ym());
  const active = () => (getState().settings.salary.links ?? []).filter((l) => !l.undoneAt && l.month === ym());
  const income = () => monthSummary(getState().data, ym()).incomeCents;
  const setup = async () => {
    await upsert('transactions', credit({ id: 'cur', date: makeDate(ym(), 1), paidDate: makeDate(ym(), 1) }));
    await confirmSalaryFromBank({ key: 'acme ltda', label: 'ACME', accountId: 'a' }, 390000, 1);
    expect(active()).toHaveLength(1);
  };
  // em qualquer momento: no máximo uma associação no mês, e previsão só quando não há associação
  const invariant = (extra = 0) => {
    expect(active().length).toBeLessThanOrEqual(1);
    expect(occ()).toHaveLength(active().length ? 0 : 1);
    expect(income()).toBe(390000 + extra + (active().length ? 0 : 390000)); // crédito + (previsão só se desfeito)
  };

  it('desfazer e associar de novo várias vezes seguidas', async () => {
    await setup();
    for (let i = 0; i < 3; i++) {
      expect(await undoSalaryLink(ym())).toBeNull();
      invariant();
      await rollDay();
      invariant();
      expect(await relinkSalary(ym(), 'cur')).toBeNull();
      invariant();
    }
  });
  it('toque duplo em "Associar de novo" e em "Desfazer"', async () => {
    await setup();
    await undoSalaryLink(ym());
    const res = await Promise.all([relinkSalary(ym(), 'cur'), relinkSalary(ym(), 'cur')]);
    expect(res.filter((x) => x === null)).toHaveLength(1);
    invariant();
    const res2 = await Promise.all([undoSalaryLink(ym()), undoSalaryLink(ym())]);
    expect(res2.filter((x) => x === null)).toHaveLength(1);
    invariant();
  });
  it('desfazer enquanto o app vira o dia ou sincroniza', async () => {
    await setup();
    await Promise.all([undoSalaryLink(ym()), rollDay(), reconcileSalaryNow(), rollDay()]);
    invariant();
    await Promise.all([relinkSalary(ym(), 'cur'), rollDay(), reconcileSalaryNow()]);
    invariant();
  });
  it('duas respostas ao mesmo tempo (toque em dois créditos) associam só um', async () => {
    await confirmSalaryFromBank({ key: 'acme ltda', label: 'ACME', accountId: 'a' }, 390000, 1);
    await upsert('transactions', [credit({ id: 's1', date: makeDate(ym(), 1) }), credit({ id: 's2', date: makeDate(ym(), 1) })]);
    const q = reconcileSalary(getState().data, getState().settings, T()).questions[0];
    expect(q.kind).toBe('dois');
    await Promise.all([answerSalaryQuestion(q, 's1'), answerSalaryQuestion(q, 's2')]);
    expect(active()).toHaveLength(1);
    expect(occ()).toEqual([]);
  });
  it('associar à mão recusa mês já associado e crédito já usado em outro mês', async () => {
    await setup();
    await upsert('transactions', credit({ id: 'outro', amountCents: 10000, description: 'Pix recebido Fulano', date: makeDate(ym(), 1) }));
    expect(await linkSalaryManually(ym(), 'outro')).toMatch(/já tem um salário/);
    expect(await linkSalaryManually(addMonthsYM(ym(), 1), 'cur')).toMatch(/já está associado/);
    invariant(10000);
  });
  it('crédito apagado e importado de novo (mesma identificação do banco): a associação passa para ele, sem previsão e sem pergunta', async () => {
    await setup();
    const fit = getState().data.transactions.find((t) => t.id === 'cur')!.fitId;
    await remove('transactions', 'cur');
    await upsert('transactions', credit({ id: 'cur2', fitId: fit, date: makeDate(ym(), 1), paidDate: makeDate(ym(), 1) }));
    await rollDay();
    expect(active()).toMatchObject([{ txId: 'cur2' }]);
    expect(reconcileSalary(getState().data, getState().settings, T()).questions).toEqual([]);
    invariant();
    expect(spendableView(getState().data, getState().settings, ym(), T()).incomeSource).toBe('recebido');
  });
  it('crédito apagado e não importado de novo: pergunta e "Devolver a previsão" devolve uma só', async () => {
    await setup();
    await remove('transactions', 'cur');
    await rollDay();
    const q = reconcileSalary(getState().data, getState().settings, T()).questions;
    expect(q.map((x) => x.kind)).toEqual(['sumiu']);
    await Promise.all([answerSalaryQuestion(q[0], 'devolver'), answerSalaryQuestion(q[0], 'devolver')]);
    expect(occ()).toHaveLength(1);
    expect(active()).toEqual([]);
    expect(income()).toBe(390000); // só a previsão
  });
  it('se houver duas previsões no mesmo mês (dado antigo com defeito), associar tira as duas e desfazer devolve uma', async () => {
    await saveSalary(390000, 1, 0, 0, 'a');
    const one = occ()[0];
    await upsert('transactions', { ...one, id: 'copia' });
    expect(occ()).toHaveLength(2);
    await confirmSalaryFromBank({ key: 'acme ltda', label: 'ACME', accountId: 'a' }, 390000, 1);
    await upsert('transactions', credit({ id: 'cur', date: makeDate(ym(), 1) }));
    await reconcileSalaryNow();
    expect(occ()).toEqual([]);
    await undoSalaryLink(ym());
    expect(occ()).toHaveLength(1);
  });
});

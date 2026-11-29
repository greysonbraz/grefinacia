import { beforeEach, describe, expect, it } from 'vitest';
import { deleteDB } from 'idb';
import { autoPayDue, canPayInvoice, cardBills, closingDateFor, featuredBill, invoiceStatus, prepaidFutureBills, undoablePayments } from '../src/domain/bills';
import { deleteScopes, deletionPlan } from '../src/domain/deletion';
import { dueForCardPurchase } from '../src/domain/installments';
import { buildPreview, invoicePaymentSuspects, looksLikeInvoicePayment } from '../src/domain/importer';
import { buildInstallments } from '../src/domain/ledger';
import { closeDB, listSafetyCopies, mergeSettings } from '../src/db/db';
import { DEFAULT_SETTINGS, emptyData } from '../src/lib/defaults';
import { addDays, addMonthsYM, makeDate, monthOf } from '../src/lib/dates';
import type { AppData, Card, Recurrence, Transaction } from '../src/lib/types';
import { autoPayBankCards, deleteWithScope, getState, init, payInvoice, restoreIgnored, saveTransaction, undoInvoicePayment, updateSettings, upsert } from '../src/state/store';

// cartão do Inter: fecha dia 30, vence dia 7 do mês seguinte
const CARD: Card = { id: 'c', name: 'Inter', closingDay: 30, dueDay: 7, accountId: 'a' } as Card;
let n = 0;
const t = (p: Partial<Transaction>): Transaction => ({ id: 'x' + n++, type: 'expense', kind: 'cartao', description: 'Compra', amountCents: 1000, categoryId: 'compras', date: '2026-11-10', paymentMethod: 'credito', cardId: 'c', status: 'pending', dueDate: '2026-12-07', createdAt: n, ...p });
const base = (): AppData => { const d = emptyData(); d.cards = [CARD]; d.accounts = [{ id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' }]; return d; };

describe('F1 — situação da fatura', () => {
  it('fechamento: o do banco quando informado; senão pelo dia do cartão', () => {
    expect(closingDateFor(CARD, '2026-12-07')).toBe('2026-11-30');
    expect(closingDateFor(CARD, '2026-12-07', [{ dueDate: '2026-12-08', closingDate: '2026-11-28' }])).toBe('2026-11-28');
    expect(closingDateFor({ closingDay: 3, dueDay: 10 }, '2026-12-10')).toBe('2026-12-03');
  });
  it('futura, aberta, fechada, vencida e paga', () => {
    const pend = [t({})];
    expect(invoiceStatus(pend, '2026-12-07', '2026-11-30', '2026-11-29')).toBe('aberta');
    expect(invoiceStatus(pend, '2026-12-07', '2026-11-30', '2026-12-01')).toBe('fechada');
    expect(invoiceStatus(pend, '2026-12-07', '2026-11-30', '2026-12-08')).toBe('vencida');
    expect(invoiceStatus(pend, '2027-03-07', '2027-02-28', '2026-11-29')).toBe('futura');
    expect(invoiceStatus([t({ status: 'paid' })], '2026-12-07', '2026-11-30', '2026-12-08')).toBe('paga');
    expect(invoiceStatus([], '2026-11-07', '2026-10-30', '2026-11-29')).toBe('paga');
  });
  it('só fechada ou vencida pode ser paga', () => {
    expect(['futura', 'aberta', 'fechada', 'vencida', 'paga'].filter((s) => canPayInvoice(s as never))).toEqual(['fechada', 'vencida']);
  });
  it('em destaque: vencida > fechada > aberta > próxima futura; as outras ficam em "Ver todas"', () => {
    const d = base();
    d.transactions = [t({ dueDate: '2026-12-07' }), t({ dueDate: '2027-01-07' }), t({ dueDate: '2027-02-07' })];
    const bills = cardBills(d, 'c', '2026-11-29');
    expect(bills.map((b) => b.status)).toEqual(['aberta', 'futura', 'futura']);
    expect(featuredBill(bills)?.dueDate).toBe('2026-12-07');
    d.transactions.push(t({ dueDate: '2026-11-07' }));
    expect(featuredBill(cardBills(d, 'c', '2026-11-29'))?.status).toBe('vencida');
  });
  it('desfazer: só o que o app pagou ou fatura que ainda não venceu; nunca o que o banco trouxe pago', () => {
    const items = [t({ status: 'paid', paidVia: 'app' }), t({ status: 'paid', paidVia: 'vencimento' }), t({ status: 'paid' }), t({})];
    expect(undoablePayments(items, '2026-12-07', '2026-11-29')).toHaveLength(3); // a sem marca conta porque ainda não venceu
    expect(undoablePayments(items, '2026-11-07', '2026-11-29')).toHaveLength(2); // venceu: a sem marca veio paga do banco
  });
  it('faturas futuras pagas por engano (versões antigas) aparecem para revisar', () => {
    const d = base();
    d.transactions = [t({ status: 'paid', dueDate: '2027-01-07' }), t({ status: 'paid', dueDate: '2027-01-07' }), t({ status: 'paid', dueDate: '2026-11-07' }), t({ status: 'paid', paidVia: 'app', dueDate: '2027-02-07' })];
    expect(prepaidFutureBills(d, '2026-11-29')).toEqual([{ cardId: 'c', dueDate: '2027-01-07', cents: 2000, count: 2 }]);
  });
  it('cartão ligado ao banco: paga no vencimento só a partir da data da regra, e não refaz o que você desfez', () => {
    const d = base();
    d.transactions = [t({ dueDate: '2026-12-07' }), t({ dueDate: '2026-11-07' }), t({ dueDate: '2026-12-07', paidVia: 'desfeito' }), t({ dueDate: '2027-01-07' })];
    const out = autoPayDue(d, new Set(['c']), '2026-11-29', '2026-12-08');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ status: 'paid', paidDate: '2026-12-07', accountId: 'a', paidVia: 'vencimento' });
    expect(autoPayDue(d, new Set(), '2026-11-29', '2026-12-08')).toEqual([]);
  });
});

describe('F13/F14 — parcela continua na sua fatura', () => {
  it('parcela vinda do banco (mesma data da compra) vai n−1 meses depois; lançada à mão segue a data dela', () => {
    const d = base();
    const p2 = t({ description: 'TIKTOK (2/10)', date: '2026-11-07', installment: { groupId: 'imp:1', number: 2, total: 10 } });
    d.transactions = [t({ description: 'TIKTOK (1/10)', date: '2026-11-07', installment: { groupId: 'imp:1', number: 1, total: 10 } }), p2];
    expect(dueForCardPurchase(CARD, p2, d)).toBe('2027-01-07');
    const manual = buildInstallments({ type: 'expense', kind: 'parcelada', description: 'Geladeira', amountCents: 10000, categoryId: 'compras', paymentMethod: 'credito' } as never, 10000, 3, '2026-11-10', CARD);
    d.transactions = manual;
    expect(dueForCardPurchase(CARD, manual[1], d)).toBe(manual[1].dueDate);
    expect(dueForCardPurchase(CARD, t({ date: '2026-11-10' }), d)).toBe('2026-12-07');
  });
});

describe('F4 — exclusão com escolha', () => {
  const group = () => [1, 2, 3, 4].map((k) => t({ id: 'g' + k, description: `Loja (${k}/4)`, installment: { groupId: 'g', number: k, total: 4 }, amountCents: 2500 }));
  it('parcela: só esta, esta e as próximas, todas', () => {
    const d = base();
    d.transactions = group();
    expect(deleteScopes(d.transactions[1], d)).toEqual(['one', 'next', 'all']);
    expect(deleteScopes(d.transactions[3], d)).toEqual(['one', 'all']);
    expect(deletionPlan(d.transactions[1], 'one', d, '').count).toBe(1);
    expect(deletionPlan(d.transactions[1], 'next', d, '')).toMatchObject({ count: 3, totalCents: 7500, needsBackup: true });
    expect(deletionPlan(d.transactions[1], 'all', d, '').count).toBe(4);
  });
  it('recorrente: só este mês pula o mês; encerrar para de criar e tira os pendentes daqui em diante', () => {
    const d = base();
    const r: Recurrence = { id: 'r', type: 'expense', kind: 'fixa', description: 'Aluguel', amountCents: 150000, categoryId: 'moradia', paymentMethod: 'pix', dayOfMonth: 5, startMonth: '2026-09', active: true };
    d.recurrences = [r];
    d.transactions = ['2026-09', '2026-10', '2026-11', '2026-12'].map((m, k) => t({ id: 'r' + k, recurrenceId: 'r', recurrenceMonth: m, status: k < 2 ? 'paid' : 'pending', cardId: undefined, paymentMethod: 'pix' }));
    expect(deleteScopes(d.transactions[2], d)).toEqual(['one', 'end']);
    expect(deletionPlan(d.transactions[2], 'one', d, '').recurrence?.skipMonths).toEqual(['2026-11']);
    const end = deletionPlan(d.transactions[2], 'end', d, '');
    expect(end.recurrence).toMatchObject({ endMonth: '2026-10', active: true });
    expect(end.remove.map((x) => x.id)).toEqual(['r2', 'r3']);
    expect(deletionPlan(d.transactions[0], 'end', d, '').recurrence?.active).toBe(false);
  });
  it('do banco: vai para os ignorados', () => {
    const d = base();
    const x = t({ source: 'import', fitId: 'of:123', description: 'Recarga', amountCents: 2000, date: '2026-11-24' });
    d.transactions = [x];
    expect(deletionPlan(x, 'one', d, 'agora').ignore).toEqual([{ fitId: 'of:123', description: 'Recarga', amountCents: 2000, date: '2026-11-24', at: 'agora' }]);
  });
  it('ignorado não volta na importação', () => {
    const d = base();
    const settings = { ...DEFAULT_SETTINGS, bank: { ...DEFAULT_SETTINGS.bank, ignored: [{ fitId: 'of:1', description: 'x', amountCents: 1, date: '2026-11-01', at: '' }] } };
    const rows = buildPreview({ format: 'csv', kind: 'conta', rows: [{ date: '2026-11-01', amount: -100, description: 'Recarga', fitId: 'of:1' }, { date: '2026-11-02', amount: -200, description: 'Mercado', fitId: 'of:2' }], warnings: [] }, { kind: 'conta', accountId: 'a' }, d, settings);
    expect(rows.map((r) => [r.flag ?? null, r.include])).toEqual([['ignorado', false], [null, true]]);
  });
  it('configurações: lista de ignorados e data da regra são validadas', () => {
    const s = mergeSettings({ bank: { ...DEFAULT_SETTINGS.bank, ignored: [{ fitId: 'of:1', description: 'a', amountCents: 1, date: '2026-11-01', at: '' }, { fitId: '' } as never], autoPaySince: 'lixo' } as never });
    expect(s.bank.ignored).toHaveLength(1);
    expect(s.bank.autoPaySince).toBeUndefined();
    expect(mergeSettings({}).analysis.keptInvoicePayments).toEqual([]);
  });
});

describe('F2 — pagamento de fatura lançado como gasto', () => {
  it('reconhece pagamento de fatura, mas não pagamento de outras coisas', () => {
    for (const s of ['Total do cartão inter', 'Pagamento de fatura', 'Pgto fatura Nubank', 'Fatura do cartão', 'Pagamento cartão de crédito']) expect(looksLikeInvoicePayment(s), s).toBe(true);
    for (const s of ['Pagamento de seguro Itaú', 'Pagamento de boleto Sanepar', 'Mercado', 'Cartão presente Amazon']) expect(looksLikeInvoicePayment(s), s).toBe(false);
  });
  it('só lançados à mão e ainda não mantidos', () => {
    const d = base();
    const a = t({ description: 'Total do cartão inter', source: 'manual' });
    d.transactions = [a, t({ description: 'Pagamento de fatura', source: 'import' }), t({ description: 'Mercado' })];
    expect(invoicePaymentSuspects(d).map((x) => x.id)).toEqual([a.id]);
    expect(invoicePaymentSuspects(d, [a.id])).toEqual([]);
  });
});

describe('ações com o banco do aparelho (pagar, desfazer, excluir, ignorar)', () => {
  beforeEach(async () => {
    await closeDB();
    await deleteDB('grefinacia');
    await init();
  });
  const today = () => getState().today;

  it('Pagar recusa fatura futura/aberta; paga a fechada com cópia de segurança; desfazer volta ao estado anterior', async () => {
    const T = today();
    const closedDue = addDays(T, 5); // vence daqui a 5 dias, fechou ontem
    const card: Card = { id: 'c', name: 'Inter', closingDay: Number(addDays(T, -1).slice(8, 10)), dueDay: Number(closedDue.slice(8, 10)), accountId: 'a' } as Card;
    await upsert('accounts', { id: 'a', name: 'Conta', kind: 'corrente', initialCents: 100000, initialDate: '2026-01-01' });
    await upsert('cards', card);
    const futureDue = makeDate(addMonthsYM(monthOf(T), 3), 7);
    await upsert('transactions', [t({ id: 'f1', dueDate: futureDue, date: T }), t({ id: 'p1', dueDate: closedDue, date: addDays(T, -10), amountCents: 3000 })]);
    const bills = cardBills(getState().data, 'c', T, [{ dueDate: closedDue, closingDate: addDays(T, -1), totalCents: 3000 }]);
    expect(bills.find((b) => b.dueDate === futureDue)?.status).toBe('futura');
    expect(await payInvoice('c', futureDue, 'a')).toMatch(/fechada ou vencida/);
    expect(getState().data.transactions.find((x) => x.id === 'f1')?.status).toBe('pending');
    const before = (await listSafetyCopies()).length;
    const st = cardBills(getState().data, 'c', T).find((b) => b.dueDate === closedDue)?.status;
    expect(st).toBe('fechada'); // fechou ontem e vence em 5 dias, pelo dia do cartão
    {
      expect(await payInvoice('c', closedDue, 'a')).toBeNull();
      expect(getState().data.transactions.find((x) => x.id === 'p1')).toMatchObject({ status: 'paid', paidVia: 'app', accountId: 'a', paidDate: T });
      expect((await listSafetyCopies()).length).toBe(before + 1);
      expect(await undoInvoicePayment('c', closedDue)).toBeNull();
      const back = getState().data.transactions.find((x) => x.id === 'p1')!;
      expect(back).toMatchObject({ status: 'pending', paidVia: 'desfeito' });
      expect(back.paidDate).toBeUndefined();
      expect(back.accountId).toBeUndefined();
    }
  });

  it('editar uma parcela não a devolve para a primeira fatura (F13)', async () => {
    await upsert('cards', CARD);
    const p1 = t({ id: 'i1', description: 'TIKTOK (1/3)', date: '2026-11-07', dueDate: '2026-12-07', installment: { groupId: 'imp:z', number: 1, total: 3 } });
    const p2 = t({ id: 'i2', description: 'TIKTOK (2/3)', date: '2026-11-07', dueDate: '2027-01-07', installment: { groupId: 'imp:z', number: 2, total: 3 } });
    await upsert('transactions', [p1, p2]);
    await saveTransaction({ ...p2, categoryId: 'lazer' });
    expect(getState().data.transactions.find((x) => x.id === 'i2')).toMatchObject({ dueDate: '2027-01-07', categoryId: 'lazer' });
    await saveTransaction({ ...p2, date: '2026-11-08' }); // mudou a data: recalcula mantendo o deslocamento da parcela
    expect(getState().data.transactions.find((x) => x.id === 'i2')?.dueDate).toBe('2027-01-07');
  });

  it('excluir "todas" faz cópia; do banco vai para ignorados e restaurar tira da lista', async () => {
    const g = [1, 2, 3].map((k) => t({ id: 'q' + k, description: `Loja (${k}/3)`, installment: { groupId: 'qq', number: k, total: 3 }, source: 'import', fitId: 'of:q' + k, cardId: undefined, paymentMethod: 'pix' }));
    await upsert('transactions', g);
    const before = (await listSafetyCopies()).length;
    expect(await deleteWithScope(g[0], 'all')).toBe(3);
    expect(getState().data.transactions.some((x) => x.id.startsWith('q'))).toBe(false);
    expect((await listSafetyCopies()).length).toBe(before + 1);
    expect(getState().settings.bank.ignored?.map((x) => x.fitId)).toEqual(['of:q1', 'of:q2', 'of:q3']);
    await restoreIgnored('of:q2');
    expect(getState().settings.bank.ignored?.map((x) => x.fitId)).toEqual(['of:q1', 'of:q3']);
  });

  it('regra automática: sem cartão ligado ao banco não faz nada; com cartão, guarda a data e só paga dali em diante', async () => {
    expect(await autoPayBankCards()).toBe(0);
    expect(getState().settings.bank.autoPaySince).toBeUndefined();
    await upsert('cards', CARD);
    await updateSettings({ bank: { ...getState().settings.bank, links: { pc: { kind: 'cartao', id: 'c' } } } });
    await upsert('transactions', t({ id: 'old', dueDate: addDays(today(), -3) }));
    expect(await autoPayBankCards()).toBe(0); // primeira vez: só guarda a data
    expect(getState().settings.bank.autoPaySince).toBe(today());
    expect(getState().data.transactions.find((x) => x.id === 'old')?.status).toBe('pending'); // venceu antes da regra: fica para você decidir
  });
});

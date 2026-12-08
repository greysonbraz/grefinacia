import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteDB } from 'idb';
import { bankMatch, NOT_AVAILABLE, originOf, reviewableIds, reviewBills, undoneBillChecks } from '../src/domain/billReview';
import { autoPayDue, cardBills, prepaidFutureBills, undoablePayments } from '../src/domain/bills';
import { accountBillPayments, autoSelect, mergeBillPayments, toStatement } from '../src/domain/bankSync';
import { buildPreview } from '../src/domain/importer';
import { accountBalance, monthSummary } from '../src/domain/ledger';
import { closeDB, listSafetyCopies, mergeSettings } from '../src/db/db';
import { validateImported } from '../src/services/validate';
import { forgetPluggyKey, type PluggyAccount, type PluggyTransaction } from '../src/services/pluggy';
import { setSecretStoreForTests } from '../src/services/secrets';
import { DEFAULT_SETTINGS, emptyData } from '../src/lib/defaults';
import type { Account, AppData, BankBillPayment, Card, ImportBatch, Settings, Transaction } from '../src/lib/types';
import { answerUndoneBill, getState, init, linkBankAccount, recognizeBillPayments, reopenUndoneBill, revertBillReview, reviewBill, rollDay, syncBank, updateSettings, upsert } from '../src/state/store';

// Versão 1.29.3 — Parte 5: revisão das faturas pagas antes do vencimento, compra por compra, e a decisão D4 (fatura
// desfeita na revisão nunca é paga pela data; só pelo banco com correspondência segura; senão o Início pergunta).
// Dados fictícios: "Cartão Roxo" (fecha dia 30, vence dia 7, pago pela "Conta Azul"). Nenhum dado real.
const CARD: Card = { id: 'k', name: 'Cartão Roxo', closingDay: 30, dueDay: 7, accountId: 'a' };
const ACC: Account = { id: 'a', name: 'Conta Azul', kind: 'corrente', initialCents: 500000, initialDate: '2026-01-01' };
const OFX: ImportBatch = { id: 'imp-ofx', createdAt: '2026-11-10T10:00:00.000Z', fileName: 'fatura-nov.ofx', format: 'ofx', cardId: 'k', count: 1, incomeCents: 0, expenseCents: 4000, from: '2026-11-01', to: '2026-11-30' };
const PLUGGY: ImportBatch = { ...OFX, id: 'imp-pg', fileName: 'Meu Pluggy · Banco · PLATINUM', format: 'csv' };
let n = 0;
const buy = (p: Partial<Transaction>): Transaction => ({ id: 'b' + n++, type: 'expense', kind: 'cartao', description: 'ALFA MERCADO', amountCents: 10000, categoryId: 'compras', date: '2026-11-12', paymentMethod: 'credito', cardId: 'k', status: 'paid', paidDate: '2026-11-20', accountId: 'a', dueDate: '2027-01-07', createdAt: n, ...p });
const txs = (): Transaction[] => [
  buy({ id: 'j1', description: 'ALFA MERCADO', amountCents: 12345, fitId: 'of:J1', source: 'import', date: '2026-11-05' }),
  buy({ id: 'j2', description: 'BETA FARMA', amountCents: 4000, importId: 'imp-ofx', source: 'import', fitId: 'OFX-77', date: '2026-11-06' }),
  buy({ id: 'j3', description: 'GAMA LOJA (2/3)', amountCents: 5000, installment: { groupId: 'g', number: 2, total: 3 }, date: '2026-11-07' }),
  buy({ id: 'j4', description: 'DELTA PIZZA', amountCents: 2500, importId: 'imp-pg', source: 'import', date: '2026-11-08' }),
  buy({ id: 'f1', description: 'STREAMING ACME', amountCents: 3990, dueDate: '2027-02-07', recurrenceId: 'r1', recurrenceMonth: '2027-01', paidDate: undefined, accountId: undefined, date: '2027-01-02' }),
  buy({ id: 'm1', description: 'EPSILON BAR', amountCents: 1500, dueDate: '2027-02-07', accountId: 'apagada', paidDate: '2026-12-02', date: '2026-12-01' }),
  // fora da revisão
  buy({ id: 'x1', description: 'PAGA PELO APP', paidVia: 'app' }),
  buy({ id: 'x2', description: 'FATURA QUE JÁ VENCEU', dueDate: '2026-12-07', date: '2026-11-03' }),
  buy({ id: 'x3', description: 'A PAGAR', status: 'pending', paidDate: undefined, accountId: undefined }),
  buy({ id: 'x4', type: 'income', kind: 'outro_rendimento', description: 'ESTORNO', categoryId: 'outros_rend' }),
  buy({ id: 'x5', cardId: undefined, paymentMethod: 'pix', description: 'PIX' }),
];
const appData = (): AppData => ({ ...emptyData(), accounts: [ACC], cards: [CARD], imports: [OFX, PLUGGY], transactions: txs() });
const deepFreeze = <T,>(o: T): T => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as object)) deepFreeze(v);
  }
  return o;
};
const pay = (p: Partial<BankBillPayment>): BankBillPayment => ({ fitId: 'of:P' + n++, side: 'cartao', cardId: 'k', date: '2026-12-07', amountCents: 10000, description: 'PAGAMENTO RECEBIDO', at: '2026-12-08T10:00:00.000Z', ...p });

describe('lista da revisão: cada campo (só leitura)', () => {
  it('cartão, mês da fatura, compra, valor, data em que foi marcada como paga, conta e origem; "não disponível" quando falta', () => {
    const list = reviewBills(deepFreeze(appData()), '2026-12-08');
    expect(list.map((b) => [b.cardName, b.month, b.dueDate, b.cents, b.count])).toEqual([
      ['Cartão Roxo', '2027-01', '2027-01-07', 23845, 4],
      ['Cartão Roxo', '2027-02', '2027-02-07', 5490, 2],
    ]);
    expect(list[0].items.map((i) => [i.txId, i.description, i.amountCents, i.purchaseDate, i.paidDate, i.accountName, i.origin, i.originDetail])).toEqual([
      ['j1', 'ALFA MERCADO', 12345, '2026-11-05', '2026-11-20', 'Conta Azul', 'banco', undefined],
      ['j2', 'BETA FARMA', 4000, '2026-11-06', '2026-11-20', 'Conta Azul', 'extrato', 'fatura-nov.ofx'],
      ['j3', 'GAMA LOJA (2/3)', 5000, '2026-11-07', '2026-11-20', 'Conta Azul', 'parcela', 'parcela 2 de 3'],
      ['j4', 'DELTA PIZZA', 2500, '2026-11-08', '2026-11-20', 'Conta Azul', 'banco', undefined],
    ]);
    expect(list[1].items.map((i) => [i.txId, i.paidDate, i.accountId, i.accountName, i.origin])).toEqual([
      ['m1', '2026-12-02', 'apagada', undefined, 'manual'], // conta que não existe mais: "não disponível" na tela
      ['f1', undefined, undefined, undefined, 'recorrente'], // sem data e sem conta: "não disponível"
    ]);
    expect(NOT_AVAILABLE).toBe('não disponível');
    // as mesmas faturas do aviso "Toque para revisar"
    expect(list.map((b) => [b.dueDate, b.cents, b.count])).toEqual(prepaidFutureBills(appData(), '2026-12-08').map((b) => [b.dueDate, b.cents, b.count]));
  });
  it('fatura que vence hoje já não entra na revisão (nem para ações)', () => {
    const d = { ...appData(), transactions: [buy({ id: 'h1', dueDate: '2026-12-08' })] };
    expect(reviewBills(d, '2026-12-08')).toEqual([]);
    expect([...reviewableIds(d, '2026-12-08', 'k', '2026-12-08')]).toEqual([]);
    expect([...reviewableIds(d, '2026-12-07', 'k', '2026-12-08')]).toEqual(['h1']);
  });
  it('origem: parcela do banco continua "banco" com o detalhe da parcela; recorrente lançado à mão', () => {
    const d = appData();
    expect(originOf(buy({ fitId: 'pg:1', installment: { groupId: 'x', number: 3, total: 10 } }), d)).toEqual({ origin: 'banco', detail: 'parcela 3 de 10' });
    expect(originOf(buy({ source: 'import' }), d)).toEqual({ origin: 'extrato', detail: undefined });
    expect(originOf(buy({ recurrenceId: 'r' }), d)).toEqual({ origin: 'recorrente' });
    expect(originOf(buy({}), d)).toEqual({ origin: 'manual' });
  });
});

describe('D4: correspondência segura com o banco (todos os critérios)', () => {
  const today = '2026-12-09';
  // fatura que venceu em 07/12 (fechou 30/11) com duas compras desfeitas: 6.000 + 4.000
  const d4 = (cards: Card[] = [CARD], extra: Transaction[] = []): AppData => ({ ...emptyData(), accounts: [ACC], cards, transactions: [
    buy({ id: 'd1', amountCents: 6000, dueDate: '2026-12-07', status: 'pending', paidDate: undefined, accountId: undefined, paidVia: 'desfeito' }),
    buy({ id: 'd2', amountCents: 4000, dueDate: '2026-12-07', status: 'pending', paidDate: undefined, accountId: undefined, paidVia: 'desfeito' }),
    ...extra,
  ] });
  const run = (pays: BankBillPayment[], opts: { cards?: Card[]; bank?: { dueDate: string; closingDate?: string; totalCents: number }[]; used?: string[]; extra?: Transaction[] } = {}) => {
    const cards = opts.cards ?? [CARD];
    const d = d4(cards, opts.extra);
    const all = cardBills(d, 'k', today, opts.bank ?? []);
    const bill = all.find((b) => b.dueDate === '2026-12-07')!;
    return bankMatch(bill, cards.find((c) => c.id === 'k')!, all, cards, pays, new Set(opts.used ?? []));
  };
  it('mesmo cartão, valor igual ao centavo, dentro do período e único: reconhece', () => {
    const p = pay({ amountCents: 10000 });
    expect(run([p])).toMatchObject({ match: p, window: { from: '2026-11-30', to: '2026-12-12' } });
    expect(run([pay({ date: '2026-11-30' })]).match).toBeDefined(); // no fechamento
    expect(run([pay({ date: '2026-12-12' })]).match).toBeDefined(); // 5 dias depois do vencimento
  });
  it('outro cartão, fora do período ou nenhum pagamento: pergunta', () => {
    expect(run([pay({ cardId: 'z' })]).reason).toBe('sem_comprovante');
    expect(run([pay({ date: '2026-11-29' })]).reason).toBe('sem_comprovante');
    expect(run([pay({ date: '2026-12-13' })]).reason).toBe('sem_comprovante');
    expect(run([]).reason).toBe('sem_comprovante');
  });
  it('parcial, mínimo ou de duas faturas juntas: nunca associa, pergunta', () => {
    expect(run([pay({ amountCents: 9999 })]).reason).toBe('valor_diferente');
    expect(run([pay({ amountCents: 10001 })]).reason).toBe('valor_diferente');
    expect(run([pay({ amountCents: 1500 })]).reason).toBe('valor_diferente'); // mínimo
    expect(run([pay({ amountCents: 17000 })]).reason).toBe('valor_diferente'); // duas faturas juntas
    expect(run([pay({ amountCents: 10000 })]).found).toHaveLength(1);
  });
  it('mais de um candidato no período: pergunta (mesmo que um deles tenha o valor certo)', () => {
    expect(run([pay({}), pay({ date: '2026-12-10' })]).reason).toBe('mais_de_um');
    expect(run([pay({}), pay({ amountCents: 500 })]).reason).toBe('mais_de_um');
  });
  it('pagamento no extrato da conta: só se essa conta paga só este cartão e nada apareceu no cartão', () => {
    const acct = pay({ side: 'conta', cardId: undefined, accountId: 'a', description: 'PAGAMENTO DE FATURA' });
    expect(run([acct]).match).toEqual(acct);
    expect(run([{ ...acct, accountId: 'b' }]).reason).toBe('sem_comprovante');
    expect(run([acct], { cards: [CARD, { ...CARD, id: 'k2', name: 'Outro' }] }).reason).toBe('conta_de_varios_cartoes');
    // apareceu no cartão: vale o do cartão (aqui com valor diferente), não troca pelo da conta
    expect(run([acct, pay({ amountCents: 9999 })]).reason).toBe('valor_diferente');
  });
  it('total do banco diferente do total no app: pergunta', () => {
    expect(run([pay({})], { bank: [{ dueDate: '2026-12-07', closingDate: '2026-11-30', totalCents: 10500 }] }).reason).toBe('totais_diferentes');
    expect(run([pay({ amountCents: 10500 })], { bank: [{ dueDate: '2026-12-07', closingDate: '2026-11-30', totalCents: 10500 }] }).reason).toBe('totais_diferentes');
    expect(run([pay({})], { bank: [{ dueDate: '2026-12-07', closingDate: '2026-11-30', totalCents: 10000 }] }).match).toBeDefined();
  });
  it('comprovante já usado em outra fatura, cartão sem conta que paga e pagamento que cabe em duas faturas: pergunta', () => {
    const p = pay({});
    expect(run([p], { used: [p.fitId] }).reason).toBe('sem_comprovante');
    expect(run([p], { cards: [{ ...CARD, accountId: undefined }] }).reason).toBe('sem_conta');
    // fatura seguinte que fechou cedo (informado pelo banco): o período das duas se cruza
    const next = buy({ id: 'n1', amountCents: 1000, dueDate: '2027-01-07', status: 'pending', paidDate: undefined, accountId: undefined });
    expect(run([pay({ date: '2026-12-11' })], { extra: [next], bank: [{ dueDate: '2027-01-07', closingDate: '2026-12-10', totalCents: 1000 }] }).reason).toBe('outra_fatura');
  });
  it('situações: aguardando, perguntar, reconhecer, respondida e resolvida (ler não grava nada)', () => {
    const d = deepFreeze(d4());
    const rec = { id: 'u1', cardId: 'k', dueDate: '2026-12-07', at: '2026-12-01T10:00:00.000Z' };
    const st = (s: NonNullable<Settings['bills']>, day = today) => undoneBillChecks(d, deepFreeze({ bills: s }), day).map((c) => [c.state, c.pendingCents, c.bank?.reason]);
    expect(st({ review: [], undone: [rec], payments: [] }, '2026-12-05')).toEqual([['aguardando', 10000, 'sem_comprovante']]);
    expect(st({ review: [], undone: [rec], payments: [] }, '2026-12-07')).toEqual([['aguardando', 10000, 'sem_comprovante']]); // no dia do vencimento ainda não venceu
    expect(st({ review: [], undone: [rec], payments: [] })).toEqual([['perguntar', 10000, 'sem_comprovante']]);
    expect(st({ review: [], undone: [rec], payments: [pay({ amountCents: 4000 })] })).toEqual([['perguntar', 10000, 'valor_diferente']]);
    expect(st({ review: [], undone: [rec], payments: [pay({})] })).toEqual([['reconhecer', 10000, undefined]]);
    expect(st({ review: [], undone: [{ ...rec, answer: 'parcial' }], payments: [pay({})] })).toEqual([['respondida', 10000, undefined]]);
    expect(st({ review: [], undone: [{ ...rec, answer: 'nao_paga' }], payments: [] })).toEqual([['respondida', 10000, undefined]]);
    // respondeu "paga" e depois desfez de novo: volta a perguntar
    expect(st({ review: [], undone: [{ ...rec, answer: 'paga' }], payments: [] })).toEqual([['perguntar', 10000, 'sem_comprovante']]);
    // sem compra desfeita a pagar: resolvida
    const paid = { ...emptyData(), accounts: [ACC], cards: [CARD], transactions: [buy({ dueDate: '2026-12-07', paidVia: 'app' })] };
    expect(undoneBillChecks(paid, { bills: { review: [], undone: [rec], payments: [] } }, today).map((c) => c.state)).toEqual(['resolvida']);
    // sem fatura desfeita na revisão: nada a perguntar (faturas normais não entram na D4)
    expect(undoneBillChecks(d, { bills: undefined }, today)).toEqual([]);
  });
  it('fatura desfeita nunca é paga pela data; as normais continuam pagas no vencimento (regra de 29/11)', () => {
    const d = d4([CARD], [buy({ id: 'normal', dueDate: '2026-12-07', status: 'pending', paidDate: undefined, accountId: undefined })]);
    expect(autoPayDue(d, new Set(['k']), '2026-11-29', today).map((t) => [t.id, t.paidVia])).toEqual([['normal', 'vencimento']]);
    // o reconhecido pelo banco pode ser desfeito em Faturas
    expect(undoablePayments([buy({ paidVia: 'banco', dueDate: '2026-12-07' })], '2026-12-07', today)).toHaveLength(1);
  });
});

describe('comprovantes do banco: guardados, nunca viram lançamento', () => {
  const CARDACC: PluggyAccount = { id: 'acc-c', itemId: 'item-1', type: 'CREDIT', subtype: 'CREDIT_CARD', name: 'PLATINUM', balance: 0, currencyCode: 'BRL' };
  const CHECK: PluggyAccount = { id: 'acc-1', itemId: 'item-1', type: 'BANK', subtype: 'CHECKING_ACCOUNT', name: 'Conta', balance: 100, currencyCode: 'BRL' };
  const tx = (p: Partial<PluggyTransaction>): PluggyTransaction => ({ id: 'p' + n++, description: 'Compra', amount: 10, date: '2027-01-07T00:00:00.000Z', type: 'DEBIT', status: 'POSTED', currencyCode: 'BRL', providerId: null, ...p });
  it('cartão: "pagamento recebido" sai das linhas e fica como comprovante; as linhas são as mesmas com ou sem ele', () => {
    const buyLine = tx({ id: 'c1', providerId: 'C1', description: 'LOJA ACME', amount: 50 });
    const payLine = tx({ id: 'c2', providerId: 'C2', description: 'PAGAMENTO RECEBIDO', amount: -338.45 });
    const withPay = toStatement(CARDACC, [buyLine, payLine]);
    expect(withPay.rows).toEqual(toStatement(CARDACC, [buyLine]).rows);
    expect(withPay.skipped.payments).toBe(1);
    expect(withPay.payments).toEqual([{ fitId: 'of:C2', date: '2027-01-07', amountCents: 33845, description: 'PAGAMENTO RECEBIDO' }]);
  });
  it('conta: só o "pagamento de fatura" que ficou de fora da importação vira comprovante', () => {
    const st = toStatement(CHECK, [tx({ id: 'a1', providerId: 'A1', description: 'PAGAMENTO DE FATURA', amount: 338.45 }), tx({ id: 'a2', providerId: 'A2', description: 'MERCADO', amount: 20 })]);
    const pre = buildPreview(st, { kind: 'conta', accountId: 'a' }, { ...emptyData(), accounts: [ACC] }, DEFAULT_SETTINGS);
    expect(accountBillPayments(autoSelect(pre, true))).toEqual([{ fitId: 'of:A1', date: '2027-01-07', amountCents: 33845, description: 'PAGAMENTO DE FATURA' }]);
    expect(accountBillPayments(autoSelect(pre, false))).toEqual([]); // sem cartão ligado ao banco ela é importada (regra antiga): não é comprovante
  });
  it('sem repetir, só dos últimos 400 dias e no máximo 200', () => {
    const a = pay({ fitId: 'of:1', date: '2026-12-01' });
    expect(mergeBillPayments([a], [{ ...a, amountCents: 1 }, pay({ fitId: 'of:2', date: '2025-10-01' })], '2026-12-08')).toEqual([a]);
    const many = Array.from({ length: 250 }, (_, i) => pay({ fitId: 'of:m' + String(i).padStart(3, '0'), date: '2026-11-01' }));
    const kept = mergeBillPayments([], many, '2026-12-08');
    expect(kept).toHaveLength(200);
    expect(kept[0].fitId).toBe('of:m050');
  });
});

describe('backup e nuvem: compatível com o que já existe', () => {
  it('backup antigo não tem revisão; o que estiver torto é descartado; o certo volta igual', () => {
    expect(mergeSettings({}).bills).toBeUndefined();
    expect(mergeSettings({ bills: 'x' as never }).bills).toBeUndefined();
    const ok: NonNullable<Settings['bills']> = {
      review: [{ id: 'r1', at: '2026-12-08T10:00:00.000Z', action: 'desfazer', scope: 'compra', cardId: 'k', dueDate: '2027-01-07', items: [{ txId: 'j2', description: 'BETA FARMA', amountCents: 4000, status: 'paid', paidDate: '2026-11-20', accountId: 'a' }] }],
      undone: [{ id: 'u1', cardId: 'k', dueDate: '2027-01-07', at: '2026-12-08T10:00:00.000Z', answer: 'paga', paidDate: '2027-01-07', accountId: 'a' }],
      payments: [pay({ fitId: 'of:ok' })],
    };
    expect(mergeSettings({ bills: ok }).bills).toEqual(ok);
    const bad = { review: [{ ...ok.review[0], action: 'apagar' }, { ...ok.review[0], dueDate: '7/1' }, null], undone: [{ ...ok.undone[0], answer: 'talvez', paidDate: 'ontem' }, { id: '', cardId: 'k', dueDate: '2027-01-07', at: 'x' }], payments: [pay({ amountCents: -5 }), pay({ side: 'outro' as never }), pay({ fitId: '' })] };
    expect(mergeSettings({ bills: bad as never }).bills).toEqual({ review: [], undone: [{ id: 'u1', cardId: 'k', dueDate: '2027-01-07', at: '2026-12-08T10:00:00.000Z', accountId: 'a' }], payments: [] });
    const { settings } = validateImported({ schema: 6, data: { transactions: [] }, settings: { bills: ok } });
    expect(mergeSettings(settings as Partial<Settings>).bills).toEqual(ok);
    const { settings: s2 } = validateImported({ schema: 6, data: { transactions: [] }, settings: { bills: ['x'] } });
    expect((s2 as Partial<Settings>).bills).toBeUndefined();
  });
});

describe('no app: ações da revisão e da D4 (cópia de segurança e histórico)', () => {
  const at = (iso: string) => vi.setSystemTime(new Date(iso));
  const byId = (id: string) => getState().data.transactions.find((t) => t.id === id)!;
  const json = () => new Map(getState().data.transactions.map((t) => [t.id, JSON.stringify(t)]));
  /** roda `fn` e devolve as cópias de segurança novas (o relógio anda antes, para a cópia nova ter outro nome) */
  const copiesOf = async (fn: () => Promise<unknown>) => {
    const before = new Set((await listSafetyCopies()).map((c) => c.id));
    vi.setSystemTime(new Date(Date.now() + 60_000));
    const out = await fn();
    return { out, made: (await listSafetyCopies()).filter((c) => !before.has(c.id)).map((c) => c.reason) };
  };
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-12-08T12:00:00');
    await closeDB();
    await deleteDB('grefinacia');
    setSecretStoreForTests(null);
    await init();
    await upsert('accounts', ACC);
    await upsert('cards', CARD);
    await upsert('imports', [OFX, PLUGGY]);
    await upsert('transactions', txs());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    forgetPluggyKey();
  });

  it('abrir a revisão não altera nada', async () => {
    const before = json();
    const settings = JSON.stringify(getState().settings);
    const copies = (await listSafetyCopies()).length;
    reviewBills(getState().data, getState().today);
    reviewableIds(getState().data, getState().today, 'k', '2027-01-07');
    undoneBillChecks(getState().data, getState().settings, getState().today);
    expect(json()).toEqual(before);
    expect(JSON.stringify(getState().settings)).toBe(settings);
    expect((await listSafetyCopies()).length).toBe(copies);
  });

  it('desfazer uma compra não mexe nas outras; cópia antes; histórico guarda data e conta de antes; valor volta ao saldo', async () => {
    const before = json();
    const bal = accountBalance(ACC, getState().data);
    const { out, made } = await copiesOf(() => reviewBill('desfazer', 'k', '2027-01-07', ['j2'], 'compra'));
    expect(out).toBeNull();
    expect(made).toEqual(['fatura']);
    for (const [id, s] of before) if (id !== 'j2') expect(JSON.stringify(byId(id)), id).toBe(s);
    const j2 = byId('j2');
    expect(j2).toMatchObject({ status: 'pending', paidVia: 'desfeito', description: 'BETA FARMA', amountCents: 4000, fitId: 'OFX-77', importId: 'imp-ofx', dueDate: '2027-01-07' });
    expect(j2.paidDate).toBeUndefined();
    expect(j2.accountId).toBeUndefined();
    expect(accountBalance(ACC, getState().data) - bal).toBe(4000);
    const h = getState().settings.bills!;
    expect(h.review).toMatchObject([{ action: 'desfazer', scope: 'compra', cardId: 'k', dueDate: '2027-01-07', items: [{ txId: 'j2', status: 'paid', paidDate: '2026-11-20', accountId: 'a', amountCents: 4000 }] }]);
    expect(h.undone).toMatchObject([{ cardId: 'k', dueDate: '2027-01-07' }]);
    expect(reviewBills(getState().data, getState().today)[0].items.map((i) => i.txId)).toEqual(['j1', 'j3', 'j4']);
    // a mesma compra de novo: recusa, sem cópia e sem mudar nada
    const again = json();
    const r = await copiesOf(() => reviewBill('desfazer', 'k', '2027-01-07', ['j2'], 'compra'));
    expect(r.out).toMatch(/já foi revisada/);
    expect(r.made).toEqual([]);
    expect(json()).toEqual(again);
    // compra de outra fatura ou fora da revisão: recusa
    expect(await reviewBill('desfazer', 'k', '2027-01-07', ['f1'], 'compra')).toMatch(/já foi revisada/);
    expect(await reviewBill('manter', 'k', '2027-01-07', ['x1'], 'compra')).toMatch(/já foi revisada/);
    expect(await reviewBill('manter', 'k', '2027-01-07', [], 'fatura')).toMatch(/já foi revisada/);
  });

  it('"Manter" tira o aviso e não muda data nem conta; por fatura vale para todas as compras listadas', async () => {
    const { out, made } = await copiesOf(() => reviewBill('manter', 'k', '2027-02-07', ['f1', 'm1'], 'fatura'));
    expect(out).toBeNull();
    expect(made).toEqual(['fatura']);
    expect(prepaidFutureBills(getState().data, getState().today).map((b) => b.dueDate)).toEqual(['2027-01-07']);
    expect(byId('m1')).toMatchObject({ status: 'paid', paidVia: 'app', paidDate: '2026-12-02', accountId: 'apagada' });
    expect(byId('f1')).toMatchObject({ status: 'paid', paidVia: 'app' });
    expect(getState().settings.bills!.undone).toEqual([]); // manter não entra na D4
    expect(getState().settings.bills!.review[0]).toMatchObject({ action: 'manter', scope: 'fatura' });
    expect(getState().settings.bills!.review[0].items.map((i) => i.txId)).toEqual(['f1', 'm1']);
  });

  it('"Voltar como estava" devolve exatamente o estado anterior e só uma vez', async () => {
    const before = json();
    await reviewBill('desfazer', 'k', '2027-01-07', ['j1', 'j2', 'j3', 'j4'], 'fatura');
    const e = getState().settings.bills!.review[0];
    const { out, made } = await copiesOf(() => revertBillReview(e.id));
    expect(out).toBeNull();
    expect(made).toEqual(['fatura']);
    expect(json()).toEqual(before);
    expect(getState().settings.bills!.review[0].revertedAt).toBeTruthy();
    expect(await revertBillReview(e.id)).toMatch(/Não há o que voltar/);
    // compra que mudou depois da ação não é tocada
    await reviewBill('manter', 'k', '2027-01-07', ['j1'], 'compra');
    const e2 = getState().settings.bills!.review.at(-1)!;
    await upsert('transactions', { ...byId('j1'), paidVia: 'desfeito', status: 'pending' });
    const now = json();
    expect(await revertBillReview(e2.id)).toMatch(/mudaram depois/);
    expect(json()).toEqual(now);
  });

  it('D4: depois do vencimento a fatura desfeita continua a pagar (nunca pela data) e o Início pergunta; a normal é paga no vencimento', async () => {
    await updateSettings({ bank: { ...getState().settings.bank, links: { pk: { kind: 'cartao', id: 'k' } }, autoPaySince: '2026-11-29' } });
    await reviewBill('desfazer', 'k', '2027-01-07', ['j1', 'j2', 'j3', 'j4'], 'fatura');
    at('2027-01-09T08:00:00');
    await rollDay();
    for (const id of ['j1', 'j2', 'j3', 'j4']) expect(byId(id), id).toMatchObject({ status: 'pending', paidVia: 'desfeito' });
    expect(byId('x3')).toMatchObject({ status: 'paid', paidVia: 'vencimento', paidDate: '2027-01-07', accountId: 'a' }); // fatura normal: regra de 29/11
    const c = undoneBillChecks(getState().data, getState().settings, getState().today);
    expect(c.map((x) => [x.state, x.pendingCents])).toEqual([['perguntar', 23845]]);
    expect(await recognizeBillPayments()).toBe(0);
  });

  it('resposta "paga": confere data e conta; marca só as compras desfeitas, com cópia e histórico', async () => {
    await reviewBill('desfazer', 'k', '2027-01-07', ['j1', 'j2'], 'compra');
    at('2027-01-09T08:00:00');
    await rollDay();
    const id = getState().settings.bills!.undone[0].id;
    const before = json();
    expect(await answerUndoneBill(id, 'paga', { date: '2026-12-29', accountId: 'a' })).toMatch(/fechamento/); // antes do fechamento (30/12)
    expect(await answerUndoneBill(id, 'paga', { date: '2027-01-10', accountId: 'a' })).toMatch(/fechamento/); // amanhã
    expect(await answerUndoneBill(id, 'paga', { date: '2027-01-07', accountId: 'zz' })).toMatch(/conta/);
    expect(await answerUndoneBill(id, 'paga', { date: '2027-01-07' })).toMatch(/conta/);
    expect(json()).toEqual(before);
    const { out, made } = await copiesOf(() => answerUndoneBill(id, 'paga', { date: '2027-01-06', accountId: 'a' }));
    expect(out).toBeNull();
    expect(made).toEqual(['fatura']);
    for (const t of ['j1', 'j2']) expect(byId(t)).toMatchObject({ status: 'paid', paidVia: 'app', paidDate: '2027-01-06', accountId: 'a' });
    for (const [k, s] of before) if (k !== 'j1' && k !== 'j2') expect(JSON.stringify(byId(k)), k).toBe(s);
    expect(getState().settings.bills!.undone[0]).toMatchObject({ answer: 'paga', paidDate: '2027-01-06', accountId: 'a' });
    const last = getState().settings.bills!.review.at(-1)!;
    expect(last.action).toBe('paga');
    expect(last.items.map((i) => [i.txId, i.status]).sort()).toEqual([['j1', 'pending'], ['j2', 'pending']]);
    expect(undoneBillChecks(getState().data, getState().settings, getState().today)[0].state).toBe('resolvida');
    expect(await answerUndoneBill(id, 'nao_paga')).toMatch(/não está esperando/);
  });

  it('respostas "só uma parte ou o mínimo" e "não paguei" não mudam lançamento; dá para perguntar de novo', async () => {
    await reviewBill('desfazer', 'k', '2027-01-07', ['j3'], 'compra');
    at('2027-01-09T08:00:00');
    await rollDay();
    const id = getState().settings.bills!.undone[0].id;
    const before = json();
    const { out, made } = await copiesOf(() => answerUndoneBill(id, 'parcial'));
    expect(out).toBeNull();
    expect(made).toEqual(['fatura']);
    expect(json()).toEqual(before);
    expect(undoneBillChecks(getState().data, getState().settings, getState().today)[0].state).toBe('respondida');
    expect(await reopenUndoneBill(id)).toBeNull();
    expect(undoneBillChecks(getState().data, getState().settings, getState().today)[0].state).toBe('perguntar');
    expect(await answerUndoneBill(id, 'nao_paga')).toBeNull();
    expect(json()).toEqual(before);
    expect(getState().settings.bills!.review.map((e) => e.action)).toEqual(['desfazer', 'parcial', 'reabrir', 'nao_paga']);
  });

  it('reconhecimento pelo banco: só com correspondência segura; pagamento parcial não associa', async () => {
    await updateSettings({ bank: { ...getState().settings.bank, links: { pk: { kind: 'cartao', id: 'k' } }, autoPaySince: '2026-11-29' } });
    await reviewBill('desfazer', 'k', '2027-01-07', ['j1', 'j2', 'j3', 'j4'], 'fatura');
    // total da fatura de janeiro: 4 desfeitas (23.845) + paga pelo app (10.000) + a pagar (10.000) − estorno (10.000)
    const parcial = pay({ fitId: 'of:PARC', date: '2027-01-07', amountCents: 20000 });
    await updateSettings({ bills: { ...getState().settings.bills!, payments: [parcial] } });
    at('2027-01-09T08:00:00');
    await rollDay();
    for (const id of ['j1', 'j2', 'j3', 'j4']) expect(byId(id).status).toBe('pending');
    expect(undoneBillChecks(getState().data, getState().settings, getState().today)[0].bank?.reason).toBe('valor_diferente');
    // o banco mostra o pagamento do total exato (e só ele)
    const total = pay({ fitId: 'of:TOTAL', date: '2027-01-07', amountCents: 33845 });
    await updateSettings({ bills: { ...getState().settings.bills!, payments: [total] } });
    const before = json();
    const { out, made } = await copiesOf(() => recognizeBillPayments());
    expect(out).toBe(1);
    expect(made).toEqual(['fatura']);
    for (const id of ['j1', 'j2', 'j3', 'j4']) expect(byId(id)).toMatchObject({ status: 'paid', paidVia: 'banco', paidDate: '2027-01-07', accountId: 'a' });
    for (const [k, s] of before) if (!['j1', 'j2', 'j3', 'j4'].includes(k)) expect(JSON.stringify(byId(k)), k).toBe(s);
    expect(getState().settings.bills!.undone[0]).toMatchObject({ answer: 'banco', evidenceFitId: 'of:TOTAL', paidDate: '2027-01-07' });
    expect(getState().settings.bills!.review.at(-1)).toMatchObject({ action: 'banco', evidenceFitId: 'of:TOTAL' });
    expect(await recognizeBillPayments()).toBe(0);
    expect(getState().data.transactions.some((t) => t.description.includes('PAGAMENTO'))).toBe(false);
  });

  it('sincronização: guarda os comprovantes (cartão e conta), não cria lançamento e reconhece a fatura desfeita', async () => {
    await reviewBill('desfazer', 'k', '2027-01-07', ['j1', 'j2', 'j3', 'j4'], 'fatura');
    at('2027-01-09T08:00:00');
    await updateSettings({ bank: { ...DEFAULT_SETTINGS.bank, clientId: 'id', clientSecret: 'sec', items: [{ itemId: 'item-1', label: 'Banco' }], autoPaySince: '2026-11-29' } });
    const CARDACC: PluggyAccount = { id: 'acc-c', itemId: 'item-1', type: 'CREDIT', subtype: 'CREDIT_CARD', name: 'PLATINUM', balance: 0, currencyCode: 'BRL' };
    const CHECK: PluggyAccount = { id: 'acc-1', itemId: 'item-1', type: 'BANK', subtype: 'CHECKING_ACCOUNT', name: 'Conta', balance: 100, currencyCode: 'BRL' };
    const tx = (p: Partial<PluggyTransaction>): PluggyTransaction => ({ id: 'p' + n++, description: 'Compra', amount: 10, date: '2027-01-07T00:00:00.000Z', type: 'DEBIT', status: 'POSTED', currencyCode: 'BRL', providerId: null, ...p });
    const res = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      if (u.endsWith('/auth')) return res(200, { apiKey: 'K' });
      if (u.includes('/items/')) return res(200, { id: 'item-1', status: 'UPDATED', connector: { name: 'Banco' } });
      if (u.includes('/accounts')) return res(200, { results: [CHECK, CARDACC] });
      if (u.includes('/bills')) return res(200, { page: 1, totalPages: 1, results: [] });
      if (u.includes('/investments')) return res(200, { results: [] });
      if (u.includes('accountId=acc-c')) return res(200, { results: [tx({ id: 'c1', providerId: 'C1', description: 'LOJA ACME', amount: 50, date: '2027-01-03T00:00:00.000Z' }), tx({ id: 'c2', providerId: 'C2', description: 'PAGAMENTO RECEBIDO', amount: -338.45 })], next: null });
      if (u.includes('accountId=acc-1')) return res(200, { results: [tx({ id: 'a1', providerId: 'A1', description: 'PAGAMENTO DE FATURA', amount: 338.45 }), tx({ id: 'a2', providerId: 'A2', description: 'MERCADO ALFA', amount: 20 })], next: null });
      return res(404, {});
    }));
    await syncBank();
    await linkBankAccount('acc-1', 'conta:a');
    await linkBankAccount('acc-c', 'cartao:k');
    const count = getState().data.transactions.length;
    await syncBank();
    const pays = getState().settings.bills!.payments;
    expect(pays.map((p) => [p.side, p.fitId, p.amountCents, p.date, p.cardId, p.accountId])).toEqual([
      ['conta', 'of:A1', 33845, '2027-01-07', undefined, 'a'],
      ['cartao', 'of:C2', 33845, '2027-01-07', 'k', undefined],
    ]);
    // só as duas compras entraram; os pagamentos de fatura não viraram lançamento nem transferência
    expect(getState().data.transactions.length - count).toBe(2);
    expect(getState().data.transactions.some((t) => t.amountCents === 33845 || t.description.includes('PAGAMENTO'))).toBe(false);
    expect((getState().data.transfers ?? []).some((t) => t.amountCents === 33845)).toBe(false);
    const jan = monthSummary(getState().data, '2027-01');
    expect(jan.incomeCents).toBe(0);
    // reconhecida pelo pagamento do cartão (o da conta é o mesmo pagamento, do outro lado)
    for (const id of ['j1', 'j2', 'j3', 'j4']) expect(byId(id)).toMatchObject({ status: 'paid', paidVia: 'banco', paidDate: '2027-01-07', accountId: 'a' });
    expect(getState().settings.bills!.undone[0]).toMatchObject({ answer: 'banco', evidenceFitId: 'of:C2' });
    // sincronizar de novo não repete comprovante nem refaz nada
    await syncBank();
    expect(getState().settings.bills!.payments).toHaveLength(2);
    expect(getState().settings.bills!.review.filter((e) => e.action === 'banco')).toHaveLength(1);
  });
});

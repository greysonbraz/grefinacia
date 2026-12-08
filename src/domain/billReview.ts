import type { AppData, BankBillPayment, Card, Cents, ISODate, Settings, Transaction, UndoneBill, YearMonth } from '../lib/types';
import { addDays, monthOf } from '../lib/dates';
import { cardBills, prepaidFutureBills, type CardBill } from './bills';

/**
 * Revisão das faturas pagas antes do vencimento, compra por compra (1.29.3, Parte 5), e o que acontece quando uma
 * fatura desfeita na revisão vence (decisão D4 do dono, 03/12/2026). Funções puras: ler nunca grava nada.
 *
 * D4 (só para faturas desfeitas na revisão; as outras seguem a regra de 29/11):
 * - nunca é marcada como paga só porque chegou o vencimento;
 * - o pagamento só é reconhecido pelo banco com correspondência segura — todos os critérios: mesmo cartão, valor
 *   igual ao centavo ao total da fatura, data entre o fechamento e 5 dias depois do vencimento, um único candidato;
 * - sem isso, o app pergunta no Início: "A fatura de X venceu. Foi paga?";
 * - pagamento parcial, mínimo ou de mais de uma fatura junta nunca é associado: vira pergunta.
 */

export type OriginKind = 'banco' | 'extrato' | 'parcela' | 'recorrente' | 'manual';
export const ORIGIN_LABEL: Record<OriginKind, string> = { banco: 'Banco (conexão)', extrato: 'Extrato importado', parcela: 'Parcela', recorrente: 'Recorrente', manual: 'Lançado à mão' };
export const NOT_AVAILABLE = 'não disponível';

export interface ReviewItem {
  txId: string;
  description: string;
  amountCents: Cents;
  purchaseDate: ISODate;
  /** data em que foi marcada como paga (sem ela: "não disponível") */
  paidDate?: ISODate;
  /** conta de onde saiu (sem ela, ou conta que não existe mais: "não disponível") */
  accountId?: string;
  accountName?: string;
  origin: OriginKind;
  /** detalhe da origem: parcela n de N, nome do arquivo do extrato */
  originDetail?: string;
}
export interface ReviewBill {
  cardId: string;
  cardName: string;
  dueDate: ISODate;
  month: YearMonth;
  cents: Cents;
  count: number;
  items: ReviewItem[];
}

/** De onde veio o lançamento. Banco = conexão bancária; extrato = arquivo importado; parcela/recorrente = criado pelo app. */
export function originOf(t: Transaction, data: Pick<AppData, 'imports'>): { origin: OriginKind; detail?: string } {
  const batch = t.importId ? (data.imports ?? []).find((b) => b.id === t.importId) : undefined;
  const parcel = t.installment && t.installment.total > 1 ? `parcela ${t.installment.number} de ${t.installment.total}` : undefined;
  if ((t.fitId && /^(of|pg):/.test(t.fitId)) || batch?.fileName.startsWith('Meu Pluggy')) return { origin: 'banco', detail: parcel };
  if (t.importId || t.source === 'import') return { origin: 'extrato', detail: [batch?.fileName, parcel].filter(Boolean).join(' · ') || undefined };
  if (parcel) return { origin: 'parcela', detail: parcel };
  if (t.recurrenceId) return { origin: 'recorrente' };
  return { origin: 'manual' };
}

/** Compra que entra na revisão: do cartão, paga, sem marca de como foi paga (versões antigas) e de fatura que ainda não venceu. */
const inReview = (t: Transaction, today: ISODate) => !!t.cardId && t.type === 'expense' && t.status === 'paid' && !!t.dueDate && t.dueDate > today && !t.paidVia;

/** A lista da revisão: as mesmas faturas do aviso "Toque para revisar", com cada compra e seus dados. Só leitura. */
export function reviewBills(data: AppData, today: ISODate): ReviewBill[] {
  return prepaidFutureBills(data, today).map((b) => {
    const items = data.transactions
      .filter((t) => t.cardId === b.cardId && t.dueDate === b.dueDate && inReview(t, today))
      .sort((a, c) => a.date.localeCompare(c.date) || a.createdAt - c.createdAt)
      .map((t): ReviewItem => {
        const o = originOf(t, data);
        const acc = t.accountId ? data.accounts.find((a) => a.id === t.accountId) : undefined;
        return { txId: t.id, description: t.description, amountCents: t.amountCents, purchaseDate: t.date, paidDate: t.paidDate || undefined, accountId: t.accountId, accountName: acc?.name, origin: o.origin, originDetail: o.detail };
      });
    return { cardId: b.cardId, cardName: data.cards.find((c) => c.id === b.cardId)?.name ?? 'Cartão', dueDate: b.dueDate, month: monthOf(b.dueDate), cents: b.cents, count: b.count, items };
  });
}

/** Ids que ainda podem ser revisados nesta fatura (para recusar ação em compra que já mudou). */
export function reviewableIds(data: AppData, today: ISODate, cardId: string, dueDate: ISODate): Set<string> {
  return new Set(data.transactions.filter((t) => t.cardId === cardId && t.dueDate === dueDate && inReview(t, today)).map((t) => t.id));
}

// ---------------- D4: fatura desfeita que vence ----------------

export type MatchReason = 'sem_comprovante' | 'mais_de_um' | 'valor_diferente' | 'totais_diferentes' | 'outra_fatura' | 'conta_de_varios_cartoes' | 'sem_conta';
export const MATCH_REASON_TEXT: Record<MatchReason, string> = {
  sem_comprovante: 'O banco ainda não mostrou o pagamento desta fatura.',
  mais_de_um: 'O banco mostra mais de um pagamento no período; o app não escolhe sozinho.',
  valor_diferente: 'O banco mostra um pagamento com valor diferente do total da fatura. Pode ter sido parcial, o mínimo ou de mais de uma fatura junta.',
  totais_diferentes: 'O total da fatura no app é diferente do total informado pelo banco; o app não decide qual vale.',
  outra_fatura: 'O pagamento do banco também cabe em outra fatura deste cartão; o app não escolhe sozinho.',
  conta_de_varios_cartoes: 'O pagamento saiu de uma conta que paga mais de um cartão; não dá para saber de qual cartão era.',
  sem_conta: 'O banco mostra o pagamento, mas o cartão não tem a conta que paga a fatura (Ajustes → Cartões); o app não sabe de onde saiu o dinheiro.',
};

export interface BankMatch {
  match?: BankBillPayment;
  reason?: MatchReason;
  /** pagamentos do banco encontrados no período (para mostrar na pergunta) */
  found: BankBillPayment[];
  window: { from: ISODate; to: ISODate };
}

/** Período em que um pagamento pode ser desta fatura: do fechamento até 5 dias depois do vencimento. */
export const paymentWindow = (bill: Pick<CardBill, 'closingDate' | 'dueDate'>) => ({ from: bill.closingDate, to: addDays(bill.dueDate, 5) });
const inWindow = (d: ISODate, w: { from: ISODate; to: ISODate }) => d >= w.from && d <= w.to;

/**
 * Correspondência segura com o pagamento informado pelo banco. Todos os critérios precisam valer; qualquer dúvida
 * devolve o motivo (e o app pergunta). Comprovante já usado em outra fatura não conta.
 * - Mesmo cartão: "pagamento recebido" na fatura do próprio cartão; o "pagamento de fatura" no extrato da conta só
 *   vale se nenhum pagamento apareceu no cartão e se essa conta paga só este cartão.
 */
export function bankMatch(bill: CardBill, card: Card, allBills: CardBill[], cards: Card[], payments: BankBillPayment[], used: Set<string> = new Set()): BankMatch {
  const window = paymentWindow(bill);
  const free = payments.filter((p) => !used.has(p.fitId) && inWindow(p.date, window));
  const cardSide = free.filter((p) => p.side === 'cartao' && p.cardId === card.id);
  const acctSide = card.accountId ? free.filter((p) => p.side === 'conta' && p.accountId === card.accountId) : [];
  const found = cardSide.length ? cardSide : acctSide;
  if (!found.length) return { reason: 'sem_comprovante', found, window };
  if (!cardSide.length && cards.some((c) => c.id !== card.id && c.accountId === card.accountId)) return { reason: 'conta_de_varios_cartoes', found, window };
  if (found.length > 1) return { reason: 'mais_de_um', found, window };
  const p = found[0];
  const banksDiffer = bill.bankTotalCents !== undefined && bill.bankTotalCents !== bill.totalCents;
  if (p.amountCents !== bill.totalCents || bill.totalCents <= 0) {
    return { reason: banksDiffer && p.amountCents === bill.bankTotalCents ? 'totais_diferentes' : 'valor_diferente', found, window };
  }
  if (banksDiffer) return { reason: 'totais_diferentes', found, window };
  if (allBills.some((b) => b.dueDate !== bill.dueDate && inWindow(p.date, paymentWindow(b)))) return { reason: 'outra_fatura', found, window };
  if (!card.accountId) return { reason: 'sem_conta', found, window };
  return { match: p, found, window };
}

export type UndoneState = 'aguardando' | 'reconhecer' | 'perguntar' | 'respondida' | 'resolvida';
export interface UndoneCheck {
  rec: UndoneBill;
  card?: Card;
  bill?: CardBill;
  /** compras desfeitas desta fatura que continuam a pagar */
  pending: Transaction[];
  pendingCents: Cents;
  state: UndoneState;
  bank: BankMatch | null;
}

type BankBills = (cardId: string) => { dueDate: ISODate; closingDate?: ISODate; totalCents: Cents }[];

/**
 * Situação de cada fatura desfeita na revisão:
 * - resolvida: não há mais compra desfeita a pagar nela (você pagou ou voltou como estava);
 * - respondida: você disse que pagou só uma parte ou que não pagou (o app não pergunta de novo);
 * - reconhecer: o banco mostra o pagamento com correspondência segura;
 * - perguntar: venceu e não há correspondência segura;
 * - aguardando: ainda não venceu.
 */
export function undoneBillChecks(data: AppData, settings: Pick<Settings, 'bills'>, today: ISODate, bankBills: BankBills = () => []): UndoneCheck[] {
  const recs = settings.bills?.undone ?? [];
  const payments = settings.bills?.payments ?? [];
  const used = new Set(recs.map((r) => r.evidenceFitId).filter((x): x is string => !!x));
  const billsBy = new Map<string, CardBill[]>();
  const billsOf = (cardId: string) => {
    if (!billsBy.has(cardId)) billsBy.set(cardId, cardBills(data, cardId, today, bankBills(cardId)));
    return billsBy.get(cardId)!;
  };
  return recs.map((rec): UndoneCheck => {
    const card = data.cards.find((c) => c.id === rec.cardId);
    const bill = card ? billsOf(card.id).find((b) => b.dueDate === rec.dueDate) : undefined;
    const pending = (bill?.items ?? []).filter((t) => t.type === 'expense' && t.status === 'pending' && t.paidVia === 'desfeito');
    const pendingCents = pending.reduce((s, t) => s + t.amountCents, 0);
    const base = { rec, card, bill, pending, pendingCents };
    if (!card || !bill || !pending.length) return { ...base, state: 'resolvida', bank: null };
    if (rec.answer === 'parcial' || rec.answer === 'nao_paga') return { ...base, state: 'respondida', bank: null };
    const bank = bankMatch(bill, card, billsOf(card.id), data.cards, payments, used);
    if (bank.match) return { ...base, state: 'reconhecer', bank };
    return { ...base, state: rec.dueDate < today ? 'perguntar' : 'aguardando', bank };
  });
}

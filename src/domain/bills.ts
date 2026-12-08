import type { AppData, Card, Cents, ISODate, Transaction } from '../lib/types';
import { addMonthsYM, diffDays, makeDate, monthOf } from '../lib/dates';

/**
 * Faturas do cartão montadas pelos lançamentos (Etapa 18): cada compra pertence à fatura do seu vencimento
 * (o banco informa a fatura de cada compra pelo Open Finance; sem isso, o app calcula pelo dia de fechamento).
 *
 * Situação da fatura (Etapa 1a):
 * - futura: ainda não começou o ciclo (parcelas de meses à frente);
 * - aberta: ciclo atual, ainda recebe compras (fecha no dia de fechamento);
 * - fechada: já fechou e ainda não venceu — disponível para pagamento;
 * - vencida: passou do vencimento com compra a pagar;
 * - paga: nada a pagar.
 */
export type InvoiceStatus = 'futura' | 'aberta' | 'fechada' | 'vencida' | 'paga';

export const INVOICE_STATUS_LABEL: Record<InvoiceStatus, string> = { futura: 'Futura', aberta: 'Aberta', fechada: 'Fechada', vencida: 'Vencida', paga: 'Paga' };

export interface CardBill {
  dueDate: ISODate;
  closingDate: ISODate;
  status: InvoiceStatus;
  totalCents: Cents; // compras − estornos
  pendingCents: Cents; // compras ainda a pagar
  items: Transaction[];
  bankTotalCents?: Cents; // total informado pelo banco, quando houver
}

/** Dia de fechamento da fatura que vence em `dueDate`: o informado pelo banco (até 3 dias de diferença) ou o do cartão. */
export function closingDateFor(card: Pick<Card, 'closingDay' | 'dueDay'>, dueDate: ISODate, bank: { dueDate: ISODate; closingDate?: ISODate }[] = []): ISODate {
  const b = bank.find((x) => x.closingDate && Math.abs(diffDays(x.dueDate, dueDate)) <= 3);
  if (b?.closingDate) return b.closingDate;
  const dueMonth = monthOf(dueDate);
  return makeDate(card.dueDay > card.closingDay ? dueMonth : addMonthsYM(dueMonth, -1), card.closingDay);
}

const pendingExpense = (t: Transaction) => t.type === 'expense' && t.status === 'pending';

/** Situação de uma fatura pelos lançamentos e pelas datas de fechamento e vencimento. */
export function invoiceStatus(items: Transaction[], dueDate: ISODate, closingDate: ISODate, today: ISODate): InvoiceStatus {
  const pending = items.some(pendingExpense);
  if (!pending) {
    if (dueDate < today) return 'paga';
    if (items.some((t) => t.type === 'expense')) return 'paga'; // tudo já marcado como pago
  } else if (dueDate < today) return 'vencida';
  if (today > closingDate) return 'fechada';
  // ciclo atual: o fechamento anterior já passou
  const prevClosing = makeDate(addMonthsYM(monthOf(closingDate), -1), Number(closingDate.slice(8, 10)));
  return today > prevClosing ? 'aberta' : 'futura';
}

/** Só fatura fechada ou vencida pode ser paga pelo app (nunca futura nem aberta). */
export const canPayInvoice = (s: InvoiceStatus) => s === 'fechada' || s === 'vencida';

export function cardBills(data: AppData, cardId: string, today: ISODate, bank: { dueDate: ISODate; closingDate?: ISODate; totalCents: Cents }[] = []): CardBill[] {
  const card = data.cards.find((c) => c.id === cardId);
  const by = new Map<ISODate, Transaction[]>();
  for (const t of data.transactions) {
    if (t.cardId !== cardId || !t.dueDate) continue;
    by.set(t.dueDate, [...(by.get(t.dueDate) ?? []), t]);
  }
  // faturas do banco sem nenhum lançamento no app também aparecem (para conferir)
  for (const b of bank) if (![...by.keys()].some((d) => Math.abs(diffDays(d, b.dueDate)) <= 3)) by.set(b.dueDate, []);
  const dues = [...by.keys()].sort();
  return dues.map((d) => {
    const items = (by.get(d) ?? []).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
    const total = items.reduce((s, t) => s + (t.type === 'expense' ? t.amountCents : -t.amountCents), 0);
    const pendingCents = items.filter(pendingExpense).reduce((s, t) => s + t.amountCents, 0);
    const bankBill = bank.find((b) => Math.abs(diffDays(d, b.dueDate)) <= 3);
    const closingDate = card ? closingDateFor(card, d, bank) : d;
    return { dueDate: d, closingDate, status: invoiceStatus(items, d, closingDate, today), totalCents: total, pendingCents, items, bankTotalCents: bankBill?.totalCents };
  });
}

/**
 * A fatura em destaque em Movimentações: a vencida mais antiga; senão a fechada; senão a aberta; senão a próxima
 * futura com compras. As outras ficam em "Ver todas as faturas".
 */
export function featuredBill(bills: CardBill[]): CardBill | null {
  return bills.find((b) => b.status === 'vencida') ?? bills.find((b) => b.status === 'fechada') ?? bills.find((b) => b.status === 'aberta') ?? bills.find((b) => b.status === 'futura' && b.items.length > 0) ?? null;
}

/**
 * Pagamentos que o app pode desfazer: os feitos pelo botão Pagar, pelo vencimento automático ou reconhecidos pelo
 * banco numa fatura desfeita na revisão (1.29.3, D4), e compras de
 * faturas que ainda não venceram mas estão marcadas como pagas (pagamento antecipado por engano em versões antigas).
 * Nunca mexe no que o banco trouxe já pago depois do vencimento.
 */
export function undoablePayments(items: Transaction[], dueDate: ISODate, today: ISODate): Transaction[] {
  return items.filter((t) => t.type === 'expense' && t.status === 'paid' && (t.paidVia === 'app' || t.paidVia === 'vencimento' || t.paidVia === 'banco' || (!t.paidVia && dueDate > today)));
}

/** Faturas que ainda não venceram e têm compras marcadas como pagas sem ser pelo app nesta versão: para você revisar. */
export function prepaidFutureBills(data: AppData, today: ISODate): { cardId: string; dueDate: ISODate; cents: Cents; count: number }[] {
  const by = new Map<string, { cardId: string; dueDate: ISODate; cents: Cents; count: number }>();
  for (const t of data.transactions) {
    if (!t.cardId || t.type !== 'expense' || t.status !== 'paid' || !t.dueDate || t.dueDate <= today || t.paidVia) continue;
    const k = `${t.cardId}|${t.dueDate}`;
    const cur = by.get(k) ?? { cardId: t.cardId, dueDate: t.dueDate, cents: 0, count: 0 };
    cur.cents += t.amountCents;
    cur.count++;
    by.set(k, cur);
  }
  return [...by.values()].sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}

/**
 * Cartão ligado ao banco (decisão do dono, 29/11/2026): o banco não avisa o pagamento da fatura, então a fatura que
 * vence a partir de `since` é considerada paga no vencimento, pela conta que paga o cartão. Não toca em faturas que
 * venceram antes de `since` nem nas que você desfez.
 */
export function autoPayDue(data: AppData, syncedCardIds: Set<string>, since: ISODate, today: ISODate): Transaction[] {
  const out: Transaction[] = [];
  for (const t of data.transactions) {
    if (!t.cardId || !syncedCardIds.has(t.cardId) || t.type !== 'expense' || t.status !== 'pending' || !t.dueDate) continue;
    if (t.dueDate >= today || t.dueDate < since || t.paidVia === 'desfeito') continue;
    const card = data.cards.find((c) => c.id === t.cardId);
    out.push({ ...t, status: 'paid', paidDate: t.dueDate, accountId: card?.accountId, paidVia: 'vencimento' });
  }
  return out;
}

import { useMemo, useState } from 'react';
import { bankBillsFor, markInvoicePaidAtDue, payInvoice, syncedCardIds, toast, undoInvoicePayment, useStore } from '../state/store';
import { canPayInvoice, cardBills, INVOICE_STATUS_LABEL, undoablePayments, type CardBill } from '../domain/bills';
import { formatBRL } from '../lib/money';
import { capFirst, formatDateBR, monthName, monthOf, monthShort } from '../lib/dates';
import { ChartBox, cssVar, Field, Full, Note, Seg, Sheet } from './kit';

/** Faturas do cartão, mês a mês, como no app do banco (Etapa 18), com situação e pagamento seguro (Etapa 1a). */
export function CardBills({ onClose, cardId: initial, dueDate: initialDue }: { onClose: () => void; cardId?: string; dueDate?: string }) {
  const data = useStore((s) => s.data);
  const today = useStore((s) => s.today);
  useStore((s) => s.bank); // atualiza quando chegam faturas do banco
  const [cardId, setCardId] = useState(initial ?? data.cards[0]?.id ?? '');
  const bankBills = bankBillsFor(cardId);
  const bills = useMemo(() => cardBills(data, cardId, today, bankBills), [data, cardId, today, bankBills]);
  const synced = syncedCardIds().has(cardId);
  const startIdx = (() => {
    const byDue = initialDue ? bills.findIndex((b) => b.dueDate === initialDue) : -1;
    if (byDue >= 0) return byDue;
    const f = bills.findIndex((b) => b.status === 'vencida' || b.status === 'fechada' || b.status === 'aberta');
    return Math.max(f, 0);
  })();
  const [sel, setSel] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'pagar' | 'vencimento' | 'desfazer'; bill: CardBill } | null>(null);
  const i = sel ?? startIdx;
  const from = Math.max(0, i - 4);
  const view = bills.slice(from, from + 8);
  const cur = bills[i];
  const color = (s: CardBill['status']) => (s === 'paga' ? cssVar('--s3') : s === 'vencida' ? cssVar('--bad') : s === 'fechada' || s === 'aberta' ? cssVar('--s1') : cssVar('--sother'));
  const undoable = cur ? undoablePayments(cur.items, cur.dueDate, today) : [];

  return (
    <Full title="Faturas" onBack={onClose}>
      {data.cards.length > 1 && <Seg value={cardId} onChange={(v) => { setCardId(v); setSel(null); }} options={data.cards.map((c) => [c.id, c.name.slice(0, 18)] as [string, string])} />}
      {bills.length === 0 ? <div className="empty">Nenhuma compra neste cartão ainda.</div> : (
        <>
          <div className="card">
            <ChartBox kind="bar" small labels={view.map((b) => monthShort(monthOf(b.dueDate)))} series={[{ label: 'Fatura', data: view.map((b) => Math.max(b.totalCents, 0)) }]} colors={view.map((b, k) => (from + k === i ? color(b.status) : color(b.status) + '99'))} />
            <div style={{ display: 'flex', gap: 6, overflowX: 'auto', marginTop: 8 }}>
              {bills.map((b, k) => (
                <button key={b.dueDate} className={'btn sm ' + (k === i ? '' : 'ghost')} style={{ flex: '0 0 auto' }} aria-pressed={k === i} onClick={() => setSel(k)}>{monthShort(monthOf(b.dueDate))}</button>
              ))}
            </div>
          </div>
          {cur && (
            <div className="card">
              <div className="kv" style={{ border: 0 }}>
                <span><b>{capFirst(monthName(monthOf(cur.dueDate)))}</b> <span className={'badge ' + (cur.status === 'paga' ? 'good' : cur.status === 'vencida' ? 'bad' : cur.status === 'fechada' ? 'warn' : '')}>{INVOICE_STATUS_LABEL[cur.status]}</span></span>
                <b className="num" style={{ fontSize: 24 }}>{formatBRL(cur.totalCents)}</b>
              </div>
              <div className="kv"><span>Fechamento</span><b>{formatDateBR(cur.closingDate)}</b></div>
              <div className="kv"><span>Vencimento</span><b>{formatDateBR(cur.dueDate)}</b></div>
              {cur.pendingCents > 0 && cur.pendingCents !== cur.totalCents && <div className="kv"><span>A pagar</span><b className="num">{formatBRL(cur.pendingCents)}</b></div>}
              {cur.bankTotalCents !== undefined && (
                <div className="kv"><span>Total no banco</span><b className={'num ' + (Math.abs(cur.bankTotalCents - cur.totalCents) <= 100 ? 'pos' : 'warn')}>{formatBRL(cur.bankTotalCents)}{Math.abs(cur.bankTotalCents - cur.totalCents) <= 100 ? ' · confere' : ''}</b></div>
              )}
              <BillActions bill={cur} synced={synced} undoable={undoable.length} onAsk={(kind) => setConfirm({ kind, bill: cur })} />
              <div className="section" style={{ marginTop: 10 }}>Despesas da fatura</div>
              {cur.items.length === 0 && <div className="hint">Nenhum lançamento desta fatura no app.</div>}
              {cur.items.map((t) => (
                <div className="kv" key={t.id}>
                  <span>{t.description}<br /><span className="hint">{formatDateBR(t.date)}{t.status === 'paid' && t.paidVia === 'app' ? ' · paga pelo app' : t.status === 'paid' && t.paidVia === 'banco' ? ' · paga (o banco confirmou)' : t.status === 'pending' && t.paidVia === 'desfeito' ? ' · pagamento desfeito' : ''}</span></span>
                  <b className={'num ' + (t.type === 'income' ? 'pos' : '')}>{t.type === 'income' ? '−' : ''}{formatBRL(t.amountCents)}</b>
                </div>
              ))}
            </div>
          )}
          <Note>{synced ? 'Cartão ligado ao banco: a fatura é paga pelo banco e o app a considera paga no vencimento. ' : ''}Futura e aberta não têm botão de pagar: só a fatura fechada ou vencida pode ser paga. "Total no banco" é o valor informado pelo banco, para conferir.</Note>
        </>
      )}
      {confirm && <ConfirmBill {...confirm} cardId={cardId} onClose={() => setConfirm(null)} />}
    </Full>
  );
}

/** Botões da fatura conforme a situação. Cartão ligado ao banco não tem "Pagar": o banco paga. */
function BillActions({ bill, synced, undoable, onAsk }: { bill: CardBill; synced: boolean; undoable: number; onAsk: (k: 'pagar' | 'vencimento' | 'desfazer') => void }) {
  const today = useStore((s) => s.today);
  const autoSince = useStore((s) => s.settings.bank.autoPaySince);
  // compra cujo pagamento você desfez: o app nunca a marca como paga sozinho pela data (1.29.3, D4)
  const undone = bill.items.some((t) => t.type === 'expense' && t.status === 'pending' && t.paidVia === 'desfeito');
  const askHome = useStore((s) => (s.settings.bills?.undone ?? []).some((u) => u.cardId === bill.items[0]?.cardId && u.dueDate === bill.dueDate));
  const hint = undone && (bill.status === 'vencida' || bill.status === 'fechada') ? `Você desfez o pagamento de compras desta fatura: o app não a marca como paga pela data.${askHome ? ' Ele só reconhece o pagamento se o banco confirmar com segurança; senão, pergunta no Início.' : ''}`
    : bill.status === 'futura' ? 'Fatura futura: ainda não dá para pagar.'
    : bill.status === 'aberta' ? `Aberta: recebe compras até ${formatDateBR(bill.closingDate)}. Dá para pagar depois de fechar.`
    : bill.status === 'fechada' && synced ? `Fechada. O banco debita no vencimento (${formatDateBR(bill.dueDate)}).`
    : bill.status === 'vencida' && synced ? (autoSince && bill.dueDate >= autoSince ? 'Venceu: será marcada como paga hoje.' : 'Venceu antes da regra automática. Se o banco já debitou, marque como paga no vencimento.')
    : null;
  return (
    <div className="billactions">
      {hint && <div className="hint">{hint}</div>}
      <div className="btnrow">
        {!synced && canPayInvoice(bill.status) && <button className={'btn sm ' + (bill.status === 'vencida' ? 'danger' : '')} onClick={() => onAsk('pagar')}>Pagar {formatBRL(bill.pendingCents)}</button>}
        {synced && bill.status === 'vencida' && <button className="btn sm" onClick={() => onAsk('vencimento')}>Marcar como paga no vencimento</button>}
        {undoable > 0 && <button className="btn ghost sm" onClick={() => onAsk('desfazer')}>{bill.dueDate > today ? 'Desfazer pagamento (fatura ainda não venceu)' : 'Desfazer pagamento'}</button>}
      </div>
    </div>
  );
}

/** Confirmação antes de mexer em dinheiro: valor, conta e data, com cópia de segurança. */
function ConfirmBill({ kind, bill, cardId, onClose }: { kind: 'pagar' | 'vencimento' | 'desfazer'; bill: CardBill; cardId: string; onClose: () => void }) {
  const data = useStore((s) => s.data);
  const today = useStore((s) => s.today);
  const card = data.cards.find((c) => c.id === cardId);
  const accounts = data.accounts.filter((a) => !a.archived);
  const [acc, setAcc] = useState(card?.accountId ?? accounts[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const undo = undoablePayments(bill.items, bill.dueDate, today);
  const run = async () => {
    setBusy(true);
    const err = kind === 'pagar' ? await payInvoice(cardId, bill.dueDate, acc) : kind === 'vencimento' ? await markInvoicePaidAtDue(cardId, bill.dueDate) : await undoInvoicePayment(cardId, bill.dueDate);
    setBusy(false);
    if (err) return toast(err, 'err');
    toast(kind === 'desfazer' ? 'Pagamento desfeito' : 'Fatura paga');
    onClose();
  };
  const title = kind === 'pagar' ? 'Pagar fatura' : kind === 'vencimento' ? 'Marcar como paga' : 'Desfazer pagamento';
  return (
    <Sheet title={title} onClose={onClose}>
      <div className="kv"><span>Fatura</span><b>{capFirst(monthName(monthOf(bill.dueDate)))} · vence {formatDateBR(bill.dueDate)}</b></div>
      {kind === 'desfazer' ? (
        <>
          <div className="kv"><span>Volta para "a pagar"</span><b className="num">{formatBRL(undo.reduce((s, t) => s + t.amountCents, 0))} · {undo.length} {undo.length === 1 ? 'compra' : 'compras'}</b></div>
          <div className="note">O valor volta para o saldo da conta. Compras que o banco trouxe já pagas não são alteradas.</div>
        </>
      ) : (
        <>
          <div className="kv"><span>Valor</span><b className="num">{formatBRL(bill.pendingCents)}</b></div>
          {kind === 'pagar'
            ? <Field label="Sai da conta"><select value={acc} onChange={(e) => setAcc(e.target.value)}>{accounts.map((a) => (<option key={a.id} value={a.id}>{a.name}</option>))}</select></Field>
            : <div className="kv"><span>Conta</span><b>{data.accounts.find((a) => a.id === card?.accountId)?.name ?? '—'}</b></div>}
          <div className="kv"><span>Data do pagamento</span><b>{formatDateBR(kind === 'pagar' ? today : bill.dueDate)}</b></div>
          <div className="note">Antes, o app guarda uma cópia de segurança. Dá para desfazer depois nesta mesma tela.</div>
        </>
      )}
      <div className="btnrow"><button className="btn ghost" onClick={onClose}>Cancelar</button><button className={'btn ' + (kind === 'desfazer' ? 'danger' : '')} disabled={busy || (kind === 'pagar' && !acc)} onClick={() => void run()}>Confirmar</button></div>
    </Sheet>
  );
}

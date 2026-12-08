import { useMemo, useState } from 'react';
import { CircleCheck, CreditCard } from 'lucide-react';
import { answerUndoneBill, bankBillsFor, reopenUndoneBill, revertBillReview, reviewBill, seenUndoneBill, toast, useStore } from '../state/store';
import { MATCH_REASON_TEXT, NOT_AVAILABLE, ORIGIN_LABEL, reviewBills, undoneBillChecks, type ReviewBill, type ReviewItem, type UndoneCheck } from '../domain/billReview';
import { formatBRL } from '../lib/money';
import { capFirst, formatDateBR, monthName } from '../lib/dates';
import type { BillReviewEntry } from '../lib/types';
import { Field, Sheet } from './kit';

/**
 * Revisão das faturas pagas antes do vencimento, compra por compra (1.29.3, Parte 5). Abrir só mostra: nada muda
 * sem você confirmar, e cada ação faz cópia de segurança antes. Desfazer coloca a fatura na decisão D4.
 */
type Ask = { action: 'manter' | 'desfazer'; bill: ReviewBill; items: ReviewItem[]; scope: 'compra' | 'fatura' };

const monthLabel = (due: string) => `${capFirst(monthName(due.slice(0, 7)))} de ${due.slice(0, 4)}`;
const origin = (i: ReviewItem) => ORIGIN_LABEL[i.origin] + (i.originDetail ? ` · ${i.originDetail}` : '');

export function BillReviewSheet({ onClose }: { onClose: () => void }) {
  const data = useStore((s) => s.data);
  const today = useStore((s) => s.today);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [answer, setAnswer] = useState<UndoneCheck | null>(null);
  const list = useMemo(() => reviewBills(data, today), [data, today]);
  // uma folha de cada vez (nunca uma dentro da outra): a confirmação toma o lugar da revisão
  if (ask) return <ConfirmReview ask={ask} onClose={() => setAsk(null)} />;
  if (answer) return <AnswerSheet c={answer} onClose={() => setAnswer(null)} />;
  return (
    <Sheet title="Revisão das faturas" onClose={onClose}>
      <div className="note">Estas faturas ainda não venceram e têm compras marcadas como pagas por versões antigas do app, então o valor já saiu do saldo. Revise compra por compra. Nada muda sem você confirmar, e o app guarda uma cópia de segurança antes de cada ação.</div>
      {list.map((b) => (
        <div className="docitem" key={b.cardId + b.dueDate} style={{ marginBottom: 10 }} data-bill={b.dueDate}>
          <div className="t">Fatura {b.cardName}</div>
          <div className="kv"><span>Mês da fatura</span><b>{monthLabel(b.dueDate)} · vence {formatDateBR(b.dueDate)}</b></div>
          <div className="kv"><span>Marcado como pago</span><b className="num">{formatBRL(b.cents)} · {b.count} {b.count === 1 ? 'compra' : 'compras'}</b></div>
          {b.items.map((i) => (
            <div className="reviewitem" key={i.txId} data-tx={i.txId} style={{ borderTop: '1px solid var(--line)', paddingTop: 8, marginTop: 8 }}>
              <div className="kv" style={{ border: 0 }}><span><b>{i.description}</b><br /><span className="hint">compra em {formatDateBR(i.purchaseDate)}</span></span><b className="num">{formatBRL(i.amountCents)}</b></div>
              <div className="kv"><span>Cartão</span><b>{b.cardName}</b></div>
              <div className="kv"><span>Marcada como paga em</span><b>{i.paidDate ? formatDateBR(i.paidDate) : NOT_AVAILABLE}</b></div>
              <div className="kv"><span>Conta de onde saiu</span><b>{i.accountName ?? NOT_AVAILABLE}</b></div>
              <div className="kv"><span>Origem do registro</span><b>{origin(i)}</b></div>
              <div className="btnrow">
                <button className="btn sm" onClick={() => setAsk({ action: 'desfazer', bill: b, items: [i], scope: 'compra' })}>Desfazer esta compra</button>
                <button className="btn ghost sm" onClick={() => setAsk({ action: 'manter', bill: b, items: [i], scope: 'compra' })}>Manter esta</button>
              </div>
            </div>
          ))}
          {b.items.length > 1 && (
            <div className="btnrow" style={{ marginTop: 10 }}>
              <button className="btn sm" onClick={() => setAsk({ action: 'desfazer', bill: b, items: b.items, scope: 'fatura' })}>Desfazer a fatura toda</button>
              <button className="btn ghost sm" onClick={() => setAsk({ action: 'manter', bill: b, items: b.items, scope: 'fatura' })}>Manter a fatura toda</button>
            </div>
          )}
        </div>
      ))}
      {list.length === 0 && <div className="hint">Nenhuma fatura para revisar.</div>}
      <UndoneList onAnswer={setAnswer} />
      <ReviewHistory />
    </Sheet>
  );
}

/** Confirmação de uma ação da revisão, com o que muda e o que não muda. */
function ConfirmReview({ ask, onClose }: { ask: Ask; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const cents = ask.items.reduce((s, i) => s + i.amountCents, 0);
  const undo = ask.action === 'desfazer';
  const run = async () => {
    setBusy(true);
    const err = await reviewBill(ask.action, ask.bill.cardId, ask.bill.dueDate, ask.items.map((i) => i.txId), ask.scope);
    setBusy(false);
    if (err) return toast(err, 'err');
    toast(undo ? 'Pagamento desfeito (cópia de segurança guardada)' : 'Mantida como paga (cópia de segurança guardada)');
    onClose();
  };
  const what = ask.scope === 'fatura' ? `a fatura toda (${ask.items.length} compras)` : `a compra "${ask.items[0].description}"`;
  return (
    <Sheet title={undo ? 'Desfazer pagamento' : 'Manter como paga'} onClose={onClose}>
      <div className="kv"><span>Fatura</span><b>{ask.bill.cardName} · {monthLabel(ask.bill.dueDate)} · vence {formatDateBR(ask.bill.dueDate)}</b></div>
      <div className="kv"><span>{undo ? 'Volta para "a pagar"' : 'Fica como paga'}</span><b className="num">{formatBRL(cents)} · {ask.items.length} {ask.items.length === 1 ? 'compra' : 'compras'}</b></div>
      {undo ? (
        <div className="note">Só {what} muda: volta para "a pagar" e o valor volta para o saldo da conta. As outras compras não mudam. Quando esta fatura vencer, o app não a marca como paga pela data: ele só reconhece o pagamento se o banco confirmar com segurança; senão, pergunta no Início se foi paga.</div>
      ) : (
        <div className="note">Só {what} fica como paga, como está hoje, e sai desta revisão. A data e a conta do pagamento continuam as mesmas.</div>
      )}
      <div className="hint">Antes, o app guarda uma cópia de segurança. O histórico guarda como cada compra estava, e dá para voltar como estava.</div>
      <div className="btnrow"><button className="btn ghost" onClick={onClose}>Cancelar</button><button className={'btn ' + (undo ? 'danger' : '')} disabled={busy} onClick={() => void run()}>{undo ? 'Desfazer' : 'Manter'}</button></div>
    </Sheet>
  );
}

const useChecks = () => {
  const data = useStore((s) => s.data);
  const settings = useStore((s) => s.settings);
  const today = useStore((s) => s.today);
  useStore((s) => s.bank);
  return useMemo(() => undoneBillChecks(data, settings, today, bankBillsFor), [data, settings, today]);
};

/** Situação de cada fatura desfeita na revisão (D4). */
function UndoneList({ onAnswer }: { onAnswer: (c: UndoneCheck) => void }) {
  const checks = useChecks();
  const data = useStore((s) => s.data);
  const [busy, setBusy] = useState(false);
  if (!checks.length) return null;
  const accName = (id?: string) => data.accounts.find((a) => a.id === id)?.name ?? NOT_AVAILABLE;
  return (
    <>
      <div className="section" style={{ marginTop: 14 }}>Faturas desfeitas na revisão</div>
      {[...checks].reverse().map((c) => {
        const r = c.rec;
        const name = c.card?.name ?? 'Cartão';
        const status = c.state === 'aguardando' ? `Vence ${formatDateBR(r.dueDate)}. O app não a marca como paga pela data.`
          : c.state === 'perguntar' ? 'Venceu. Responda se foi paga.'
          : c.state === 'reconhecer' ? 'O banco confirmou o pagamento; o app vai registrar.'
          : c.state === 'respondida' ? (r.answer === 'parcial' ? 'Você disse que pagou só uma parte ou o mínimo. As compras continuam a pagar.' : 'Você disse que não pagou. As compras continuam a pagar.')
          : r.answer === 'banco' ? `Paga: o banco confirmou ${r.paidDate ? formatDateBR(r.paidDate) : ''} (conta ${accName(r.accountId)}).`
          : r.answer === 'paga' ? `Paga: você confirmou o pagamento em ${r.paidDate ? formatDateBR(r.paidDate) : NOT_AVAILABLE} (conta ${accName(r.accountId)}).`
          : 'Sem compra desfeita a pagar nesta fatura.';
        return (
          <div className="kv" key={r.id} data-undone={r.dueDate}>
            <span>Fatura {name} · {monthLabel(r.dueDate)}<br /><span className="hint" style={{ whiteSpace: 'normal' }}>{status}</span></span>
            <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
              {c.pendingCents > 0 && <b className="num">{formatBRL(c.pendingCents)}</b>}
              {c.state === 'perguntar' && <button className="btn sm" onClick={() => onAnswer(c)}>Responder</button>}
              {c.state === 'respondida' && <button className="btn ghost sm" disabled={busy} onClick={async () => { setBusy(true); const err = await reopenUndoneBill(r.id); setBusy(false); toast(err ?? 'O app vai perguntar de novo', err ? 'err' : 'ok'); }}>Perguntar de novo</button>}
            </span>
          </div>
        );
      })}
    </>
  );
}

const ACTION_LABEL: Record<BillReviewEntry['action'], string> = { manter: 'Mantida como paga', desfazer: 'Pagamento desfeito', paga: 'Você confirmou: paga', parcial: 'Você disse: paguei só uma parte', nao_paga: 'Você disse: não paguei', banco: 'Pagamento reconhecido pelo banco', reabrir: 'Perguntar de novo' };

/** Histórico da revisão: o que foi feito, quando, e como as compras estavam antes. */
function ReviewHistory() {
  const review = useStore((s) => s.settings.bills?.review);
  const cards = useStore((s) => s.data.cards);
  const accounts = useStore((s) => s.data.accounts);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const list = [...(review ?? [])].reverse().slice(0, 30);
  if (!list.length) return null;
  return (
    <>
      <div className="section" style={{ marginTop: 14 }}>Histórico da revisão</div>
      {list.map((e) => {
        const cents = e.items.reduce((s, i) => s + i.amountCents, 0);
        const canRevert = (e.action === 'manter' || e.action === 'desfazer') && !e.revertedAt;
        return (
          <div key={e.id} data-entry={e.action}>
            <button className="kv" style={{ width: '100%', background: 'none', border: 0, color: 'inherit', textAlign: 'left', padding: '8px 0' }} aria-expanded={open === e.id} onClick={() => setOpen(open === e.id ? null : e.id)}>
              <span>{ACTION_LABEL[e.action]}{e.scope === 'fatura' && (e.action === 'manter' || e.action === 'desfazer') ? ' (fatura toda)' : ''}<br /><span className="hint">{formatDateBR(e.at.slice(0, 10))} · {cards.find((c) => c.id === e.cardId)?.name ?? 'Cartão'} · {monthLabel(e.dueDate)}{e.items.length ? ` · ${e.items.length} ${e.items.length === 1 ? 'compra' : 'compras'}` : ''}{e.revertedAt ? ' · voltou como estava' : ''}</span></span>
              <b className="num">{e.items.length ? formatBRL(cents) : ''}</b>
            </button>
            {open === e.id && (
              <div className="hint" style={{ paddingBottom: 8 }}>
                {e.items.map((i) => (
                  <div key={i.txId}>Antes: {i.description} · {formatBRL(i.amountCents)} · {i.status === 'paid' ? `paga em ${i.paidDate ? formatDateBR(i.paidDate) : NOT_AVAILABLE}, conta ${accounts.find((a) => a.id === i.accountId)?.name ?? NOT_AVAILABLE}` : 'a pagar'}</div>
                ))}
                {canRevert && <div className="btnrow"><button className="btn ghost sm" disabled={busy} onClick={async () => { setBusy(true); const err = await revertBillReview(e.id); setBusy(false); toast(err ?? 'Voltou como estava (cópia de segurança guardada)', err ? 'err' : 'ok'); }}>Voltar como estava</button></div>}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

// ---------------- Início: pergunta da fatura desfeita que venceu (D4) ----------------

/** Início: "A fatura de X venceu. Foi paga?" e o aviso de pagamento reconhecido pelo banco. */
export function BillDueAlerts() {
  const checks = useChecks();
  const [answer, setAnswer] = useState<UndoneCheck | null>(null);
  const ask = checks.filter((c) => c.state === 'perguntar');
  const known = checks.filter((c) => c.state === 'resolvida' && c.rec.answer === 'banco' && !c.rec.seenAt);
  return (
    <>
      {ask.map((c) => (
        <button className="alert warn" key={c.rec.id} data-ask={c.rec.dueDate} onClick={() => setAnswer(c)}>
          <CreditCard size={20} />
          <div><div className="t">A fatura de {c.card?.name ?? 'cartão'} venceu. Foi paga?</div><div className="s">Venceu em {formatDateBR(c.rec.dueDate)} · {formatBRL(c.pendingCents)} das compras que você desfez na revisão. O app não marca como paga pela data. Toque para responder.</div></div>
        </button>
      ))}
      {known.map((c) => (
        <button className="alert good" key={c.rec.id} onClick={() => void seenUndoneBill(c.rec.id)}>
          <CircleCheck size={20} />
          <div><div className="t">Pagamento da fatura de {c.card?.name ?? 'cartão'} reconhecido pelo banco</div><div className="s">{c.rec.paidDate ? formatDateBR(c.rec.paidDate) : ''}: valor igual ao total da fatura. Se não estiver certo, desfaça em Movimentações → Faturas. Toque para dispensar.</div></div>
        </button>
      ))}
      {answer && <AnswerSheet c={answer} onClose={() => setAnswer(null)} />}
    </>
  );
}

type Answer = 'paga' | 'parcial' | 'nao_paga';

/** Resposta à pergunta da D4: paguei tudo (data e conta), só uma parte/mínimo, ou não paguei. */
function AnswerSheet({ c, onClose }: { c: UndoneCheck; onClose: () => void }) {
  const accounts = useStore((s) => s.data.accounts).filter((a) => !a.archived);
  const today = useStore((s) => s.today);
  const [choice, setChoice] = useState<Answer | null>(null);
  const [date, setDate] = useState(c.rec.dueDate < today ? c.rec.dueDate : today);
  const [acc, setAcc] = useState(c.card?.accountId ?? accounts[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const bill = c.bill;
  const run = async () => {
    if (!choice) return;
    setBusy(true);
    const err = await answerUndoneBill(c.rec.id, choice, choice === 'paga' ? { date, accountId: acc } : {});
    setBusy(false);
    if (err) return toast(err, 'err');
    toast(choice === 'paga' ? 'Fatura registrada como paga (cópia de segurança guardada)' : 'Resposta guardada');
    onClose();
  };
  const reason = c.bank?.reason ? MATCH_REASON_TEXT[c.bank.reason] : null;
  const opts: [Answer, string][] = [['paga', 'Sim, paguei a fatura toda'], ['parcial', 'Paguei só uma parte ou o mínimo'], ['nao_paga', 'Não paguei']];
  return (
    <Sheet title="A fatura venceu. Foi paga?" onClose={onClose}>
      <div className="kv"><span>Fatura</span><b>{c.card?.name ?? 'Cartão'} · {monthLabel(c.rec.dueDate)}</b></div>
      <div className="kv"><span>Vencimento</span><b>{formatDateBR(c.rec.dueDate)}</b></div>
      {bill && <div className="kv"><span>Total da fatura no app</span><b className="num">{formatBRL(bill.totalCents)}</b></div>}
      {bill?.bankTotalCents !== undefined && <div className="kv"><span>Total no banco</span><b className="num">{formatBRL(bill.bankTotalCents)}</b></div>}
      <div className="kv"><span>Compras desfeitas a pagar</span><b className="num">{formatBRL(c.pendingCents)} · {c.pending.length}</b></div>
      {reason && <div className="note">{reason}</div>}
      {(c.bank?.found ?? []).map((p) => (
        <div className="kv" key={p.fitId}><span>Pagamento no banco<br /><span className="hint">{p.description} · {formatDateBR(p.date)}</span></span><b className="num">{formatBRL(p.amountCents)}</b></div>
      ))}
      <div className="choices" role="radiogroup" aria-label="Foi paga?">
        {opts.map(([k, label]) => (
          <button key={k} role="radio" aria-checked={choice === k} className={'choice' + (choice === k ? ' on' : '')} onClick={() => setChoice(k)}><b>{label}</b></button>
        ))}
      </div>
      {choice === 'paga' && (
        <>
          <Field label="Data do pagamento"><input type="date" value={date} min={bill?.closingDate} max={today} onChange={(e) => setDate(e.target.value)} /></Field>
          <Field label="Saiu da conta"><select value={acc} onChange={(e) => setAcc(e.target.value)}>{accounts.map((a) => (<option key={a.id} value={a.id}>{a.name}</option>))}</select></Field>
          <div className="note">As {c.pending.length} compras desfeitas desta fatura ficam como pagas nesta data, por esta conta.</div>
        </>
      )}
      {choice === 'parcial' && <div className="note">O app não divide a fatura nem associa pagamento parcial sozinho. Nenhuma compra muda: elas continuam a pagar. O app para de perguntar sobre esta fatura; quando você quitar o resto, toque em "Perguntar de novo" em Movimentações → Revisão das faturas e responda "Sim, paguei a fatura toda".</div>}
      {choice === 'nao_paga' && <div className="note">Nenhuma compra muda: elas continuam a pagar. O app para de perguntar sobre esta fatura; dá para mudar a resposta em Movimentações → Revisão das faturas.</div>}
      <div className="hint">Antes, o app guarda uma cópia de segurança.</div>
      <div className="btnrow"><button className="btn ghost" onClick={onClose}>Cancelar</button><button className="btn" disabled={busy || !choice || (choice === 'paga' && (!acc || !date))} onClick={() => void run()}>Confirmar</button></div>
    </Sheet>
  );
}


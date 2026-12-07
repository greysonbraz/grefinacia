import { useMemo, useState } from 'react';
import { Banknote, Info } from 'lucide-react';
import { answerSalaryQuestion, confirmSalaryFromBank, dismissSalaryCandidate, linkSalaryManually, relinkSalary, stopBankSalary, toast, undoSalaryLink, useStore } from '../state/store';
import { bankCreditsForPick, candidateFromTx, EXTRA_PAY_LABEL, extraPayKind, learnableVariant, reconcileSalary, salaryCandidates, SALARY_SUGGEST_MIN_CENTS, salaryKey, weakPayer, type SalaryCandidate, type SalaryQuestion } from '../domain/salary';
import type { SalaryLink, Transaction } from '../lib/types';
import { centsToInput, formatBRL, parseMoney } from '../lib/money';
import { addMonthsYM, capFirst, diffDays, formatDateBR, makeDate, monthLong, monthOf, monthShortYear } from '../lib/dates';
import { Field, MoneyInput, Note, Seg, Sheet } from './kit';

/**
 * Salário pelo banco (Etapa 1b.1). Regras do dono: o app nunca decide sozinho que um crédito é salário; mostra a
 * identificação para você confirmar; quando o salário cai, a previsão do mês sai (não conta duas vezes); o lançamento
 * do banco nunca é alterado; toda associação pode ser desfeita.
 */
function useSalaryState() {
  const data = useStore((s) => s.data);
  const settings = useStore((s) => s.settings);
  const today = useStore((s) => s.today);
  const candidates = useMemo(() => (settings.salary.bank ? [] : salaryCandidates(data, settings, today)), [data, settings, today]);
  const questions = useMemo(() => reconcileSalary(data, settings, today).questions, [data, settings, today]);
  return { candidates, questions };
}

const accountName = (id: string | undefined, accounts: { id: string; name: string }[]) => accounts.find((a) => a.id === id)?.name;

/** Avisos do Início: crédito que parece salário (para confirmar) e dúvidas sobre o salário. */
export function SalaryAlerts() {
  const { candidates, questions } = useSalaryState();
  const [confirm, setConfirm] = useState<SalaryCandidate | null>(null);
  const [ask, setAsk] = useState(false);
  const c = candidates[0];
  return (
    <>
      {c && (
        <button className="alert info" onClick={() => setConfirm(c)}>
          <Banknote size={20} />
          <div><div className="t">Este crédito é o seu salário?</div><div className="s">{c.label} · {formatBRL(c.amountCents)} por volta do dia {c.payDay}. Toque para confirmar ou dizer que não é.</div></div>
        </button>
      )}
      {questions.length > 0 && (
        <button className="alert warn" onClick={() => setAsk(true)}>
          <Info size={20} />
          <div><div className="t">Dúvida sobre o salário</div><div className="s">{questionTitle(questions[0])}{questions.length > 1 ? ` (e mais ${questions.length - 1})` : ''}. Toque para responder.</div></div>
        </button>
      )}
      {confirm && <ConfirmSalarySheet c={confirm} onClose={() => setConfirm(null)} />}
      {ask && questions[0] && <SalaryQuestionSheet q={questions[0]} total={questions.length} onClose={() => setAsk(false)} />}
    </>
  );
}

function questionTitle(q: SalaryQuestion): string {
  if (q.kind === 'dois') return `Dois créditos do mesmo pagador perto do dia do salário (${monthLong(q.month)})`;
  if (q.kind === 'valor') return `Crédito de ${formatBRL(q.tx.amountCents)} com valor diferente do previsto (${monthLong(q.month)})`;
  if (q.kind === 'dobro') return `Salário de ${monthLong(q.month)} confirmado por você e também vindo do banco`;
  if (q.kind === 'parecido') return `Crédito parecido com o salário em ${monthLong(q.month)}`;
  if (q.kind === 'sumiu') return `O crédito do salário de ${monthLong(q.month)} não está mais no app`;
  if (q.kind === 'revisar') return `A associação do salário de ${monthLong(q.month)} precisa de revisão`;
  return `O salário mudou para ${formatBRL(q.newCents)}?`;
}

/** Confirmação do salário pelo banco: valor e dia ajustáveis; "Não é salário" para o app não sugerir de novo. */
export function ConfirmSalarySheet({ c, onClose }: { c: SalaryCandidate; onClose: () => void }) {
  const accounts = useStore((s) => s.data.accounts);
  const [amount, setAmount] = useState(centsToInput(c.amountCents));
  const [day, setDay] = useState(String(c.payDay));
  const [busy, setBusy] = useState(false);
  const cents = parseMoney(amount) ?? 0;
  const ok = async () => {
    setBusy(true);
    await confirmSalaryFromBank(c, cents, Math.min(Math.max(Number(day) || 1, 1), 31));
    setBusy(false);
    toast('Salário pelo banco confirmado');
    onClose();
  };
  const no = async () => {
    await dismissSalaryCandidate(c.key);
    toast('Certo, não vamos sugerir este crédito de novo');
    onClose();
  };
  return (
    <Sheet title="É o seu salário?" onClose={onClose}>
      <div className="kv"><span>Como aparece no extrato</span><b>{c.label}</b></div>
      {accountName(c.accountId, accounts) && <div className="kv"><span>Conta</span><b>{accountName(c.accountId, accounts)}</b></div>}
      <div className="kv"><span>Visto em</span><b>{c.months} {c.months === 1 ? 'mês' : 'meses'}{c.bankSaysSalary ? ' · o banco classificou como salário' : ''}</b></div>
      <div className="two" style={{ marginTop: 10 }}>
        <Field label="Valor esperado (R$)"><MoneyInput name="salario-banco" value={amount} onChange={setAmount} /></Field>
        <Field label="Dia em que costuma cair"><input name="dia-banco" inputMode="numeric" value={day} onChange={(e) => setDay(e.target.value.replace(/\D/g, '').slice(0, 2))} /></Field>
      </div>
      {weakPayer(c) && <div className="hint" style={{ marginTop: 8 }}>A descrição não traz o nome completo do pagador nem CPF/CNPJ. Para não errar, o app vai perguntar todo mês antes de usar o crédito como salário.</div>}
      <div className="note">O lançamento do banco não é alterado. Quando o salário cair, a previsão do mês sai para a renda não contar duas vezes. Crédito com valor ou dia muito diferente vira pergunta. Dá para desfazer em Planejar → Salário.</div>
      <div className="btnrow"><button className="btn ghost" onClick={() => void no()}>Não é salário</button><button className="btn" disabled={busy || cents <= 0} onClick={() => void ok()}>Sim, é meu salário</button></div>
    </Sheet>
  );
}

/** Aviso quando a descrição fala em 13º, férias, PLR, adiantamento ou rescisão (o app nunca associa esses sozinho). */
function ExtraPayHint({ txs }: { txs: Transaction[] }) {
  const kinds = [...new Set(txs.map((t) => extraPayKind(t.description)).filter((k) => !!k))].map((k) => EXTRA_PAY_LABEL[k!]);
  if (!kinds.length) return null;
  return <div className="hint" style={{ marginTop: 8 }}>Atenção: a descrição fala em {kinds.join(', ')}. Normalmente isso não é o salário do mês. Só confirme se tiver certeza.</div>;
}

/** Aviso de que confirmar ensina uma variação da descrição do pagador (parte 2, D2). */
function LearnNote({ txs }: { txs: Transaction[] }) {
  const settings = useStore((s) => s.settings);
  if (!txs.some((t) => learnableVariant(settings, t))) return null;
  return <div className="note">Se você confirmar, o app aprende esta descrição como o mesmo pagador: nos próximos meses, um crédito com ela, perto do dia e com valor de salário, é associado sozinho. Se desfizer esta associação, o app esquece a descrição.</div>;
}

/** Uma dúvida por vez; nada é decidido sem a sua resposta. */
export function SalaryQuestionSheet({ q, total, onClose }: { q: SalaryQuestion; total: number; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const answer = async (choice: string, msg: string) => {
    setBusy(true);
    await answerSalaryQuestion(q, choice);
    setBusy(false);
    toast(msg);
    onClose();
  };
  const head = <div className="hint" style={{ marginBottom: 8 }}>{total > 1 ? `1 de ${total} dúvidas. ` : ''}Antes de mudar qualquer coisa o app guarda uma cópia de segurança.</div>;
  if (q.kind === 'dois') return (
    <Sheet title={`Salário de ${monthLong(q.month)}`} onClose={onClose}>
      {head}
      <div className="hint">Chegaram {q.txs.length} créditos do mesmo pagador perto do dia do salário (por exemplo, salário e bônus). Qual deles é o salário?</div>
      {q.txs.map((t) => (
        <button key={t.id} className="kv rowbtn" disabled={busy} onClick={() => void answer(t.id, 'Salário associado')} style={{ width: '100%' }}>
          <span>{t.description}<br /><span className="hint">{formatDateBR(t.date)}</span></span><b className="num">{formatBRL(t.amountCents)}</b>
        </button>
      ))}
      <ExtraPayHint txs={q.txs} />
      <div className="note">O outro crédito continua como receita normal.</div>
      <div className="btnrow"><button className="btn ghost" disabled={busy} onClick={() => void answer('nenhum', 'Certo, nenhum é o salário')}>Nenhum é o salário</button></div>
    </Sheet>
  );
  if (q.kind === 'parecido') return (
    <Sheet title={`Salário de ${monthLong(q.month)}`} onClose={onClose}>
      {head}
      <div className="hint">{q.txs.every((t) => extraPayKind(t.description))
        ? `${q.txs.length > 1 ? 'Estes créditos chegaram' : 'Este crédito chegou'} perto do dia do salário, mas a descrição fala em 13º, férias, PLR, adiantamento ou rescisão. O app nunca associa esse tipo de crédito sozinho. É o salário deste mês?`
        : `${q.txs.length > 1 ? 'Estes créditos têm' : 'Este crédito tem'} valor e dia de salário, mas a descrição não é igual à do pagador que você confirmou (ou ela é curta demais para ter certeza). O app não decide sozinho. É o salário deste mês?`}</div>
      {q.txs.map((t) => (
        <button key={t.id} className="kv rowbtn" disabled={busy} onClick={() => void answer(t.id, 'Salário associado')} style={{ width: '100%' }}>
          <span>{t.description}<br /><span className="hint">{formatDateBR(t.date)} · toque se for o salário</span></span><b className="num">{formatBRL(t.amountCents)}</b>
        </button>
      ))}
      <ExtraPayHint txs={q.txs} />
      <LearnNote txs={q.txs} />
      <div className="btnrow"><button className="btn ghost" disabled={busy} onClick={() => void answer('nenhum', 'Certo, não é o salário')}>Não é o salário</button></div>
    </Sheet>
  );
  if (q.kind === 'sumiu') return (
    <Sheet title={`Salário de ${monthLong(q.month)}`} onClose={onClose}>
      {head}
      <div className="kv"><span>Crédito associado</span><b className="num">{formatBRL(q.amountCents)} · {formatDateBR(q.date)}</b></div>
      <div className="hint">Esse crédito saiu do app (por exemplo, a importação foi desfeita). Se o mesmo crédito for importado de novo, o app reencontra sozinho. Se não, devolva a previsão do salário deste mês.</div>
      <div className="btnrow"><button className="btn ghost" disabled={busy} onClick={onClose}>Esperar</button><button className="btn" disabled={busy} onClick={() => void answer('devolver', 'Previsão do salário devolvida')}>Devolver a previsão</button></div>
    </Sheet>
  );
  if (q.kind === 'revisar') return (
    <Sheet title={`Salário de ${monthLong(q.month)}`} onClose={onClose}>
      {head}
      <div className="alert warn"><div><div className="t">Precisa revisar</div><div className="s">Esta associação foi feita sozinha porque o app tinha aprendido esta descrição com uma confirmação sua. Você desfez aquela confirmação e a descrição foi esquecida. Nada foi desfeito aqui.</div></div></div>
      <div className="kv"><span>{q.tx?.description ?? 'Crédito do banco'}<br /><span className="hint">{formatDateBR(q.link.date)}</span></span><b className="num">{formatBRL(q.link.amountCents)}</b></div>
      <div className="kv"><span>Previsão que saiu</span><b className="num">{formatBRL(q.link.restore?.amountCents ?? q.link.forecastCents)}</b></div>
      <div className="note">Manter: a associação e o histórico ficam; a descrição não volta a ser reconhecida, então nos próximos meses o app pergunta. Desfazer: a previsão do mês volta e o crédito do banco fica como receita normal.</div>
      <div className="btnrow"><button className="btn ghost" disabled={busy} onClick={() => void answer('desfazer', 'Associação desfeita')}>Desfazer</button><button className="btn" disabled={busy} onClick={() => void answer('manter', 'Associação mantida')}>Manter</button></div>
    </Sheet>
  );
  if (q.kind === 'valor') return (
    <Sheet title={`Salário de ${monthLong(q.month)}`} onClose={onClose}>
      {head}
      <div className="kv"><span>{q.tx.description}<br /><span className="hint">{formatDateBR(q.tx.date)}</span></span><b className="num">{formatBRL(q.tx.amountCents)}</b></div>
      <div className="kv"><span>Previsto</span><b className="num">{formatBRL(q.expectedCents)}</b></div>
      <div className="hint">O valor está bem diferente do previsto. Este crédito é o salário deste mês?</div>
      <ExtraPayHint txs={[q.tx]} />
      <div className="btnrow"><button className="btn ghost" disabled={busy} onClick={() => void answer('nao', 'Certo, não é o salário')}>Não é o salário</button><button className="btn" disabled={busy} onClick={() => void answer('sim', 'Salário associado')}>Sim, é o salário</button></div>
    </Sheet>
  );
  if (q.kind === 'dobro') return (
    <Sheet title={`Salário de ${monthLong(q.month)}`} onClose={onClose}>
      {head}
      <div className="kv"><span>Confirmado por você<br /><span className="hint">{formatDateBR(q.manual.paidDate ?? q.manual.date)}</span></span><b className="num">{formatBRL(q.manual.amountCents)}</b></div>
      <div className="kv"><span>Do banco: {q.tx.description}<br /><span className="hint">{formatDateBR(q.tx.date)}</span></span><b className="num">{formatBRL(q.tx.amountCents)}</b></div>
      <div className="hint">Do jeito que está, o salário conta duas vezes. É o mesmo dinheiro?</div>
      <ExtraPayHint txs={[q.tx]} />
      <div className="note">"É o mesmo": fica o do banco e sai o que você confirmou (dá para desfazer). "São diferentes": os dois continuam.</div>
      <div className="btnrow"><button className="btn ghost" disabled={busy} onClick={() => void answer('diferentes', 'Os dois créditos continuam')}>São diferentes</button><button className="btn" disabled={busy} onClick={() => void answer('mesmo', 'Salário contado uma vez só')}>É o mesmo</button></div>
    </Sheet>
  );
  return (
    <Sheet title="O salário mudou?" onClose={onClose}>
      {head}
      <div className="hint">Nos últimos meses ({q.months.map(monthLong).join(' e ')}) o salário chegou com valor diferente do previsto. Atualizar a previsão para {formatBRL(q.newCents)}?</div>
      <div className="btnrow"><button className="btn ghost" disabled={busy} onClick={() => void answer('ignorar', 'Previsão mantida')}>Manter a previsão</button><button className="btn" disabled={busy} onClick={() => void answer('aceitar', 'Previsão do salário atualizada')}>Atualizar</button></div>
    </Sheet>
  );
}

/** Planejar → Salário: de onde vem o salário, histórico das associações (com desfazer) e dúvidas. */
export function SalaryBankCard() {
  const settings = useStore((s) => s.settings);
  const data = useStore((s) => s.data);
  const { candidates, questions } = useSalaryState();
  const [confirm, setConfirm] = useState<SalaryCandidate | null>(null);
  const [ask, setAsk] = useState(false);
  const [undo, setUndo] = useState<SalaryLink | null>(null);
  const [review, setReview] = useState<SalaryLink | null>(null);
  const [pick, setPick] = useState(false);
  const today = useStore((s) => s.today);
  const src = settings.salary.bank;
  const credits = useMemo(() => bankCreditsForPick(data, settings, today), [data, settings, today]);
  const links = [...(settings.salary.links ?? [])].sort((a, b) => b.month.localeCompare(a.month) || b.at.localeCompare(a.at)).slice(0, 12);
  if (!src && !candidates.length && !links.length && !credits.length) return null;
  const relink = async (l: SalaryLink) => {
    const err = await relinkSalary(l.month, l.txId);
    toast(err ?? 'Salário associado de novo', err ? 'err' : undefined);
  };
  return (
    <div className="card">
      <h2>Salário pelo banco</h2>
      {src ? (
        <>
          <div className="kv"><span>Pagador</span><b>{src.label}</b></div>
          {accountName(src.accountId, data.accounts) && <div className="kv"><span>Conta</span><b>{accountName(src.accountId, data.accounts)}</b></div>}
          {(src.variants ?? []).map((v) => (
            <div className="kv" key={v.id}><span>Descrição aprendida<br /><span className="hint">com a sua confirmação de {monthLong(v.month)} · vale para créditos desde {formatDateBR(v.from)}</span></span><b>{v.label}</b></div>
          ))}
        </>
      ) : (
        candidates.map((c) => (
          <div className="kv" key={c.key + (c.accountId ?? '')}>
            <span>{c.label}<br /><span className="hint">{formatBRL(c.amountCents)} · dia {c.payDay} · {c.months} {c.months === 1 ? 'mês' : 'meses'}</span></span>
            <button className="btn sm" onClick={() => setConfirm(c)}>É meu salário?</button>
          </div>
        ))
      )}
      {!src && !candidates.length && <div className="hint">Nenhum crédito foi sugerido como salário. Se o seu salário vem pelo banco, escolha o crédito abaixo.</div>}
      {credits.length > 0 && <div className="btnrow"><button className="btn ghost sm" onClick={() => setPick(true)}>{src ? 'Associar um crédito à mão' : 'Escolher o crédito do salário à mão'}</button></div>}
      {questions.length > 0 && <div className="btnrow"><button className="btn sm" onClick={() => setAsk(true)}>Responder {questions.length} {questions.length === 1 ? 'dúvida' : 'dúvidas'}</button></div>}
      {links.length > 0 && (
        <>
          <div className="section" style={{ marginTop: 10 }}>Associações</div>
          {links.map((l) => {
            const active = !l.undoneAt;
            const canRelink = !active && !(settings.salary.links ?? []).some((x) => !x.undoneAt && (x.month === l.month || x.txId === l.txId));
            const review = active && !!l.reviewAt && !l.keptAt;
            const how = l.undoneAt ? 'desfeita' : l.how === 'auto' ? (l.viaVariant ? 'automática (descrição aprendida)' : 'automática') : 'por você';
            const extra = [l.learnedVariant && active ? 'ensinou uma descrição' : '', l.keptAt && active ? 'revisada: mantida por você' : ''].filter(Boolean).join(' · ');
            return (
              <div className="kv" key={l.month + l.txId + l.at}>
                <span>{capFirst(monthLong(l.month))}{review && <> <span className="badge warn">Precisa revisar</span></>}<br /><span className="hint">banco {formatBRL(l.amountCents)} em {formatDateBR(l.date)} · previsto {formatBRL(l.forecastCents)} · {how}{extra ? ` · ${extra}` : ''}</span></span>
                {review ? <button className="btn sm" onClick={() => setReview(l)}>Revisar</button> : active ? <button className="btn ghost sm" onClick={() => setUndo(l)}>Desfazer</button> : canRelink ? <button className="btn ghost sm" onClick={() => void relink(l)}>Associar de novo</button> : null}
              </div>
            );
          })}
        </>
      )}
      <Note>O lançamento do banco nunca é alterado. Quando o salário chega, a previsão daquele mês sai para não contar duas vezes; desfazer devolve a previsão.</Note>
      {src && <div className="btnrow"><button className="btn ghost sm" onClick={async () => { await stopBankSalary(); toast('O app parou de reconhecer o salário pelo banco'); }}>Parar de reconhecer pelo banco</button></div>}
      {confirm && <ConfirmSalarySheet c={confirm} onClose={() => setConfirm(null)} />}
      {ask && questions[0] && <SalaryQuestionSheet q={questions[0]} total={questions.length} onClose={() => setAsk(false)} />}
      {undo && <UndoSalarySheet link={undo} onClose={() => setUndo(null)} />}
      {review && <SalaryQuestionSheet q={{ kind: 'revisar', month: review.month, link: review, tx: data.transactions.find((t) => t.id === review.txId) }} total={1} onClose={() => setReview(null)} />}
      {pick && <PickCreditSheet credits={credits} identify={!src} onClose={() => setPick(false)} />}
    </div>
  );
}

/**
 * Escolha à mão (sem valor mínimo): sem salário pelo banco, o crédito escolhido vira a identificação para você
 * confirmar; com salário pelo banco, o crédito é associado ao salário do mês que você escolher.
 */
function PickCreditSheet({ credits, identify, onClose }: { credits: Transaction[]; identify: boolean; onClose: () => void }) {
  const data = useStore((s) => s.data);
  const [tx, setTx] = useState<Transaction | null>(null);
  if (tx && identify) return <ConfirmSalarySheet c={candidateFromTx(data, tx)} onClose={onClose} />;
  if (tx) return <ManualLinkSheet tx={tx} onClose={onClose} />;
  return (
    <Sheet title={identify ? 'Qual crédito é o salário?' : 'Associar um crédito'} onClose={onClose}>
      <div className="hint">Créditos do banco dos últimos 120 dias, de qualquer valor{identify ? ` (a sugestão automática só considera a partir de ${formatBRL(SALARY_SUGGEST_MIN_CENTS)})` : ''}.</div>
      {credits.map((t) => {
        const named = !salaryKey(t.description).startsWith('frase:');
        return (
          <button key={t.id} className="kv rowbtn" onClick={() => setTx(t)} style={{ width: '100%' }}>
            <span>{t.description}<br /><span className="hint">{formatDateBR(t.date)}{identify && !named ? ' · sem nome do pagador: o app vai perguntar todo mês' : ''}</span></span><b className="num">{formatBRL(t.amountCents)}</b>
          </button>
        );
      })}
    </Sheet>
  );
}

/** Associa um crédito ao salário de um mês, por sua escolha. */
function ManualLinkSheet({ tx, onClose }: { tx: Transaction; onClose: () => void }) {
  const settings = useStore((s) => s.settings);
  const payDay = settings.salary.payDay;
  const busyMonths = new Set((settings.salary.links ?? []).filter((l) => !l.undoneAt).map((l) => l.month));
  const options = [-1, 0, 1].map((k) => addMonthsYM(monthOf(tx.date), k)).filter((m) => !busyMonths.has(m));
  const best = [...options].sort((a, b) => Math.abs(diffDays(tx.date, makeDate(a, payDay))) - Math.abs(diffDays(tx.date, makeDate(b, payDay))))[0];
  const [month, setMonth] = useState(best ?? '');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    const err = await linkSalaryManually(month, tx.id);
    setBusy(false);
    if (err) return toast(err, 'err');
    toast('Salário associado');
    onClose();
  };
  return (
    <Sheet title="Associar ao salário" onClose={onClose}>
      <div className="kv"><span>{tx.description}<br /><span className="hint">{formatDateBR(tx.date)}</span></span><b className="num">{formatBRL(tx.amountCents)}</b></div>
      {options.length ? (
        <>
          <Field label="Salário de qual mês?"><Seg value={month} onChange={setMonth} options={options.map((m) => [m, capFirst(monthShortYear(m))] as [string, string])} /></Field>
          <div className="note">A previsão do salário deste mês sai para não contar duas vezes (dá para desfazer). O lançamento do banco não é alterado.</div>
          <LearnNote txs={[tx]} />
          <div className="btnrow"><button className="btn ghost" onClick={onClose}>Cancelar</button><button className="btn" disabled={busy || !month} onClick={() => void run()}>Associar</button></div>
        </>
      ) : <div className="hint">Os meses perto deste crédito já têm salário associado. Desfaça a associação do mês antes de escolher outro crédito.</div>}
    </Sheet>
  );
}

function UndoSalarySheet({ link, onClose }: { link: SalaryLink; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    const err = await undoSalaryLink(link.month);
    setBusy(false);
    if (err) return toast(err, 'err');
    toast('Associação desfeita');
    onClose();
  };
  return (
    <Sheet title="Desfazer associação" onClose={onClose}>
      <div className="kv"><span>Mês</span><b>{monthLong(link.month)}</b></div>
      <div className="kv"><span>Previsão que volta</span><b className="num">{formatBRL(link.restore?.amountCents ?? link.forecastCents)}</b></div>
      <div className="kv"><span>Crédito do banco</span><b className="num">{formatBRL(link.amountCents)} · {formatDateBR(link.date)}</b></div>
      {link.restore?.status === 'paid' && <div className="alert warn" style={{ marginTop: 8 }}><div><div className="t">Atenção</div><div className="s">Esta previsão tinha sido confirmada por você como recebida. Desfazer volta a contar as duas receitas no mês: a que você confirmou e o crédito do banco.</div></div></div>}
      {link.learnedVariant && <div className="hint" style={{ marginTop: 8 }}>Esta associação ensinou uma descrição do pagador. Ao desfazer, o app esquece essa descrição. Associações automáticas que dependeram dela não são desfeitas: ficam marcadas como "Precisa revisar" para você decidir uma por uma.</div>}
      <div className="note">O crédito do banco continua como está e passa a contar como outra receita. Este mês não é associado sozinho de novo (dá para "Associar de novo"). Antes, o app guarda uma cópia de segurança.</div>
      <div className="btnrow"><button className="btn ghost" onClick={onClose}>Cancelar</button><button className="btn danger" disabled={busy} onClick={() => void run()}>Desfazer</button></div>
    </Sheet>
  );
}

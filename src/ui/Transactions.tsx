import { useMemo, useState } from 'react';
import { Plus, Search, Repeat, CreditCard, FileUp, ArrowDownLeft, ArrowUpRight, ArrowLeftRight, ChevronDown, ChevronRight, SlidersHorizontal, X, ScanText, QrCode, TriangleAlert } from 'lucide-react';
import { ImportStatement } from './Import';
import { CardBills } from './CardBills';
import { ThirteenthTxActions } from './SalaryBank';
import { FORECAST_MAX_MONTHS, forecastMonth, forecastRows, type ForecastItemKind } from '../domain/analysis';
import { Agenda } from './Agenda';
import { TransferForm } from './Settings';
import { bankBillsFor, defaultAccountId, deleteRecurrence, deleteWithScope, ignoreTransfer, keepInvoicePayment, keepPrepaidBill, markPaid, remove, rollDay, saveTransaction, syncedCardIds, toast, undoInvoicePayment, updateSettings, upsert, useStore } from '../state/store';
import { canPayInvoice, cardBills, featuredBill, INVOICE_STATUS_LABEL, prepaidFutureBills } from '../domain/bills';
import { deleteScopes, deletionPlan, fromBank, type DeleteScope } from '../domain/deletion';
import type { PaymentMethod, Transaction, Transfer, TxKind, TxType } from '../lib/types';
import { KIND_DEFAULT_CATEGORY, KIND_LABEL, PAYMENT_LABEL } from '../lib/categories';
import { formatBoletoLine, parseBoleto } from '../domain/boleto';
import { centsToInput, formatBRL, parseMoney } from '../lib/money';
import { formatDateBR, formatDayMonth, lastMonths, monthOf, monthShort, weekdayShort } from '../lib/dates';
import { buildInstallments, costMonth, effectiveDue, monthSummary } from '../domain/ledger';
import { uid } from '../lib/ids';
import { invoicePaymentSuspects, looksLikeInvoicePayment, suggestCategory } from '../domain/importer';
import { PERIOD_LABEL, periodRange, txContext, type Period } from '../domain/period';
import { categoryTxs, GROUPS, groupOf, monthSubscriptions, recategorize } from '../domain/catview';
import { installmentPlans, parcelOf } from '../domain/installments';
import { scanQrCode, scanReceipt } from '../services/native';
import { parseNfceQr } from '../domain/nfce';
import { fetchNfce } from '../services/nfce';
import { isNative } from '../services/platform';
import { BrandMark, ChartBox, cssVar, Empty, Field, Full, Ico, Progress, Legend, MoneyInput, MonthNav, Note, Seg, seriesColors, Sheet, SwitchRow } from './kit';

type Filter = 'todas' | 'receitas' | 'despesas' | 'transferencias' | 'pendentes';
const INCOME_KINDS: TxKind[] = ['salario', 'hora_extra', 'adicional', 'outro_rendimento'];
const EXPENSE_KINDS: TxKind[] = ['variavel', 'fixa', 'cartao', 'parcelada', 'assinatura'];
interface Extra { categoryId: string; accountId: string; cardId: string; origin: '' | 'manual' | 'import'; period: Period; from: string; to: string }
const NO_EXTRA: Extra = { categoryId: '', accountId: '', cardId: '', origin: '', period: '', from: '', to: '' };
type Item = { kind: 'tx'; t: Transaction } | { kind: 'tr'; t: Transfer };

export function Transactions({ initial }: { initial?: string } = {}) {
  const data = useStore((s) => s.data);
  const today = useStore((s) => s.today);
  const [ym, setYm] = useState(monthOf(today));
  const [filter, setFilter] = useState<Filter>('todas');
  const [extra, setExtra] = useState<Extra>(NO_EXTRA);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [q, setQ] = useState('');
  const [view, setView] = useState<'lista' | 'calendario' | 'graficos' | 'recorrentes'>(initial === 'calendario' ? 'calendario' : 'lista');
  const [edit, setEdit] = useState<Transaction | 'new' | null>(initial === 'nova' || initial === 'nova-receita' ? 'new' : null);
  const [transferOpen, setTransferOpen] = useState(initial === 'transferir');
  const [move, setMove] = useState<Transfer | null>(null);
  const [importing, setImporting] = useState(initial === 'importar');
  const [bills, setBills] = useState(initial === 'faturas');
  const mode = useStore((s) => s.settings.cardMonth);
  const sum = useMemo(() => monthSummary(data, ym), [data, ym, mode]);
  // modo "mês da fatura": o total do mês inclui a fatura que vence nele e deixa de fora as compras que vão para a próxima
  const cardIn = useMemo(() => (mode === 'fatura' ? data.transactions.filter((t) => t.type === 'expense' && t.cardId && costMonth(t) === ym && monthOf(t.date) !== ym).reduce((s, t) => s + t.amountCents, 0) : 0), [data, ym, mode]);
  const cardOut = useMemo(() => (mode === 'fatura' ? data.transactions.filter((t) => t.type === 'expense' && t.cardId && monthOf(t.date) === ym && costMonth(t) !== ym).reduce((s, t) => s + t.amountCents, 0) : 0), [data, ym, mode]);
  const cat = (id: string) => data.categories.find((c) => c.id === id);
  const accName = (id: string) => (!id ? 'fora do app' : data.accounts.find((a) => a.id === id)?.name ?? 'conta removida');
  const range = periodRange(extra.period, today, extra.from, extra.to);
  const extraCount = [extra.categoryId, extra.accountId, extra.cardId, extra.origin, range].filter(Boolean).length;
  const [detail, setDetail] = useState<Transaction | null>(null);
  // parcela do cartão: a 1ª aparece no mês da compra; as outras, no mês da fatura delas (uma por mês, não todas juntas)
  const listDate = (t: Transaction | Transfer) => ('installment' in t && t.cardId && t.installment && t.installment.number > 1 && t.dueDate ? t.dueDate : t.date);
  const items = useMemo<Item[]>(() => {
    const needle = q.trim().toLowerCase();
    const inScope = (date: string, text: string) => (needle ? text.toLowerCase().includes(needle) : true) && (range ? date >= range.from && date <= range.to : needle ? true : monthOf(date) === ym);
    const txOk = (t: Transaction) =>
      (filter === 'todas' || (filter === 'receitas' && t.type === 'income') || (filter === 'despesas' && t.type === 'expense') || (filter === 'pendentes' && t.status === 'pending')) &&
      (!extra.categoryId || t.categoryId === extra.categoryId) && (!extra.accountId || t.accountId === extra.accountId) && (!extra.cardId || t.cardId === extra.cardId) &&
      (!extra.origin || (extra.origin === 'import' ? t.source === 'import' : t.source !== 'import'));
    const trOk = (t: Transfer) => (filter === 'todas' || filter === 'transferencias') && !extra.categoryId && !extra.cardId && (!extra.accountId || t.fromAccountId === extra.accountId || t.toAccountId === extra.accountId) && (!extra.origin || (extra.origin === 'import' ? !!t.importId : !t.importId));
    const tx: Item[] = filter === 'transferencias' ? [] : data.transactions.filter((t) => inScope(listDate(t), t.description) && txOk(t)).map((t) => ({ kind: 'tx', t }));
    const tr: Item[] = (data.transfers ?? []).filter((t) => inScope(t.date, t.note ?? '') && trOk(t)).map((t) => ({ kind: 'tr', t }));
    return [...tx, ...tr].sort((a, b) => listDate(b.t).localeCompare(listDate(a.t)) || b.t.createdAt - a.t.createdAt);
  }, [data.transactions, data.transfers, ym, filter, q, extra, range?.from, range?.to]);
  const groups = useMemo(() => { const m = new Map<string, Item[]>(); for (const it of items) m.set(listDate(it.t), [...(m.get(listDate(it.t)) ?? []), it]); return [...m.entries()]; }, [items]);
  const dayNet = (list: Item[]) => list.reduce((s, it) => (it.kind === 'tx' ? s + (it.t.type === 'income' ? it.t.amountCents : -it.t.amountCents) : s), 0);

  return (
    <div className="screen">
      <div className="head"><h1>Movimentações</h1><button className="iconbtn" onClick={() => setImporting(true)} aria-label="Importar extrato"><FileUp size={18} /></button></div>
      {importing && <ImportStatement onClose={() => setImporting(false)} />}
      <MonthNav ym={ym} onChange={setYm} />
      <div className="group flow">
        <div className="flow-row"><span className="flow-ic in" aria-hidden><ArrowDownLeft size={16} /></span><span className="flow-l">Receitas</span><span className="num">{formatBRL(sum.incomeCents)}</span></div>
        <div className="flow-row"><span className="flow-ic out" aria-hidden><ArrowUpRight size={16} /></span><span className="flow-l">Despesas</span><span className="num">{formatBRL(sum.expenseCents)}</span>{sum.expensePendingCents > 0 && <span className="delta flat">{formatBRL(sum.expensePendingCents)} ainda a pagar</span>}</div>
        <div className="flow-row total"><span className="flow-ic" aria-hidden /><span className="flow-l">Resultado</span><span className={'num ' + (sum.netCents < 0 ? 'neg' : 'pos')}>{formatBRL(sum.netCents)}</span></div>
      </div>
      {(cardIn > 0 || cardOut > 0) && (
        <div className="hint" style={{ margin: '-4px 4px 10px' }}>
          {cardIn > 0 ? `Despesas incluem ${formatBRL(cardIn)} da fatura do cartão que vence neste mês (compras do mês anterior). ` : ''}
          {cardOut > 0 ? `${formatBRL(cardOut)} lançados no cartão com data neste mês contam no mês da fatura.` : ''}
        </div>
      )}
      <ForecastArea ym={ym} />
      <Seg value={view} onChange={setView} options={[['lista', 'Lançamentos'], ['calendario', 'Calendário'], ['graficos', 'Gráficos'], ['recorrentes', 'Recorrentes']]} />

      {view === 'lista' && (
        <>
          <InvoiceStrip onOpenBills={() => setBills(true)} />
          {bills && <CardBills onClose={() => setBills(false)} />}
          <div className="searchbar">
            <label className="field" style={{ position: 'relative', margin: 0, flex: 1 }}>
              <Search size={16} style={{ position: 'absolute', left: 14, top: 16, color: 'var(--muted)' }} aria-hidden />
              <input style={{ paddingLeft: 38 }} placeholder="Buscar em todos os meses" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar movimentação" />
            </label>
            <button className="iconbtn filterbtn" onClick={() => setFiltersOpen(true)} aria-label={extraCount ? `Filtros (${extraCount} ativos)` : 'Filtros'}><SlidersHorizontal size={18} />{extraCount > 0 && <span className="count">{extraCount}</span>}</button>
          </div>
          <Seg value={filter} onChange={setFilter} options={[['todas', 'Todas'], ['receitas', 'Receitas'], ['despesas', 'Despesas'], ['transferencias', 'Transferências'], ['pendentes', 'Pendentes']]} />
          {extraCount > 0 && (
            <div className="chips" style={{ marginBottom: 10 }}>
              {extra.categoryId && <button onClick={() => setExtra({ ...extra, categoryId: '' })}>{cat(extra.categoryId)?.name} <X size={14} /></button>}
              {extra.accountId && <button onClick={() => setExtra({ ...extra, accountId: '' })}>{accName(extra.accountId)} <X size={14} /></button>}
              {extra.cardId && <button onClick={() => setExtra({ ...extra, cardId: '' })}>{data.cards.find((c) => c.id === extra.cardId)?.name} <X size={14} /></button>}
              {range && <button onClick={() => setExtra({ ...extra, period: '', from: '', to: '' })}>{extra.period === 'custom' ? `${formatDateBR(range.from)} a ${formatDateBR(range.to)}` : PERIOD_LABEL[extra.period as Exclude<Period, ''>]} <X size={14} /></button>}
              {extra.origin && <button onClick={() => setExtra({ ...extra, origin: '' })}>{extra.origin === 'import' ? 'Importados' : 'Lançados à mão'} <X size={14} /></button>}
              <button onClick={() => setExtra(NO_EXTRA)}>Limpar filtros</button>
            </div>
          )}
          {items.length === 0 ? (
            extraCount || filter !== 'todas' || q
              ? <Empty title="Nada com esses filtros" text="Troque o mês ou limpe os filtros para ver mais." action="Limpar filtros" onAction={() => { setExtra(NO_EXTRA); setFilter('todas'); setQ(''); }} />
              : <Empty title="Nada por aqui" text="Lance uma receita ou despesa para começar." action="Nova movimentação" onAction={() => setEdit('new')} />
          ) : groups.map(([date, list]) => {
            const net = dayNet(list);
            return (
              <div key={date}>
                <div className="dayhead"><span>{weekdayShort(date)}, {formatDateBR(date)}</span>{net !== 0 && <span className={'num ' + (net > 0 ? 'pos' : '')}>{net > 0 ? '+' : '−'}{formatBRL(Math.abs(net))}</span>}</div>
                <div className="group">
                  {list.map((it) => {
                    if (it.kind === 'tr') {
                      const t = it.t;
                      return (
                        <button className="row" key={t.id} onClick={() => setMove(t)}>
                          <div className="ic"><ArrowLeftRight size={18} /></div>
                          <div className="mid"><div className="t">{t.note || 'Transferência'}</div><div className="s">{TR_LABEL[t.kind ?? ''] ?? 'Transferência'} · {accName(t.fromAccountId)} → {accName(t.toAccountId)}</div></div>
                          <div className="end"><div className="num mut">{formatBRL(t.amountCents)}</div></div>
                        </button>
                      );
                    }
                    const t = it.t;
                    const late = t.type === 'expense' && t.status === 'pending' && effectiveDue(t) < today;
                    return (
                      <button className="row" key={t.id} onClick={() => setDetail(t)}>
                        {t.categoryId === 'assinaturas' || t.kind === 'assinatura' ? <BrandMark name={t.description} /> : <div className="ic"><Ico name={cat(t.categoryId)?.icon ?? 'Circle'} size={18} /></div>}
                        <div className="mid"><div className="t">{t.installment && t.installment.total > 1 ? <span className="xbadge">{t.installment.number === 1 ? `${t.installment.total}x` : `${t.installment.number}/${t.installment.total}`}</span> : null}{parcelOf(t.description)?.base ?? t.description}</div><div className="s">{t.installment && t.installment.number === 1 && t.installment.total > 1 ? `${t.installment.total}x de ${formatBRL(t.amountCents)} · ` : ''}{cat(t.categoryId)?.name ?? '—'} · {PAYMENT_LABEL[t.paymentMethod]}{mode === 'fatura' && t.cardId && t.dueDate && monthOf(t.dueDate) !== monthOf(t.date) ? ` · fatura ${monthShort(monthOf(t.dueDate))}` : ''}</div></div>
                        <div className="end">
                          <div className={'num ' + (t.type === 'income' ? 'pos' : '')}>{t.type === 'income' ? '+' : '−'}{formatBRL(t.amountCents)}</div>
                          {t.status === 'pending' && <span className={'badge ' + (late ? 'bad' : 'warn')}>{late ? 'atrasada' : t.type === 'income' ? 'a receber' : `vence ${formatDayMonth(effectiveDue(t))}`}</span>}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </>
      )}
      {filtersOpen && <FiltersSheet value={extra} onChange={setExtra} onClose={() => setFiltersOpen(false)} />}
      {move && <MoveSheet t={move} onClose={() => setMove(null)} />}
      {detail && <TxDetail id={detail.id} onClose={() => setDetail(null)} onEdit={(t) => { setDetail(null); setEdit(t); }} onOpen={setDetail} />}
      {transferOpen && <TransferForm onClose={() => setTransferOpen(false)} />}
      {view === 'calendario' && <Agenda ym={ym} />}
      {view === 'graficos' && <TxCharts ym={ym} />}
      {view === 'recorrentes' && <RecurringExtras />}
      {view === 'recorrentes' && (
        <div className="card">
          <h2>Lançamentos que se repetem todo mês</h2>
          {data.recurrences.length === 0 ? <Empty title="Nenhum recorrente" text='Ao lançar uma despesa fixa ou assinatura, ative "Repetir todo mês".' /> : data.recurrences.map((r) => (
            <div className="row" key={r.id}>
              <div className="ic"><Repeat size={18} /></div>
              <div className="mid"><div className="t">{r.description}</div><div className="s">Todo dia {r.dayOfMonth} · {KIND_LABEL[r.kind]}</div></div>
              <div className="end"><div className="num">{formatBRL(r.amountCents)}</div>{r.source !== 'salary' && <button className="link" onClick={async () => { await deleteRecurrence(r.id); toast('Recorrência encerrada'); }}>Encerrar</button>}</div>
            </div>
          ))}
        </div>
      )}
      <button className="fab" onClick={() => setEdit('new')} aria-label="Nova movimentação"><Plus size={26} /></button>
      {edit && <TxForm tx={edit === 'new' ? null : edit} startType={initial === 'nova-receita' && edit === 'new' ? 'income' : 'expense'} onClose={() => setEdit(null)} onOpenBills={() => setBills(true)} />}
    </div>
  );
}

function TxCharts({ ym }: { ym: string }) {
  const data = useStore((s) => s.data);
  const [mode, setMode] = useState<'mensal' | 'trimestre' | 'anual'>('mensal');
  const pal = seriesColors();
  const name = (id: string) => data.categories.find((c) => c.id === id)?.name ?? id;
  const months = mode === 'mensal' ? [ym] : lastMonths(ym, mode === 'trimestre' ? 3 : 12);
  const sums = months.map((m) => monthSummary(data, m));
  const totals: Record<string, number> = {};
  for (const s of sums) for (const [k, v] of Object.entries(s.byCategory)) totals[k] = (totals[k] ?? 0) + v;
  const ents = Object.entries(totals).sort((a, b) => b[1] - a[1]);
  const total = ents.reduce((s, e) => s + e[1], 0);
  const top = ents.slice(0, 7);
  const rest = ents.slice(7).reduce((s, e) => s + e[1], 0);
  const items = [...top.map(([id, v], i) => ({ label: name(id), v, color: pal[i], ids: [id] })), ...(rest > 0 ? [{ label: 'Outras', v: rest, color: cssVar('--sother'), ids: ents.slice(7).map((e) => e[0]) }] : [])];
  const [by, setBy] = useState<'cat' | 'grupo'>('cat');
  const [open, setOpen] = useState<{ title: string; ids: string[] } | null>(null);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const groups = GROUPS.map((g, i) => {
    const cats = ents.filter(([id]) => groupOf(id) === g.id);
    return { ...g, v: cats.reduce((s, e) => s + e[1], 0), cats, color: pal[i % pal.length] };
  }).filter((g) => g.v > 0).sort((a, b) => b.v - a.v);
  const pct = (v: number) => ((v / total) * 100).toFixed(1).replace('.', ',') + '%';
  return (
    <>
      <Seg value={mode} onChange={setMode} options={[['mensal', 'Este mês'], ['trimestre', 'Trimestre'], ['anual', '12 meses']]} />
      <div className="card">
        <h2>Onde você gasta mais</h2>
        {items.length === 0 ? <Empty title="Sem despesas" text="Não há despesas no período." /> : (
          <>
            <Seg value={by} onChange={setBy} options={[['cat', 'Categorias'], ['grupo', 'Grupos']]} />
            {by === 'cat' ? (
              <>
                <ChartBox kind="doughnut" labels={items.map((i) => i.label)} series={[{ label: 'Gastos', data: items.map((i) => i.v) }]} colors={items.map((i) => i.color)} onPick={(k) => setOpen({ title: items[k].label, ids: items[k].ids })} />
                <div className="catlist">
                  {items.map((i) => (
                    <button key={i.label} className="catrow" onClick={() => setOpen({ title: i.label, ids: i.ids })}>
                      <i className="dot" style={{ background: i.color }} /><span className="l">{i.label}</span><span className="mut">{pct(i.v)}</span><span className="num">{formatBRL(i.v)}</span><ChevronRight size={16} aria-hidden />
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <ChartBox kind="doughnut" labels={groups.map((g) => g.name)} series={[{ label: 'Gastos', data: groups.map((g) => g.v) }]} colors={groups.map((g) => g.color)} onPick={(k) => setOpenGroup(groups[k].id)} />
                <div className="catlist">
                  {groups.map((g) => (
                    <div key={g.id} className={'catgroup' + (openGroup === g.id ? ' open' : '')}>
                      <button className="catrow" aria-expanded={openGroup === g.id} onClick={() => setOpenGroup(openGroup === g.id ? null : g.id)}>
                        <span className="gic" style={{ background: g.color }}><Ico name={g.icon} size={16} /></span><span className="l">{g.name}</span><span className="mut">{pct(g.v)}</span><span className="num">{formatBRL(g.v)}</span><ChevronDown size={16} aria-hidden className="chev" />
                      </button>
                      {openGroup === g.id && (
                        <div className="catsub">
                          {g.cats.map(([id, v]) => (<button key={id} className="catrow sub" onClick={() => setOpen({ title: name(id), ids: [id] })}><Ico name={data.categories.find((c) => c.id === id)?.icon ?? 'Circle'} size={16} /><span className="l">{name(id)}</span><span className="num">{formatBRL(v)}</span><ChevronRight size={16} aria-hidden /></button>))}
                          {g.cats.length > 1 && <button className="link" onClick={() => setOpen({ title: g.name, ids: g.cats.map(([id]) => id) })}>Ver todos os lançamentos do grupo</button>}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
            <div className="hint" style={{ marginTop: 8 }}>Toque numa categoria para ver os lançamentos e trocar de categoria o que estiver no lugar errado.</div>
          </>
        )}
      </div>
      {open && <CategoryView title={open.title} ids={open.ids} months={months} onClose={() => setOpen(null)} />}
      {mode !== 'mensal' && (
        <div className="card">
          <h2>Receitas e despesas por mês</h2>
          <ChartBox kind="bar" labels={months.map(monthShort)} series={[{ label: 'Receitas', data: sums.map((s) => s.incomeCents), color: pal[2] }, { label: 'Despesas', data: sums.map((s) => s.expenseCents), color: pal[1] }]} />
          <Legend items={[{ label: 'Receitas', color: pal[2] }, { label: 'Despesas', color: pal[1] }]} />
        </div>
      )}
    </>
  );
}

function TxForm({ tx, onClose, startType = 'expense', onOpenBills }: { tx: Transaction | null; onClose: () => void; startType?: TxType; onOpenBills?: () => void }) {
  const [warnInvoice, setWarnInvoice] = useState<'off' | 'show' | 'ok'>('off');
  const [deleting, setDeleting] = useState(false);
  const data = useStore((s) => s.data);
  const today = useStore((s) => s.today);
  const [type, setType] = useState<TxType>(tx?.type ?? startType);
  const [kind, setKind] = useState<TxKind>(tx?.kind ?? (startType === 'income' ? 'outro_rendimento' : 'variavel'));
  const [desc, setDesc] = useState(tx?.description ?? '');
  const [amount, setAmount] = useState(tx ? centsToInput(tx.amountCents) : '');
  const [categoryId, setCategoryId] = useState(tx?.categoryId ?? (startType === 'income' ? KIND_DEFAULT_CATEGORY.outro_rendimento : 'mercado'));
  const [date, setDate] = useState(tx?.date ?? today);
  const [method, setMethod] = useState<PaymentMethod>(tx?.paymentMethod ?? 'pix');
  const [boleto, setBoleto] = useState(tx?.boletoLine ? formatBoletoLine(tx.boletoLine) : '');
  const [boletoMsg, setBoletoMsg] = useState<string | null>(null);
  const [accountId, setAccountId] = useState(tx?.accountId ?? defaultAccountId() ?? '');
  const [cardId, setCardId] = useState(tx?.cardId ?? data.cards[0]?.id ?? '');
  const [paid, setPaid] = useState(tx ? tx.status === 'paid' : true);
  const [repeat, setRepeat] = useState(false);
  const [parcels, setParcels] = useState('2');
  const [err, setErr] = useState<string | null>(null);
  const rules = useStore((s) => s.settings.importRules);
  // categoria escolhida por você não é trocada pela sugestão
  const [catTouched, setCatTouched] = useState(!!tx);
  const changeDesc = (v: string) => {
    setDesc(v);
    if (catTouched || v.trim().length < 3) return;
    const sug = suggestCategory(v, type, data, rules ?? []);
    if (sug.source !== 'padrao') setCategoryId(sug.categoryId);
  };
  const batch = tx?.importId ? data.imports.find((b) => b.id === tx.importId) : undefined;
  const [scanning, setScanning] = useState(false);
  const [scanNote, setScanNote] = useState<string | null>(null);
  const [notes, setNotes] = useState(tx?.notes ?? '');
  const [nfceUrl, setNfceUrl] = useState<string | null>(null);
  // QR da NFC-e: loja, total, data e itens pela página pública da Sefaz (ou só o que o QR traz)
  const scanQr = async () => {
    setErr(null);
    setNfceUrl(null);
    setScanning(true);
    try {
      const raw = await scanQrCode();
      if (!raw) return;
      const q = parseNfceQr(raw);
      if (!q) return setScanNote('Esse QR code não é de nota fiscal (NFC-e).');
      const d = await fetchNfce(q.url);
      if (d) {
        if (d.totalCents) setAmount(centsToInput(d.totalCents));
        if (d.date) setDate(d.date);
        if (d.merchant) {
          setDesc(d.merchant.slice(0, 60));
          const sug = suggestCategory(d.merchant, 'expense', data, rules ?? []);
          if (!catTouched && sug.source !== 'padrao') setCategoryId(sug.categoryId);
        }
        if (d.items.length) setNotes(`Nota fiscal: ${d.items.slice(0, 12).map((i) => `${i.name} ${formatBRL(i.totalCents)}`).join('; ')}${d.items.length > 12 ? ` e mais ${d.items.length - 12}` : ''}`.slice(0, 600));
        setScanNote(`Li a nota fiscal: ${d.merchant ?? 'loja'}, ${d.totalCents ? formatBRL(d.totalCents) : 'sem total'}, ${d.items.length} ${d.items.length === 1 ? 'item' : 'itens'}. Confira antes de salvar.`);
      } else {
        if (q.offline) { setAmount(centsToInput(q.offline.totalCents)); setDate(`${q.ym}-${String(q.offline.day).padStart(2, '0')}`); }
        setNfceUrl(q.url);
        setScanNote(q.offline ? 'Li o valor e a data do QR. Os itens e a loja só aparecem no site da Sefaz.' : 'Não consegui abrir a nota pelo app (site da Sefaz de outro estado, fora do ar ou pedindo verificação). Abra no navegador e confira o valor.');
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Não foi possível ler o QR code.');
    } finally {
      setScanning(false);
    }
  };
  /** Lê o cupom pela câmera e preenche o formulário (você confere antes de salvar). */
  const scan = async () => {
    setScanning(true);
    setErr(null);
    try {
      const r = await scanReceipt(today);
      if (!r) return;
      if (r.totalCents) setAmount(centsToInput(r.totalCents));
      if (r.date) setDate(r.date);
      if (r.merchant) {
        setDesc(r.merchant);
        const sug = suggestCategory(r.merchant, 'expense', data, rules ?? []);
        if (!catTouched && sug.source !== 'padrao') setCategoryId(sug.categoryId);
      }
      const got = [r.merchant && 'loja', r.totalCents && 'valor', r.date && 'data'].filter(Boolean);
      setScanNote(got.length ? `Li ${got.join(', ')} do cupom. Confira antes de salvar.` : 'Não consegui ler o cupom. Tente outra foto, com o cupom reto e bem iluminado.');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Não foi possível ler o cupom.');
    } finally {
      setScanning(false);
    }
  };
  const kinds = type === 'income' ? INCOME_KINDS : EXPENSE_KINDS;
  const cats = data.categories.filter((c) => c.type === type);
  const credit = type === 'expense' && method === 'credito';
  const changeType = (t: TxType) => { setType(t); const k = t === 'income' ? 'outro_rendimento' : 'variavel'; setKind(k); setCategoryId(KIND_DEFAULT_CATEGORY[k]); if (t === 'income') setMethod('pix'); };
  const changeKind = (k: TxKind) => { setKind(k); if (!tx) setCategoryId(KIND_DEFAULT_CATEGORY[k]); if (k === 'cartao') setMethod('credito'); if (k === 'fixa' || k === 'assinatura') setRepeat(true); };

  /** Lê a linha digitável e preenche valor e vencimento. Nada é consultado fora do aparelho. */
  const readBoleto = (raw: string) => {
    setBoleto(raw);
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 47) return setBoletoMsg(digits.length ? `${digits.length} de 47 números` : null);
    const r = parseBoleto(raw, today);
    if (!r.ok) return setBoletoMsg(r.error);
    if (r.boleto.amountCents) setAmount(centsToInput(r.boleto.amountCents));
    if (r.boleto.dueDate) setDate(r.boleto.dueDate);
    setMethod('boleto');
    setPaid(false);
    setBoletoMsg(`Boleto lido${r.boleto.amountCents ? ': ' + formatBRL(r.boleto.amountCents) : ' (sem valor na linha)'}${r.boleto.dueDate ? ', vence em ' + formatDateBR(r.boleto.dueDate) : ''}. Confira com o boleto antes de pagar.`);
  };
  const boletoLine = () => { const r = parseBoleto(boleto, today); return r.ok ? r.boleto.line : undefined; };

  const save = async () => {
    const cents = parseMoney(amount);
    if (!desc.trim()) return setErr('Informe uma descrição.');
    if (!cents || cents <= 0) return setErr('Informe um valor maior que zero.');
    if (credit && !cardId) return setErr('Cadastre um cartão em Ajustes → Contas e cartões.');
    // F2: pagamento de fatura lançado como gasto conta duas vezes (as compras do cartão já contam)
    if (type === 'expense' && warnInvoice !== 'ok' && looksLikeInvoicePayment(desc) && !(tx && looksLikeInvoicePayment(tx.description))) return setWarnInvoice('show');
    const card = credit ? data.cards.find((c) => c.id === cardId) : undefined;
    const base = { notes: notes.trim() || undefined, type, kind, description: desc.trim(), amountCents: cents, categoryId, paymentMethod: method, accountId: credit ? undefined : accountId || undefined, cardId: credit ? cardId : undefined, boletoLine: type === 'expense' && !credit ? boletoLine() : undefined };
    if (tx) {
      await saveTransaction({ ...tx, ...base, date, status: credit ? tx.status : paid ? 'paid' : 'pending', paidDate: paid ? tx.paidDate ?? date : undefined, dueDate: type === 'expense' && !credit ? (paid ? tx.dueDate : date) : tx.dueDate });
    } else if (kind === 'parcelada') {
      const n = Math.max(Math.round(Number(parcels) || 0), 2);
      await upsert('transactions', buildInstallments(base, cents, n, date, card));
    } else {
      const status = credit ? 'pending' : paid ? 'paid' : 'pending';
      let recurrenceId: string | undefined;
      if (repeat) {
        recurrenceId = uid('r_');
        await upsert('recurrences', { id: recurrenceId, ...base, dayOfMonth: Number(date.slice(8, 10)), startMonth: monthOf(date), active: true });
      }
      await saveTransaction({ id: uid('t_'), ...base, date, dueDate: type === 'expense' ? date : undefined, status, paidDate: status === 'paid' ? date : undefined, recurrenceId, recurrenceMonth: repeat ? monthOf(date) : undefined, createdAt: Date.now() });
      if (repeat) await rollDay();
    }
    toast(tx ? 'Movimentação atualizada' : 'Movimentação salva');
    onClose();
  };

  return (
    <Sheet title={tx ? 'Editar movimentação' : 'Nova movimentação'} onClose={onClose}>
      {!tx && <Seg value={type} onChange={changeType} options={[['expense', 'Despesa'], ['income', 'Receita']]} />}
      {!tx && type === 'expense' && isNative() && (
        <div className="two" style={{ marginBottom: 12 }}>
          <button className="btn ghost" disabled={scanning} onClick={scan}><ScanText size={18} /> {scanning ? 'Lendo…' : 'Foto do cupom'}</button>
          <button className="btn ghost" disabled={scanning} onClick={scanQr}><QrCode size={18} /> QR da nota</button>
        </div>
      )}
      {nfceUrl && <a className="btn ghost sm" href={nfceUrl} rel="noreferrer" style={{ marginBottom: 12 }}>Abrir a nota no navegador</a>}
      {scanNote && <div className="note" style={{ marginTop: -4, marginBottom: 10 }}>{scanNote}</div>}
      {batch && <div className="note" style={{ marginTop: 0, marginBottom: 10 }}>Veio de: {batch.fileName}{tx?.cardId && tx.dueDate ? ` · fatura que vence em ${formatDateBR(tx.dueDate)}` : ''}</div>}
      <Field label={kind === 'parcelada' && !tx ? 'Valor de cada parcela (R$)' : 'Valor (R$)'}><span className="bigamount"><MoneyInput name="valor" value={amount} onChange={setAmount} autoFocus={!tx} /></span></Field>
      <Field label="Descrição" hint={!catTouched && !tx ? 'A categoria é sugerida pela descrição; troque se quiser.' : undefined}><input name="descricao" value={desc} onChange={(e) => changeDesc(e.target.value)} placeholder={type === 'income' ? 'Ex.: Salário de novembro' : 'Ex.: Mercado da semana'} /></Field>
      <div className="two">
        <Field label="Tipo"><select value={kind} onChange={(e) => changeKind(e.target.value as TxKind)} disabled={!!tx?.installment}>{kinds.map((k) => (<option key={k} value={k}>{KIND_LABEL[k]}</option>))}</select></Field>
        <Field label={kind === 'parcelada' && !tx ? '1ª parcela em' : 'Data'}><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      </div>
      {type === 'expense' && !credit && kind !== 'parcelada' && (
        <Field label="Linha digitável do boleto (opcional)" hint={boletoMsg ?? 'Cole os números do boleto: o app preenche valor e vencimento.'}><input name="boleto" inputMode="numeric" value={boleto} onChange={(e) => readBoleto(e.target.value)} placeholder="47 ou 48 números" /></Field>
      )}
      {kind === 'parcelada' && !tx && <Field label="Número de parcelas"><input inputMode="numeric" value={parcels} onChange={(e) => setParcels(e.target.value.replace(/\D/g, ''))} /></Field>}
      <Field label="Categoria"><select value={categoryId} onChange={(e) => { setCatTouched(true); setCategoryId(e.target.value); }}>{cats.map((c) => (<option key={c.id} value={c.id}>{c.name}</option>))}</select></Field>
      <div className="two">
        <Field label="Forma de pagamento"><select value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>{Object.entries(PAYMENT_LABEL).filter(([k]) => type === 'expense' || k !== 'credito').map(([k, l]) => (<option key={k} value={k}>{l}</option>))}</select></Field>
        {credit ? (
          <Field label="Cartão"><select value={cardId} onChange={(e) => setCardId(e.target.value)}>{data.cards.length === 0 && <option value="">Nenhum cartão</option>}{data.cards.map((c) => (<option key={c.id} value={c.id}>{c.name}</option>))}</select></Field>
        ) : (
          <Field label="Conta"><select value={accountId} onChange={(e) => setAccountId(e.target.value)}>{data.accounts.map((a) => (<option key={a.id} value={a.id}>{a.name}</option>))}</select></Field>
        )}
      </div>
      {!credit && kind !== 'parcelada' && <SwitchRow title={type === 'income' ? 'Já recebi' : 'Já paguei'} sub="Desligado, fica como pendente e não altera o saldo" on={paid} onChange={setPaid} />}
      {credit && <div className="note">Compras no crédito entram na fatura e só saem do saldo quando ela é paga.</div>}
      {!tx && kind !== 'parcelada' && <SwitchRow title="Repetir todo mês" sub="Cria o lançamento automaticamente nos próximos meses" on={repeat} onChange={setRepeat} />}
      {warnInvoice === 'show' && (
        <div className="alert warn" role="alert" style={{ marginTop: 8 }}>
          <TriangleAlert size={20} />
          <div>
            <div className="t">Isso parece o pagamento da fatura</div>
            <div className="s">As compras do cartão já contam no mês da fatura. Lançar o pagamento como gasto conta o mesmo dinheiro duas vezes.</div>
            <div className="btnrow" style={{ marginTop: 8 }}>
              {onOpenBills && <button className="btn sm" onClick={() => { onClose(); onOpenBills(); }}>Ir para a fatura</button>}
              <button className="btn ghost sm" onClick={() => { setWarnInvoice('ok'); }}>Lançar mesmo assim</button>
            </div>
          </div>
        </div>
      )}
      {warnInvoice === 'ok' && <div className="hint" style={{ margin: '6px 0' }}>Toque em Salvar para lançar mesmo assim.</div>}
      {err && <div className="neg" role="alert" style={{ margin: '8px 0' }}>{err}</div>}
      <div className="btnrow"><button className="btn" onClick={save}>Salvar</button></div>
      {tx && (
        <div className="btnrow">
          {tx.status === 'pending' && !credit && <button className="btn ghost" onClick={async () => { await markPaid(tx); toast(tx.type === 'income' ? 'Marcado como recebido' : 'Marcado como pago'); onClose(); }}>{tx.type === 'income' ? 'Recebi' : 'Paguei'}</button>}
          <button className="btn danger" onClick={() => setDeleting(true)}>{fromBank(tx) ? 'Ignorar' : 'Excluir'}</button>
        </div>
      )}
      {deleting && tx && <DeleteSheet t={tx} onClose={() => setDeleting(false)} onDone={onClose} />}
    </Sheet>
  );
}

const TR_LABEL: Record<string, string> = { '': 'Transferência', propria: 'Entre contas suas', investimento: 'Investimento', cambio: 'Câmbio (dólar)' };

/** Filtros além do tipo: categoria, conta, cartão e origem do lançamento. */
function FiltersSheet({ value, onChange, onClose }: { value: Extra; onChange: (v: Extra) => void; onClose: () => void }) {
  const data = useStore((s) => s.data);
  const [v, setV] = useState(value);
  return (
    <Sheet title="Filtros" onClose={onClose}>
      <Field label="Categoria"><select value={v.categoryId} onChange={(e) => setV({ ...v, categoryId: e.target.value })}><option value="">Todas</option>{data.categories.map((c) => (<option key={c.id} value={c.id}>{c.name}{c.type === 'income' ? ' (receita)' : ''}</option>))}</select></Field>
      <Field label="Conta"><select value={v.accountId} onChange={(e) => setV({ ...v, accountId: e.target.value })}><option value="">Todas</option>{data.accounts.filter((a) => !a.archived).map((a) => (<option key={a.id} value={a.id}>{a.name}</option>))}</select></Field>
      {data.cards.length > 0 && <Field label="Cartão"><select value={v.cardId} onChange={(e) => setV({ ...v, cardId: e.target.value })}><option value="">Todos</option>{data.cards.map((c) => (<option key={c.id} value={c.id}>{c.name}</option>))}</select></Field>}
      <Field label="Período">
        <select value={v.period} onChange={(e) => setV({ ...v, period: e.target.value as Period })}>
          <option value="">O mês escolhido</option><option value="7">Últimos 7 dias</option><option value="30">Últimos 30 dias</option><option value="90">Últimos 90 dias</option><option value="custom">Escolher datas</option>
        </select>
      </Field>
      {v.period === 'custom' && (
        <div className="grid2">
          <Field label="De"><input type="date" value={v.from} onChange={(e) => setV({ ...v, from: e.target.value })} /></Field>
          <Field label="Até"><input type="date" value={v.to} onChange={(e) => setV({ ...v, to: e.target.value })} /></Field>
        </div>
      )}
      <Field label="Origem"><select value={v.origin} onChange={(e) => setV({ ...v, origin: e.target.value as Extra['origin'] })}><option value="">Todas</option><option value="import">Importados (extrato ou banco)</option><option value="manual">Lançados à mão</option></select></Field>
      <div className="btnrow">
        <button className="btn ghost" onClick={() => { onChange(NO_EXTRA); onClose(); }}>Limpar</button>
        <button className="btn" onClick={() => { onChange(v); onClose(); }}>Aplicar</button>
      </div>
    </Sheet>
  );
}

/** Detalhe de uma transferência (entre contas, investimento ou câmbio), com opção de desfazer. */
function MoveSheet({ t, onClose }: { t: Transfer; onClose: () => void }) {
  const data = useStore((s) => s.data);
  const accName = (id: string) => (!id ? 'fora do app' : data.accounts.find((a) => a.id === id)?.name ?? 'conta removida');
  const batch = t.importId ? data.imports.find((b) => b.id === t.importId) : undefined;
  return (
    <Sheet title={TR_LABEL[t.kind ?? ''] ?? 'Transferência'} onClose={onClose}>
      <div className="kv"><span>Valor</span><b className="num">{formatBRL(t.amountCents)}</b></div>
      <div className="kv"><span>Data</span><b>{formatDateBR(t.date)}</b></div>
      <div className="kv"><span>De</span><b>{accName(t.fromAccountId)}</b></div>
      <div className="kv"><span>Para</span><b>{accName(t.toAccountId)}</b></div>
      {t.note && <div className="kv"><span>Descrição</span><b>{t.note}</b></div>}
      {batch && <div className="kv"><span>Origem</span><b>{batch.fileName}</b></div>}
      <div className="note">Não conta como receita nem despesa: o dinheiro só mudou de lugar.</div>
      <div className="btnrow"><button className="btn danger" onClick={async () => { if (typeof window.confirm === 'function' && !window.confirm('Desfazer esta transferência? O saldo da conta volta ao que era.')) return; if (t.fitId) await ignoreTransfer(t); else await remove('transfers', t.id); toast(t.fitId ? 'Transferência ignorada (não volta na sincronização)' : 'Transferência desfeita'); onClose(); }}>{t.fitId ? 'Ignorar' : 'Desfazer'}</button></div>
      {t.fitId && <div className="hint">Veio do banco: fica em Ajustes → Conexão bancária → Ignorados, onde dá para restaurar.</div>}
    </Sheet>
  );
}

const FORECAST_KIND: Record<ForecastItemKind, string> = { lancado: 'lançado', recorrente: 'recorrente, ainda não lançado', divida: 'parcela de dívida cadastrada', dia_a_dia: 'média dos últimos meses' };

/**
 * "Previsto (não é dinheiro recebido)" nos meses futuros (1.29.3, parte 4): a mesma conta da Previsão de caixa do
 * Raio-X, com a lista do que compõe cada valor. Só leitura: nada é gravado, nenhum lançamento é criado e nada entra
 * em Receitas ou Despesas.
 */
function ForecastArea({ ym }: { ym: string }) {
  const data = useStore((s) => s.data);
  const today = useStore((s) => s.today);
  const mode = useStore((s) => s.settings.cardMonth);
  const [open, setOpen] = useState(false);
  const f = useMemo(() => forecastMonth(data, today, ym), [data, today, ym, mode]);
  const rows = useMemo(() => (f ? forecastRows(f.items, data.cards) : []), [f, data.cards]);
  if (ym <= monthOf(today)) return null;
  const title = 'Previsto (não é dinheiro recebido)';
  if (!f) return <div className="hint" style={{ margin: '-4px 4px 10px' }}>O previsto vai até {FORECAST_MAX_MONTHS - 1} meses à frente, como na Previsão de caixa do Raio-X.</div>;
  if (data.accounts.length === 0) return <section className="card" aria-label={title}><h2>{title}</h2><div className="hint">Cadastre suas contas com o saldo de hoje (Ajustes → Contas) para ver o previsto.</div></section>;
  const out = f.fixedCents + f.debtCents + f.variableCents;
  const parts = [f.fixedCents ? `contas e recorrentes ${formatBRL(f.fixedCents)}` : '', f.debtCents ? `dívidas ${formatBRL(f.debtCents)}` : '', f.variableCents ? `dia a dia ${formatBRL(f.variableCents)}` : ''].filter(Boolean);
  return (
    <section className="card forecast" aria-label={title}>
      <div className="cardhead"><div><h2>{title}</h2><div className="hint">Só leitura. Não entra em Receitas e Despesas acima.</div></div></div>
      <div className="kv"><span>Entra (previsto)</span><b className="num">{formatBRL(f.incomeCents)}</b></div>
      <div className="kv"><span>Sai (previsto){parts.length ? <><br /><span className="hint">{parts.join(' · ')}</span></> : null}</span><b className="num">{formatBRL(out)}</b></div>
      <div className="kv"><span>Saldo previsto no fim do mês</span><b className={'num ' + (f.endBalanceCents < 0 ? 'neg' : '')}>{formatBRL(f.endBalanceCents)}</b></div>
      {rows.length > 0 && <div className="btnrow"><button className="btn ghost sm" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? 'Esconder a lista' : `Ver o que compõe (${rows.length})`}</button></div>}
      {open && (
        <div className="group" style={{ marginTop: 8 }}>
          {rows.map((r) => (
            <div className="row" key={r.key}>
              <div className="mid"><div className="t">{r.label}</div><div className="s" style={{ whiteSpace: 'normal' }}>{r.date ? `${r.type === 'income' ? '' : 'vence '}${formatDayMonth(r.date)} · ` : ''}{FORECAST_KIND[r.kind]}{r.count > 1 ? ` · ${r.count} compras` : ''}</div></div>
              <div className="end"><div className="num mut">{r.type === 'income' ? '+' : '−'}{formatBRL(r.amountCents)}</div><span className="badge">previsto</span></div>
            </div>
          ))}
        </div>
      )}
      <Note>Mesma conta da Previsão de caixa do Raio-X: parte do saldo de hoje ({formatBRL(f.startCents)}) e soma mês a mês o que falta receber e pagar, as recorrentes, as parcelas de dívidas e o gasto do dia a dia estimado. Nada aqui é gravado nem é dinheiro recebido.</Note>
    </section>
  );
}

/** Detalhe de uma movimentação em tela própria: valor grande, todos os dados, histórico parecido e ações. */
function TxDetail({ id, onClose, onEdit, onOpen }: { id: string; onClose: () => void; onEdit: (t: Transaction) => void; onOpen: (t: Transaction) => void }) {
  const data = useStore((s) => s.data);
  const today = useStore((s) => s.today);
  const t = data.transactions.find((x) => x.id === id);
  const [deleting, setDeleting] = useState(false);
  if (!t) return null;
  const c = data.categories.find((x) => x.id === t.categoryId);
  const ctx = txContext(data, t);
  const acc = t.accountId ? data.accounts.find((a) => a.id === t.accountId)?.name : undefined;
  const card = t.cardId ? data.cards.find((x) => x.id === t.cardId)?.name : undefined;
  const batch = t.importId ? data.imports.find((b) => b.id === t.importId) : undefined;
  const late = t.type === 'expense' && t.status === 'pending' && effectiveDue(t) < today;
  const status = t.status === 'paid' ? (t.type === 'income' ? 'Recebido' : 'Pago') : late ? 'Atrasado' : t.type === 'income' ? 'A receber' : 'A pagar';
  return (
    <Full title="Movimentação" onBack={onClose} action={<button className="link" onClick={() => onEdit(t)}>Editar</button>}>
      <div className="txhead">
        {t.categoryId === 'assinaturas' || t.kind === 'assinatura' ? <BrandMark name={t.description} size={56} /> : <span className={'txic ' + (t.type === 'income' ? 'in' : 'out')} aria-hidden><Ico name={c?.icon ?? 'Circle'} size={26} /></span>}
        <div className="txdesc">{t.description}</div>
        <div className={'bigamount num ' + (t.type === 'income' ? 'pos' : '')}>{t.type === 'income' ? '+' : '−'}{formatBRL(t.amountCents)}</div>
        <span className={'badge ' + (t.status === 'paid' ? 'good' : late ? 'bad' : 'warn')}>{status}</span>
      </div>
      <div className="group">
        <div className="kv"><span>Categoria</span><b>{c?.name ?? '—'}</b></div>
        <div className="kv"><span>Data</span><b>{weekdayShort(t.date)}, {formatDateBR(t.date)}</b></div>
        {t.dueDate && t.dueDate !== t.date && <div className="kv"><span>Vencimento</span><b>{formatDateBR(t.dueDate)}</b></div>}
        {t.paidDate && t.status === 'paid' && t.paidDate !== t.date && <div className="kv"><span>{t.type === 'income' ? 'Recebido em' : 'Pago em'}</span><b>{formatDateBR(t.paidDate)}</b></div>}
        <div className="kv"><span>Forma</span><b>{PAYMENT_LABEL[t.paymentMethod]}</b></div>
        {t.cardId ? <div className="kv"><span>Cartão</span><b>{card ?? 'cartão não encontrado'}{t.dueDate ? ` · fatura ${monthShort(costMonth(t))}` : ''}</b></div> : acc && <div className="kv"><span>Conta</span><b>{acc}</b></div>}
        <div className="kv"><span>Tipo</span><b>{KIND_LABEL[t.kind]}</b></div>
        {t.installment && <div className="kv"><span>Parcela</span><b>{t.installment.number} de {t.installment.total}</b></div>}
        {t.recurrenceId && <div className="kv"><span>Repete</span><b>todo mês</b></div>}
        <div className="kv"><span>Origem</span><b>{batch ? batch.fileName : t.source === 'import' ? 'Banco' : t.source === 'salary' ? 'Salário' : t.source === 'dividend' ? 'Provento' : 'Lançado à mão'}</b></div>
        {t.boletoLine && <div className="kv"><span>Boleto</span><b className="num" style={{ fontSize: 12 }}>{formatBoletoLine(t.boletoLine)}</b></div>}
        {t.notes && <div className="kv"><span>Observação</span><b>{t.notes}</b></div>}
      </div>
      <div className="hint" style={{ margin: '0 4px 12px' }}>{c?.name ?? 'Esta categoria'} em {monthShort(monthOf(t.date))}: <span className="num">{formatBRL(ctx.categoryMonthCents)}</span> em {ctx.categoryMonthCount} {ctx.categoryMonthCount === 1 ? 'lançamento' : 'lançamentos'}.</div>
      {ctx.similar.length > 0 && (
        <>
          <div className="ghead"><h2>Outras vezes</h2></div>
          <div className="group">
            {ctx.similar.map((s) => (
              <button className="row" key={s.id} onClick={() => onOpen(s)}>
                <div className="mid"><div className="t">{formatDateBR(s.date)}</div><div className="s">{PAYMENT_LABEL[s.paymentMethod]}</div></div>
                <div className="end"><div className={'num ' + (s.type === 'income' ? 'pos' : '')}>{formatBRL(s.amountCents)}</div></div>
              </button>
            ))}
          </div>
        </>
      )}
      <ThirteenthTxActions tx={t} />
      <div className="btnrow">
        {t.status === 'pending' && !t.cardId && <button className="btn" onClick={async () => { await markPaid(t); toast(t.type === 'income' ? 'Marcado como recebido' : 'Marcado como pago'); }}>{t.type === 'income' ? 'Recebi' : 'Paguei'}</button>}
        <button className="btn ghost" onClick={() => onEdit(t)}>Editar</button>
        <button className="btn danger" onClick={() => setDeleting(true)}>{fromBank(t) ? 'Ignorar' : 'Excluir'}</button>
      </div>
      {deleting && <DeleteSheet t={t} onClose={() => setDeleting(false)} onDone={onClose} />}
    </Full>
  );
}

/** Lançamentos de uma categoria (ou grupo) no período, com troca de categoria em lote e regra aprendida. */
function CategoryView({ title, ids, months, onClose }: { title: string; ids: string[]; months: string[]; onClose: () => void }) {
  const data = useStore((s) => s.data);
  const rules = useStore((s) => s.settings.importRules);
  const list = useMemo(() => categoryTxs(data, ids, months), [data, ids, months]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState('');
  const [learn, setLearn] = useState(true);
  const [detail, setDetail] = useState<Transaction | null>(null);
  const [editing, setEditing] = useState<Transaction | null>(null);
  const total = list.reduce((s, t) => s + t.amountCents, 0);
  const expenseCats = data.categories.filter((c) => c.type === 'expense');
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const apply = async () => {
    const chosen = list.filter((t) => sel.has(t.id));
    if (!chosen.length || !target) return;
    const r = recategorize(chosen, target, rules ?? [], learn);
    if (r.txs.length) await upsert('transactions', r.txs);
    if (learn) await updateSettings({ importRules: r.rules });
    toast(`${chosen.length} ${chosen.length === 1 ? 'lançamento foi' : 'lançamentos foram'} para ${expenseCats.find((c) => c.id === target)?.name ?? 'a categoria'}`);
    setSel(new Set());
  };
  const period = months.length === 1 ? monthShort(months[0]) : `${monthShort(months[0])} a ${monthShort(months[months.length - 1])}`;
  return (
    <Full title={title} onBack={onClose}>
      <div className="txhead" style={{ paddingTop: 0 }}>
        <div className="txdesc">{period} · {list.length} {list.length === 1 ? 'lançamento' : 'lançamentos'}</div>
        <div className="bigamount num">{formatBRL(total)}</div>
      </div>
      {list.length === 0 ? <Empty title="Nada aqui" text="Sem despesas nesta categoria no período." /> : (
        <>
          <div className="selbar">
            <button className="link" onClick={() => setSel(sel.size === list.length ? new Set() : new Set(list.map((t) => t.id)))}>{sel.size === list.length ? 'Desmarcar todos' : 'Marcar todos'}</button>
            <span className="mut">{sel.size ? `${sel.size} marcados` : 'Marque para trocar de categoria'}</span>
          </div>
          <div className="group">
            {list.map((t) => (
              <div className="row selrow" key={t.id}>
                <label className="check"><input type="checkbox" checked={sel.has(t.id)} onChange={() => toggle(t.id)} aria-label={`Marcar ${t.description}`} /></label>
                <button className="selmain" onClick={() => setDetail(t)}>
                  <div className="mid"><div className="t">{parcelOf(t.description)?.base ?? t.description}</div><div className="s">{(() => { const p = t.installment ?? (parcelOf(t.description) ? { number: parcelOf(t.description)!.n, total: parcelOf(t.description)!.m } : null); return p && p.total > 1 ? <span className="xbadge">{p.number}/{p.total}</span> : null; })()}{formatDateBR(t.date)} · {data.categories.find((c) => c.id === t.categoryId)?.name ?? '—'}</div></div>
                  <div className="end"><div className="num">−{formatBRL(t.amountCents)}</div></div>
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      {sel.size > 0 && (
        <div className="movebar">
          <label className="field" style={{ margin: 0 }}><span>Mover {sel.size} para</span>
            <select value={target} onChange={(e) => setTarget(e.target.value)}><option value="">Escolha a categoria</option>{expenseCats.map((c) => (<option key={c.id} value={c.id}>{c.name}</option>))}</select>
          </label>
          <SwitchRow title="Lembrar para os próximos" sub="Descrições parecidas já entram nessa categoria" on={learn} onChange={setLearn} />
          <button className="btn" disabled={!target} onClick={() => void apply()}>Mover</button>
        </div>
      )}
      {detail && <TxDetail id={detail.id} onClose={() => setDetail(null)} onEdit={(t) => { setDetail(null); setEditing(t); }} onOpen={setDetail} />}
      {editing && <TxForm tx={editing} onClose={() => setEditing(null)} />}
    </Full>
  );
}

/** Na aba Recorrentes: assinaturas do mês e parcelamentos em andamento (vindos do banco ou lançados). */
function RecurringExtras() {
  const data = useStore((s) => s.data);
  const today = useStore((s) => s.today);
  const subs = useMemo(() => monthSubscriptions(data, today), [data, today]);
  const plans = useMemo(() => installmentPlans(data, today), [data, today]);
  const plansLeft = plans.reduce((s, p) => s + p.leftCents, 0);
  return (
    <>
      <div className="ghead"><h2>Assinaturas do mês</h2>{subs.items.length > 0 && <span className="num ghead-total">{formatBRL(subs.totalCents)}</span>}</div>
      {subs.items.length === 0 ? <div className="hint" style={{ margin: '0 4px 12px' }}>Nenhuma assinatura neste mês. Lançamentos na categoria Assinaturas e cobranças que se repetem todo mês aparecem aqui.</div> : (
        <div className="group">
          {subs.items.map((s) => (
            <div className="row" key={s.key}>
              <BrandMark name={s.name} />
              <div className="mid"><div className="t">{s.name}</div><div className="s">{formatDayMonth(s.date)} · {s.paid ? 'pago' : 'a pagar'}</div></div>
              <div className="end"><div className="num">{formatBRL(s.cents)}</div></div>
            </div>
          ))}
        </div>
      )}
      <div className="ghead"><h2>Parcelamentos em andamento</h2>{plans.length > 0 && <span className="num ghead-total">{formatBRL(plansLeft)}</span>}</div>
      {plans.length === 0 ? <div className="hint" style={{ margin: '0 4px 12px' }}>Nenhuma compra parcelada em andamento.</div> : (
        <div className="group">
          {plans.map((p) => (
            <div className="row" key={p.groupId}>
              <div className="ic"><span className="xbadge" style={{ margin: 0 }}>{p.total}x</span></div>
              <div className="mid"><div className="t">{p.name}</div><div className="s">{p.paid} de {p.total} pagas · faltam {p.left}{p.lastDue ? ` · até ${monthShort(monthOf(p.lastDue))}/${p.lastDue.slice(2, 4)}` : ''}</div><Progress pct={(p.paid / p.total) * 100} /></div>
              <div className="end"><div className="num">{formatBRL(p.perCents)}</div><div className="s">por mês</div></div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * Faturas em Movimentações (Etapa 1a): só a fatura em destaque de cada cartão (vencida, fechada, aberta ou a
 * próxima) e "Ver todas as faturas". Pagar fica na tela da fatura, com confirmação. Avisos de revisão no topo.
 */
function InvoiceStrip({ onOpenBills }: { onOpenBills: () => void }) {
  const data = useStore((s) => s.data);
  const today = useStore((s) => s.today);
  const kept = useStore((s) => s.settings.analysis.keptInvoicePayments);
  useStore((s) => s.bank);
  const [open, setOpen] = useState<{ cardId: string; dueDate?: string } | null>(null);
  const [review, setReview] = useState<'suspects' | 'prepaid' | null>(null);
  const synced = syncedCardIds();
  const rows = data.cards.map((card) => {
    const bills = cardBills(data, card.id, today, bankBillsFor(card.id));
    return { card, count: bills.length, featured: featuredBill(bills) };
  }).filter((r) => r.count > 0);
  const total = rows.reduce((s, r) => s + r.count, 0);
  const prepaid = prepaidFutureBills(data, today);
  const suspects = invoicePaymentSuspects(data, kept ?? []);
  if (!data.cards.length) return null;
  return (
    <>
      {suspects.length > 0 && (
        <button className="alert warn" onClick={() => setReview('suspects')}>
          <TriangleAlert size={20} />
          <div><div className="t">{suspects.length === 1 ? '1 lançamento parece' : `${suspects.length} lançamentos parecem`} pagamento de fatura</div><div className="s">Pode estar contando o mesmo dinheiro duas vezes. Toque para revisar.</div></div>
        </button>
      )}
      {prepaid.length > 0 && (
        <button className="alert warn" onClick={() => setReview('prepaid')}>
          <TriangleAlert size={20} />
          <div><div className="t">{prepaid.length === 1 ? '1 fatura que ainda não venceu está' : `${prepaid.length} faturas que ainda não venceram estão`} marcada{prepaid.length === 1 ? '' : 's'} como paga{prepaid.length === 1 ? '' : 's'}</div><div className="s">Pode ter sido um toque em Pagar antes da hora. Toque para revisar.</div></div>
        </button>
      )}
      <div className="group">
        {rows.map(({ card, featured }) => featured && (
          <button className="row" key={card.id} onClick={() => setOpen({ cardId: card.id, dueDate: featured.dueDate })}>
            <div className="ic"><CreditCard size={18} /></div>
            <div className="mid"><div className="t">Fatura {card.name}</div><div className="s">Vence {formatDateBR(featured.dueDate)}{synced.has(card.id) && featured.status !== 'vencida' ? ' · paga pelo banco' : canPayInvoice(featured.status) ? ' · disponível para pagar' : ''}</div></div>
            <div className="end"><div className="num">{formatBRL(featured.totalCents)}</div><span className={'badge ' + (featured.status === 'vencida' ? 'bad' : featured.status === 'fechada' ? 'warn' : featured.status === 'paga' ? 'good' : '')}>{INVOICE_STATUS_LABEL[featured.status]}</span></div>
          </button>
        ))}
        <button className="row link" onClick={() => (rows.length === 1 ? setOpen({ cardId: rows[0].card.id }) : onOpenBills())}><div className="ic"><CreditCard size={18} /></div><div className="mid"><div className="t">Ver todas as faturas</div><div className="s">{total} {total === 1 ? 'fatura' : 'faturas'}, mês a mês, como no banco</div></div><ChevronRight size={18} /></button>
      </div>
      {open && <CardBills cardId={open.cardId} dueDate={open.dueDate} onClose={() => setOpen(null)} />}
      {review === 'suspects' && <SuspectsSheet list={suspects} onClose={() => setReview(null)} />}
      {review === 'prepaid' && <PrepaidSheet list={prepaid} onClose={() => setReview(null)} />}
    </>
  );
}

/** F2: lançamentos que parecem pagamento de fatura. Você decide: excluir (com cópia de segurança) ou manter. */
function SuspectsSheet({ list, onClose }: { list: Transaction[]; onClose: () => void }) {
  const data = useStore((s) => s.data);
  const [busy, setBusy] = useState(false);
  const where = (t: Transaction) => (t.cardId ? data.cards.find((c) => c.id === t.cardId)?.name ?? 'cartão' : data.accounts.find((a) => a.id === t.accountId)?.name ?? '—');
  return (
    <Sheet title="Parece pagamento de fatura" onClose={onClose}>
      <div className="note">As compras do cartão já contam no mês da fatura. Um lançamento que representa o pagamento da fatura soma o mesmo dinheiro de novo. Nada muda sem você escolher.</div>
      {list.map((t) => (
        <div className="docitem" key={t.id} style={{ marginBottom: 8 }}>
          <div className="t">{t.description}</div>
          <div className="kv"><span>Valor</span><b className="num">{formatBRL(t.amountCents)}</b></div>
          <div className="kv"><span>Data · onde</span><b>{formatDateBR(t.date)} · {where(t)}</b></div>
          <div className="btnrow">
            <button className="btn danger sm" disabled={busy} onClick={async () => { setBusy(true); await deleteWithScope(t, 'one', { backup: true }); setBusy(false); toast('Excluído (cópia de segurança guardada)'); }}>Excluir</button>
            <button className="btn ghost sm" disabled={busy} onClick={async () => { await keepInvoicePayment(t.id); toast('Mantido'); }}>Manter</button>
          </div>
        </div>
      ))}
      {list.length === 0 && <div className="hint">Tudo revisado.</div>}
    </Sheet>
  );
}

/** F1: faturas que ainda não venceram mas estão como pagas. Desfazer (volta o saldo) ou manter. */
function PrepaidSheet({ list, onClose }: { list: { cardId: string; dueDate: string; cents: number; count: number }[]; onClose: () => void }) {
  const data = useStore((s) => s.data);
  const [busy, setBusy] = useState(false);
  return (
    <Sheet title="Faturas pagas antes do vencimento" onClose={onClose}>
      <div className="note">Estas faturas ainda não venceram e estão marcadas como pagas, então o valor já saiu do saldo. Se foi um toque em Pagar por engano, desfaça. Nada muda sem você escolher.</div>
      {list.map((b) => (
        <div className="docitem" key={b.cardId + b.dueDate} style={{ marginBottom: 8 }}>
          <div className="t">Fatura {data.cards.find((c) => c.id === b.cardId)?.name ?? ''}</div>
          <div className="kv"><span>Vence</span><b>{formatDateBR(b.dueDate)}</b></div>
          <div className="kv"><span>Marcado como pago</span><b className="num">{formatBRL(b.cents)} · {b.count} {b.count === 1 ? 'compra' : 'compras'}</b></div>
          <div className="btnrow">
            <button className="btn sm" disabled={busy} onClick={async () => { setBusy(true); const err = await undoInvoicePayment(b.cardId, b.dueDate); setBusy(false); toast(err ?? 'Pagamento desfeito (cópia de segurança guardada)', err ? 'err' : 'ok'); }}>Desfazer pagamento</button>
            <button className="btn ghost sm" disabled={busy} onClick={async () => { await keepPrepaidBill(b.cardId, b.dueDate); toast('Mantida como paga'); }}>Está certo, manter</button>
          </div>
        </div>
      ))}
      {list.length === 0 && <div className="hint">Tudo revisado.</div>}
    </Sheet>
  );
}

/**
 * F4: excluir com escolha. Parcela: só esta, esta e as próximas, todas. Recorrente: só este mês ou encerrar.
 * Do banco: "Ignorar" (não volta na sincronização). Cópia de segurança antes de mexer em mais de um.
 */
function DeleteSheet({ t, onClose, onDone }: { t: Transaction; onClose: () => void; onDone: () => void }) {
  const data = useStore((s) => s.data);
  const scopes = deleteScopes(t, data);
  const [scope, setScope] = useState<DeleteScope>(scopes[0]);
  const [busy, setBusy] = useState(false);
  const label: Record<DeleteScope, string> = { one: t.installment && t.installment.total > 1 ? 'Só esta parcela' : t.recurrenceId ? 'Só este mês' : 'Este lançamento', next: 'Esta e as próximas', all: 'Todas as parcelas', end: 'Encerrar daqui em diante' };
  const plan = deletionPlan(t, scope, data, '');
  const bank = plan.ignore.length > 0;
  const run = async () => {
    setBusy(true);
    const n = await deleteWithScope(t, scope);
    setBusy(false);
    toast(bank ? `${n} ${n === 1 ? 'lançamento ignorado' : 'lançamentos ignorados'}` : `${n} ${n === 1 ? 'lançamento excluído' : 'lançamentos excluídos'}`);
    onClose();
    onDone();
  };
  return (
    <Sheet title={bank ? 'Ignorar lançamento' : 'Excluir'} onClose={onClose}>
      {scopes.length > 1 && (
        <div className="choices" role="radiogroup" aria-label="O que excluir">
          {scopes.map((s) => {
            const p = deletionPlan(t, s, data, '');
            return (
              <button key={s} role="radio" aria-checked={scope === s} className={'choice' + (scope === s ? ' on' : '')} onClick={() => setScope(s)}>
                <b>{label[s]}</b><span className="num">{p.count} {p.count === 1 ? 'lançamento' : 'lançamentos'} · {formatBRL(p.totalCents)}</span>
              </button>
            );
          })}
        </div>
      )}
      {scopes.length === 1 && <div className="kv"><span>{t.description}</span><b className="num">{formatBRL(t.amountCents)}</b></div>}
      {scope === 'end' && <div className="note">A recorrência para de criar lançamentos a partir deste mês. Os já pagos ficam no histórico.</div>}
      {bank && <div className="note">Veio do banco: sai das suas contas e fica em Ajustes → Conexão bancária → Ignorados, para não voltar na sincronização. Dá para restaurar lá.</div>}
      {plan.needsBackup && <div className="hint">Antes, o app guarda uma cópia de segurança (Ajustes → Cópias de segurança).</div>}
      <div className="btnrow"><button className="btn ghost" onClick={onClose}>Cancelar</button><button className="btn danger" disabled={busy} onClick={() => void run()}>{bank ? 'Ignorar' : 'Excluir'}{plan.count > 1 ? ` ${plan.count}` : ''}</button></div>
    </Sheet>
  );
}

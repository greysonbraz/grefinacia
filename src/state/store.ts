import { dueForCardPurchase, repairCardInstallments } from '../domain/installments';
import { autoPayDue, canPayInvoice, cardBills, undoablePayments } from '../domain/bills';
import { reviewableIds, undoneBillChecks } from '../domain/billReview';
import { deletionPlan, ignoredEntry, type DeleteScope } from '../domain/deletion';
import { planCardMerge } from '../domain/cardmerge';
import { useSyncExternalStore } from 'react';
import type { AppData, Cents, CollectionName, CryptoOperation, ImportBatch, DividendEvent, HistoryPoint, MarketHistory, Operation, Settings, Transaction, Transfer, ISODate, Goal, IgnoredBankItem, SalaryLink, SalaryVariant, ThirteenthMark, BillReviewEntry, BankBillPayment } from '../lib/types';
import { DATA_KEYS, DEFAULT_SETTINGS, emptyData } from '../lib/defaults';
import { todayISO, monthOf, nowISOTime, makeDate } from '../lib/dates';
import { uid } from '../lib/ids';
import * as db from '../db/db';
import { materializeRecurrences, setCardMonthMode, transactionFromRecurrence } from '../domain/ledger';
import { learnableVariant, linkedMonths, reconcileSalary, salaryKey, thirteenthBlock, thirteenthIds, type SalaryCandidate, type SalaryQuestion } from '../domain/salary';
import { notify } from '../services/haptics';
import { makeSnapshot } from '../domain/networth';
import { evaluateAlerts, planNotifications, salaryReceivedAlert, type ImmediateAlert } from '../domain/notifications';
import { cancelEvent, dividendRows, mergeEvents, reactivateEvent } from '../domain/dividends';
import { findReceiptFor, matchReceipts } from '../domain/passiveIncome';
import { computePositions, operationsAreValid, quantityAt } from '../domain/portfolio';
import { goalProgress } from '../domain/goals';
import { fetchDividends, fetchQuotes, resolveDividendProvider, type FetchError } from '../services/quotes';
import { isNative } from '../services/platform';
import { forgetPluggyKey, getItem, listAccounts, listBills, listInvestments, listTransactions, pluggyApiKey, type PluggyAccount } from '../services/pluggy';
import { mergeInvestments } from '../domain/bankInvest';
import { accountBillPayments, applyBankCategories, autoSelect, localDay, mergeBillPayments, neutralKind, pixOnCreditPairs, newAccountFor, newCardFor, syncFrom, targetFor, toStatement } from '../domain/bankSync';
import { buildPreview, buildTransactions, makeBatch } from '../domain/importer';
import { ensureChannels, fireNow, syncScheduled } from '../services/notify';
import { syncRunnerConfig } from '../services/background';
import { setPrivacyScreen } from '../services/security';
import { clearSecrets, extractSecrets, hydrateSecrets, settingsForDb } from '../services/secrets';
import { formatBRL } from '../lib/money';
import { historyId, localDate, mergePoints } from '../domain/market';
import { fetchB3History, fetchBcbSeries, fetchCryptoHistory, fetchCryptoQuotes, fetchIbovespa, fetchUsQuotes, type IndexName } from '../services/market';
import { brapiQuota, initUsage, type Usage } from '../services/usage';
import { addDays, addMonths } from '../lib/dates';

export interface State {
  ready: boolean;
  data: AppData;
  settings: Settings;
  today: ISODate;
  locked: boolean;
  toast: { id: number; text: string; tone: 'ok' | 'err' } | null;
  /** Saúde da fonte de proventos neste aparelho (não sincroniza). */
  divHealth: DivHealth;
  /** Conexão bancária neste aparelho (não sincroniza): contas vistas na Pluggy, situação e última busca. */
  bank: BankState;
}

export interface BankState {
  lastAttempt?: string;
  lastOkAt?: string;
  error?: string;
  items: Record<string, { name: string; status: string; consentExpiresAt?: string; lastUpdatedAt?: string; error?: string }>;
  accounts: (PluggyAccount & { bankName: string })[];
  lastSyncByAccount: Record<string, string>;
  /** Resumo da última sincronização, por conta (para mostrar o que veio e por que algo ficou de fora). */
  report?: SyncReport[];
  /** Faturas informadas pelo banco, por conta de cartão da Pluggy (para conferir com o app). */
  bills?: Record<string, { id: string; dueDate: ISODate; closingDate?: ISODate; totalCents: Cents }[]>;
  /** Investimentos: quantos vieram de cada banco na última sincronização, ou o erro. */
  investReport?: { bank: string; count: number; foreign: number; error?: string }[];
}
const BANK_META = 'bankState';
/** Sincronização bancária automática: no máximo a cada 12 h (o Meu Pluggy atualiza a cada 24 h). */
export const AUTO_BANK_HOURS = 12;

export interface DivHealth {
  lastAttempt?: string; // última busca (automática ou pelo botão)
  lastOkAt?: string; // última busca em que a fonte respondeu
  downSince?: string; // desde quando a fonte não responde (nenhum ativo veio)
  lastError?: string;
}
const DIV_HEALTH_META = 'divHealth';
/** Busca automática de proventos: no máximo a cada 20 h, só no app Android (no navegador os sites recusam). */
export const AUTO_DIVIDEND_HOURS = 20;

let state: State = { ready: false, data: emptyData(), settings: DEFAULT_SETTINGS, today: todayISO(), locked: false, toast: null, divHealth: {}, bank: { items: {}, accounts: [], lastSyncByAccount: {} } };
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  if (patch.settings) {
    setCardMonthMode(patch.settings.cardMonth);
    if (typeof document !== 'undefined') document.documentElement.dataset.hide = patch.settings.hideValues ? '1' : '0';
  }
  listeners.forEach((l) => l());
};
export const getState = () => state;
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => sel(state));
}

export function toast(text: string, tone: 'ok' | 'err' = 'ok') {
  notify(tone);
  const id = Date.now();
  set({ toast: { id, text, tone } });
  setTimeout(() => state.toast?.id === id && set({ toast: null }), 3200);
}

export function applyTheme(theme: Settings['theme']) {
  const t = theme === 'system' ? (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : theme;
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', t === 'dark' ? '#0b0f17' : '#f3f5f9');
}

// ---------- pendências de sincronização ----------
import { dirtyKey, emptySyncState, SYNCED, type SyncState } from '../services/sync';
import { secureRemove } from '../services/secrets';
import { withoutSecrets } from '../lib/secretFields';

const SYNC_META = 'sync';
/** Sobe quando entra coleção nova em SYNCED. 2: cripto (Etapa 7). 3: importações de extratos (Etapa 9). */
export const SYNC_COLLECTIONS_VERSION = 3;
const SYNC_COLLECTIONS_META = 'syncCollections';
let sync: SyncState = emptySyncState();
let onLocalChange: (() => void) | null = null;
/** A nuvem se inscreve aqui para sincronizar pouco depois de cada mudança. */
export const setLocalChangeListener = (fn: (() => void) | null) => void (onLocalChange = fn);
export const getSyncState = (): SyncState => sync;
/** Guarda o resultado de uma sincronização sem perder o que mudou no aparelho enquanto ela rodava. */
export async function saveSyncState(next: SyncState, startedWith: SyncState): Promise<void> {
  const dirty = { ...next.dirty };
  for (const [k, t] of Object.entries(sync.dirty)) if (startedWith.dirty[k] !== t) dirty[k] = t;
  sync = { cursor: next.cursor, dirty };
  await db.setMeta(SYNC_META, sync);
}
async function markDirty(collection: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const now = Date.now();
  const dirty = { ...sync.dirty };
  for (const id of ids) dirty[dirtyKey(collection, id)] = now;
  sync = { ...sync, dirty };
  await db.setMeta(SYNC_META, sync);
  onLocalChange?.();
}
/** Marca tudo o que existe no aparelho como pendente (primeira sincronização ou depois de restaurar um backup). */
export async function markAllDirty(alsoRemoved: { collection: string; id: string }[] = [], at = Date.now()): Promise<void> {
  const dirty = { ...sync.dirty };
  for (const name of DATA_KEYS) if (SYNCED.has(name)) for (const item of state.data[name] as { id: string }[]) dirty[dirtyKey(name, item.id)] ??= at;
  dirty[dirtyKey('meta', 'settings')] ??= at;
  for (const r of alsoRemoved) dirty[dirtyKey(r.collection, r.id)] = Date.now();
  sync = { ...sync, dirty };
  await db.setMeta(SYNC_META, sync);
}
/** Valor de um registro como ele viaja para a nuvem. */
export function syncValue(collection: string, id: string): unknown | undefined {
  if (collection === 'meta') {
    if (id !== 'settings') return undefined;
    const { security: _s, ...rest } = withoutSecrets(state.settings);
    void _s;
    return rest;
  }
  return (state.data[collection as CollectionName] as { id: string }[] | undefined)?.find((x) => x.id === id);
}
/** Grava o que veio da nuvem, sem marcar como pendente. */
export async function applyRemote(upserts: { collection: string; id: string; value: unknown }[], deletes: { collection: string; id: string }[]): Promise<void> {
  const data = { ...state.data };
  for (const name of DATA_KEYS) {
    const ups = upserts.filter((u) => u.collection === name).map((u) => u.value as { id: string });
    const dels = new Set(deletes.filter((d) => d.collection === name).map((d) => d.id));
    if (ups.length === 0 && dels.size === 0) continue;
    const ids = new Set(ups.map((u) => u.id));
    (data[name] as { id: string }[]) = [...(state.data[name] as { id: string }[]).filter((x) => !ids.has(x.id) && !dels.has(x.id)), ...ups];
    await db.putItems(name, ups);
    await db.deleteItems(name, [...dels]);
  }
  let settings = state.settings;
  const remoteSettings = upserts.find((u) => u.collection === 'meta' && u.id === 'settings')?.value as Partial<Settings> | undefined;
  if (remoteSettings) {
    const merged = db.mergeSettings(remoteSettings);
    // o PIN e os segredos são de cada aparelho
    settings = { ...merged, security: state.settings.security, onboarded: true, api: { ...merged.api, brapiToken: state.settings.api.brapiToken }, ai: { ...merged.ai, apiKey: state.settings.ai.apiKey }, bank: { ...merged.bank, clientId: state.settings.bank.clientId, clientSecret: state.settings.bank.clientSecret } };
    await db.saveSettings(await settingsForDb(settings));
    applyTheme(settings.theme);
  }
  set({ data, settings });
  scheduleAfterChange();
}

// ---------- persistência genérica ----------
export async function upsert<K extends CollectionName>(name: K, items: AppData[K][number] | AppData[K][number][]): Promise<void> {
  const list = (Array.isArray(items) ? items : [items]) as { id: string }[];
  if (list.length === 0) return;
  const ids = new Set(list.map((i) => i.id));
  const merged = [...(state.data[name] as { id: string }[]).filter((x) => !ids.has(x.id)), ...list];
  set({ data: { ...state.data, [name]: merged } });
  await db.putItems(name, list);
  await markDirty(name, list.map((i) => i.id));
  scheduleAfterChange();
}
export async function remove(name: CollectionName, ids: string | string[]): Promise<void> {
  const list = Array.isArray(ids) ? ids : [ids];
  const s = new Set(list);
  set({ data: { ...state.data, [name]: (state.data[name] as { id: string }[]).filter((x) => !s.has(x.id)) } });
  await db.deleteItems(name, list);
  await markDirty(name, list);
  scheduleAfterChange();
}
export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  const settings = { ...state.settings, ...patch };
  set({ settings });
  if (patch.theme) applyTheme(settings.theme);
  if (patch.security) void setPrivacyScreen(settings.security.enabled && settings.security.hideInRecents);
  await db.saveSettings(await settingsForDb(settings));
  await markDirty('meta', ['settings']);
  scheduleAfterChange();
}

// ---------- efeitos depois de qualquer mudança ----------
let timer: ReturnType<typeof setTimeout> | undefined;
function scheduleAfterChange() {
  clearTimeout(timer);
  timer = setTimeout(() => void afterChange(), 400);
}
async function fireOnce(a: ImmediateAlert) {
  if (state.data.firedAlerts.some((f) => f.id === a.key)) return;
  const rec = { id: a.key, at: Date.now() };
  set({ data: { ...state.data, firedAlerts: [...state.data.firedAlerts, rec] } });
  await db.putItems('firedAlerts', [rec]);
  await fireNow(a);
}
export async function afterChange(): Promise<void> {
  try {
    const { data, settings, today } = state;
    await syncScheduled(planNotifications(data, settings, new Date(), today));
    for (const a of evaluateAlerts(data, settings, today)) await fireOnce(a);
    await reconcileDividends();
    // metas que deixaram de estar concluídas podem avisar de novo no futuro
    const snap = makeSnapshot(state.data, today);
    set({ data: { ...state.data, snapshots: [...state.data.snapshots.filter((s) => s.id !== snap.id), snap] } });
    await db.putItems('snapshots', [snap]);
    await syncRunnerConfig(state.data, settings);
  } catch (e) {
    console.warn('afterChange', e);
  }
}

// ---------- inicialização ----------
export async function init(): Promise<void> {
  const loaded = await db.loadAll();
  const data = loaded.data;
  // segredos (token, chave) vivem no cofre do Android; os que ainda estiverem no banco são movidos agora
  const { settings, migrated } = await hydrateSecrets(loaded.settings);
  if (migrated) await db.saveSettings(await settingsForDb(settings));
  sync = (await db.getMeta<SyncState>(SYNC_META)) ?? emptySyncState();
  // coleções novas na sincronização: um aparelho na versão antiga pulava esses registros e já avançou a leitura;
  // relê a nuvem desde o início uma vez (nada se perde: o que mudou aqui continua pendente e vale o mais recente)
  if (((await db.getMeta<number>(SYNC_COLLECTIONS_META)) ?? 1) < SYNC_COLLECTIONS_VERSION) {
    if (sync.cursor !== null) {
      sync = { ...sync, cursor: null };
      await db.setMeta(SYNC_META, sync);
    }
    await db.setMeta(SYNC_COLLECTIONS_META, SYNC_COLLECTIONS_VERSION);
  }
  initUsage(await db.getMeta<Usage>('usage'), (u) => void db.setMeta('usage', u).catch(() => undefined));
  applyTheme(settings.theme);
  set({ data, settings, today: todayISO(), locked: settings.security.enabled, ready: true });
  void db.requestPersistentStorage();
  void setPrivacyScreen(settings.security.enabled && settings.security.hideInRecents);
  await ensureChannels().catch(() => undefined);
  set({ divHealth: (await db.getMeta<DivHealth>(DIV_HEALTH_META)) ?? {}, bank: { items: {}, accounts: [], lastSyncByAccount: {}, ...((await db.getMeta<BankState>(BANK_META)) ?? {}) } });
  // uma vez: quem estava na brapi gratuita (que não traz proventos) passa para a fonte automática
  if (!(await db.getMeta<boolean>('divAutoV1'))) {
    const api = state.settings.api;
    if (api.dividendProvider === 'brapi' && (api.brapiPlan === 'free' || !api.brapiToken.trim())) await updateSettings({ api: { ...api, dividendProvider: 'auto' } });
    await db.setMeta('divAutoV1', true);
  }
  await rollDay();
  await ensureLinkedCards();
  await mergeBankCards();
  await repairInstallments();
  await autoPayBankCards();
  if (isNative()) void autoRefreshDividends().then(() => autoSyncBank()).then(() => ((state.data.usdHoldings ?? []).length || (state.data.bankInvestments ?? []).some((i) => i.currency === 'USD') ? refreshDollar() : undefined)).catch(() => undefined);
}

/**
 * Atualiza os proventos sozinho ao abrir o app, no máximo a cada 20 h, sem aviso na tela.
 * Se a fonte estiver fora, guarda desde quando e tenta de novo depois; os proventos já salvos continuam.
 */
export async function autoRefreshDividends(now = Date.now()): Promise<boolean> {
  const api = state.settings.api;
  if (api.dividendProvider === 'manual' || !state.data.assets.length) return false;
  const last = state.divHealth.lastAttempt ? Date.parse(state.divHealth.lastAttempt) : 0;
  if (now - last < AUTO_DIVIDEND_HOURS * 3_600_000) return false;
  try {
    await refreshDividends();
  } catch {
    /* a busca já registra a falha */
  }
  return true;
}
/** Roda ao abrir o app e quando o dia muda: gera recorrências do mês e recalcula alertas. */
export async function rollDay(): Promise<void> {
  const today = todayISO();
  if (today !== state.today) set({ today });
  const made = materializeRecurrences(state.data, today);
  if (made.length > 0) await upsert('transactions', made);
  else scheduleAfterChange();
  // virou o dia: faturas de cartão ligado ao banco que venceram são consideradas pagas (regra aprovada em 29/11/2026)
  await autoPayBankCards();
  // fatura desfeita na revisão: só com correspondência segura do banco (D4); senão o Início pergunta
  await recognizeBillPayments();
  await reconcileSalaryNow();
}
export const lock = () => state.settings.security.enabled && set({ locked: true });
export const unlock = () => set({ locked: false });

// ---------- movimentações ----------
export function defaultAccountId(): string | undefined {
  return state.data.accounts.find((a) => !a.archived)?.id;
}
export async function saveTransaction(t: Transaction): Promise<void> {
  const card = t.cardId ? state.data.cards.find((c) => c.id === t.cardId) : undefined;
  if (t.paymentMethod === 'credito' && card && t.status === 'pending') {
    // F13: editar não muda a fatura de quem já tem vencimento (do banco ou da parcela); só recalcula se a data ou o cartão mudaram
    const prev = state.data.transactions.find((x) => x.id === t.id);
    const keep = !!prev?.dueDate && prev.date === t.date && prev.cardId === t.cardId;
    t = { ...t, dueDate: keep ? prev!.dueDate : dueForCardPurchase(card, t, state.data), accountId: undefined };
  }
  await upsert('transactions', t);
}
export async function deleteTransaction(t: Transaction, scope: 'one' | 'group' = 'one'): Promise<void> {
  if (scope === 'group' && t.installment) {
    const ids = state.data.transactions.filter((x) => x.installment?.groupId === t.installment!.groupId && x.installment.number >= t.installment!.number).map((x) => x.id);
    return remove('transactions', ids);
  }
  if (t.recurrenceId && t.recurrenceMonth) {
    const r = state.data.recurrences.find((x) => x.id === t.recurrenceId);
    if (r) await upsert('recurrences', { ...r, skipMonths: [...(r.skipMonths ?? []), t.recurrenceMonth] });
  }
  if (t.source === 'dividend' && t.refId) {
    const ev = state.data.dividends.find((d) => d.id === t.refId);
    if (ev) await upsert('dividends', { ...ev, receivedAt: undefined, receivedTxId: undefined });
  }
  await remove('transactions', t.id);
}
/**
 * Exclusão com escopo (F4): cópia de segurança antes de lote; lançamento do banco vai para "Ignorados" para não
 * voltar na sincronização; recorrência pula o mês ou é encerrada.
 */
export async function deleteWithScope(t: Transaction, scope: DeleteScope, opts: { backup?: boolean } = {}): Promise<number> {
  const plan = deletionPlan(t, scope, state.data, new Date().toISOString());
  if (plan.needsBackup || opts.backup) await db.createSafetyCopy('exclusao', state.data, state.settings);
  if (plan.ignore.length) await addIgnored(plan.ignore);
  if (plan.recurrence) await upsert('recurrences', plan.recurrence);
  const evs = state.data.dividends.filter((d) => plan.remove.some((x) => x.source === 'dividend' && x.refId === d.id));
  if (evs.length) await upsert('dividends', evs.map((ev) => ({ ...ev, receivedAt: undefined, receivedTxId: undefined })));
  await remove('transactions', plan.remove.map((x) => x.id));
  return plan.count;
}

async function addIgnored(items: IgnoredBankItem[]): Promise<void> {
  const cur = state.settings.bank.ignored ?? [];
  const have = new Set(cur.map((x) => x.fitId));
  const add = items.filter((x) => !have.has(x.fitId));
  if (add.length) await updateSettings({ bank: { ...state.settings.bank, ignored: [...cur, ...add].slice(-2000) } });
}

/** Transferência vinda do banco desfeita: some do app e fica nos ignorados (não volta na sincronização). */
export async function ignoreTransfer(tr: Transfer): Promise<void> {
  if (tr.fitId) await addIgnored([ignoredEntry(tr.fitId, tr.note ?? 'Transferência', tr.amountCents, tr.date, new Date().toISOString())]);
  await remove('transfers', tr.id);
}

/** Tira da lista de ignorados: volta na próxima sincronização (se estiver no período buscado) ou em "Refazer a importação". */
export async function restoreIgnored(fitId: string): Promise<void> {
  await updateSettings({ bank: { ...state.settings.bank, ignored: (state.settings.bank.ignored ?? []).filter((x) => x.fitId !== fitId) } });
}

/** Lançamento que parece pagamento de fatura e você decidiu manter: não pergunta mais. */
export async function keepInvoicePayment(id: string): Promise<void> {
  const a = state.settings.analysis;
  await updateSettings({ analysis: { ...a, keptInvoicePayments: [...new Set([...(a.keptInvoicePayments ?? []), id])] } });
}

export async function markPaid(t: Transaction, accountId?: string, date?: ISODate, amountCents?: number): Promise<void> {
  const paid: Transaction = { ...t, status: 'paid', paidDate: date ?? state.today, accountId: accountId ?? t.accountId ?? defaultAccountId(), amountCents: amountCents ?? t.amountCents };
  await upsert('transactions', paid);
  if (t.source === 'salary') {
    const a = salaryReceivedAlert(state.data, state.settings, monthOf(t.date), state.today);
    if (a) await fireOnce(a);
  }
}
// ---------- faturas do cartão (Etapa 1a) ----------
/** Cartões ligados a uma conta do banco pela conexão. */
export function syncedCardIds(): Set<string> {
  return new Set(Object.values(state.settings.bank.links ?? {}).filter((l) => l.kind === 'cartao' && l.id).map((l) => l.id!));
}
/** Faturas informadas pelo banco para o cartão (vencimento, fechamento, total). */
export function bankBillsFor(cardId: string): { dueDate: ISODate; closingDate?: ISODate; totalCents: Cents }[] {
  const pluggyId = Object.entries(state.settings.bank.links ?? {}).find(([, l]) => l.kind === 'cartao' && l.id === cardId)?.[0];
  return (pluggyId && state.bank.bills?.[pluggyId]) || [];
}
const findBill = (cardId: string, dueDate: ISODate) => cardBills(state.data, cardId, state.today, bankBillsFor(cardId)).find((b) => b.dueDate === dueDate);

/**
 * Paga a fatura pelo app: só fatura fechada ou vencida (nunca futura nem aberta). Debita a conta escolhida hoje,
 * marca como "paga pelo app" (para poder desfazer) e faz cópia de segurança antes. Devolve o erro, se houver.
 */
export async function payInvoice(cardId: string, dueDate: ISODate, accountId: string): Promise<string | null> {
  const bill = findBill(cardId, dueDate);
  if (!bill) return 'Fatura não encontrada.';
  if (!canPayInvoice(bill.status)) return bill.status === 'paga' ? 'Esta fatura já está paga.' : 'Só dá para pagar fatura fechada ou vencida.';
  if (!state.data.accounts.some((a) => a.id === accountId)) return 'Escolha a conta que paga a fatura.';
  const list = bill.items.filter((t) => t.type === 'expense' && t.status === 'pending').map((t) => ({ ...t, status: 'paid' as const, paidDate: state.today, accountId, paidVia: 'app' as const }));
  if (!list.length) return 'Nada a pagar nesta fatura.';
  await db.createSafetyCopy('fatura', state.data, state.settings);
  await upsert('transactions', list);
  return null;
}

/** Cartão ligado ao banco com fatura vencida antes da regra automática: marcar como paga no dia do vencimento. */
export async function markInvoicePaidAtDue(cardId: string, dueDate: ISODate): Promise<string | null> {
  const bill = findBill(cardId, dueDate);
  if (!bill || bill.status !== 'vencida') return 'Só fatura vencida pode ser marcada como paga no vencimento.';
  const card = state.data.cards.find((c) => c.id === cardId);
  if (!card?.accountId) return 'Defina a conta que paga este cartão em Ajustes → Cartões.';
  const list = bill.items.filter((t) => t.type === 'expense' && t.status === 'pending').map((t) => ({ ...t, status: 'paid' as const, paidDate: dueDate, accountId: card.accountId, paidVia: 'vencimento' as const }));
  await db.createSafetyCopy('fatura', state.data, state.settings);
  await upsert('transactions', list);
  return null;
}

/** Desfaz o pagamento de uma fatura (só o que o app marcou como pago, ou compras de fatura que ainda não venceu). */
export async function undoInvoicePayment(cardId: string, dueDate: ISODate): Promise<string | null> {
  const bill = findBill(cardId, dueDate);
  const list = bill ? undoablePayments(bill.items, dueDate, state.today) : [];
  if (!list.length) return 'Não há pagamento feito pelo app nesta fatura para desfazer.';
  await db.createSafetyCopy('fatura', state.data, state.settings);
  await upsert('transactions', list.map((t) => ({ ...t, status: 'pending' as const, paidDate: undefined, accountId: undefined, paidVia: 'desfeito' as const })));
  return null;
}

/**
 * Decisão do dono (29/11/2026): fatura de cartão ligado ao banco é considerada paga no vencimento, só para as que
 * vencem a partir do dia em que esta regra entrou (as anteriores ficam como estão, para você decidir).
 */
export async function autoPayBankCards(): Promise<number> {
  const bank = state.settings.bank;
  const synced = syncedCardIds();
  if (!synced.size || !state.data.cards.some((c) => synced.has(c.id))) return 0; // sem cartão ligado ao banco: nada a fazer
  if (!bank.autoPaySince) {
    await updateSettings({ bank: { ...bank, autoPaySince: state.today } });
    return 0;
  }
  const list = autoPayDue(state.data, synced, bank.autoPaySince, state.today);
  if (!list.length) return 0;
  await db.createSafetyCopy('fatura', state.data, state.settings);
  await upsert('transactions', list);
  return list.length;
}
// ---------- revisão das faturas (1.29.3, Parte 5) e fatura desfeita que vence (D4) ----------
const billsState = (): NonNullable<Settings['bills']> => state.settings.bills ?? { review: [], undone: [], payments: [] };
const reviewSnap = (t: Transaction): BillReviewEntry['items'][number] => ({ txId: t.id, description: t.description.slice(0, 120), amountCents: t.amountCents, status: t.status, paidDate: t.paidDate, accountId: t.accountId, paidVia: t.paidVia });
const undoneChecks = () => undoneBillChecks(state.data, state.settings, state.today, bankBillsFor);

/**
 * Revisão das faturas pagas antes do vencimento: manter ou desfazer o pagamento de uma compra ou da fatura toda.
 * Só depois da sua confirmação na tela, com cópia de segurança antes. O histórico guarda como cada compra estava
 * (data em que foi marcada como paga e conta), para nada se perder. Desfazer volta a compra para "a pagar" (o valor
 * volta ao saldo) e a fatura passa a seguir a decisão D4: nunca é paga só pela data.
 */
export async function reviewBill(action: 'manter' | 'desfazer', cardId: string, dueDate: ISODate, txIds: string[], scope: 'compra' | 'fatura'): Promise<string | null> {
  const ok = () => {
    const can = reviewableIds(state.data, state.today, cardId, dueDate);
    return txIds.length > 0 && txIds.every((id) => can.has(id));
  };
  const changed = 'Esta compra já foi revisada ou mudou. Abra a revisão de novo.';
  if (!ok()) return changed;
  await db.createSafetyCopy('fatura', state.data, state.settings);
  if (!ok()) return changed; // mudou enquanto a cópia era feita: nada é alterado
  const ids = new Set(txIds);
  const list = state.data.transactions.filter((t) => ids.has(t.id));
  const at = new Date().toISOString();
  const entry: BillReviewEntry = { id: uid('rev_'), at, action, scope, cardId, dueDate, items: list.map(reviewSnap) };
  await upsert('transactions', list.map((t) => (action === 'manter' ? { ...t, paidVia: 'app' as const } : { ...t, status: 'pending' as const, paidDate: undefined, accountId: undefined, paidVia: 'desfeito' as const })));
  const b = billsState();
  let undone = b.undone;
  if (action === 'desfazer') {
    const cur = undone.find((u) => u.cardId === cardId && u.dueDate === dueDate);
    // compra desfeita de novo: uma resposta anterior não vale mais para ela
    undone = cur ? undone.map((u) => (u === cur ? { id: u.id, cardId, dueDate, at: u.at } : u)) : [...undone, { id: uid('ud_'), cardId, dueDate, at }];
  }
  await updateSettings({ bills: { ...b, review: [...b.review, entry].slice(-400), undone: undone.slice(-120) } });
  return null;
}

/** "Voltar como estava": desfaz uma ação da revisão pelo histórico, só nas compras que não mudaram depois. Com cópia antes. */
export async function revertBillReview(entryId: string): Promise<string | null> {
  const e = billsState().review.find((x) => x.id === entryId);
  if (!e || e.revertedAt || (e.action !== 'manter' && e.action !== 'desfazer')) return 'Não há o que voltar nesta ação.';
  const left = (t: Transaction) => (e.action === 'manter' ? t.status === 'paid' && t.paidVia === 'app' : t.status === 'pending' && t.paidVia === 'desfeito');
  const pick = () => e.items.flatMap((i) => {
    const t = state.data.transactions.find((x) => x.id === i.txId);
    return t && left(t) ? [{ i, t }] : [];
  });
  if (!pick().length) return 'As compras desta ação mudaram depois; nada foi alterado.';
  await db.createSafetyCopy('fatura', state.data, state.settings);
  const list = pick();
  if (!list.length) return 'As compras desta ação mudaram depois; nada foi alterado.';
  await upsert('transactions', list.map(({ i, t }) => ({ ...t, status: i.status, paidDate: i.paidDate, accountId: i.accountId, paidVia: i.paidVia })));
  const b = billsState();
  await updateSettings({ bills: { ...b, review: b.review.map((x) => (x.id === entryId ? { ...x, revertedAt: new Date().toISOString() } : x)) } });
  return null;
}

/**
 * Sua resposta à pergunta "A fatura de X venceu. Foi paga?" (D4). "Paga" marca como pagas as compras desfeitas desta
 * fatura, na data e conta que você escolheu. "Parcial" (só uma parte ou o mínimo) e "não paga" não mudam nenhum
 * lançamento: só param a pergunta. Cópia de segurança antes de tudo.
 */
export async function answerUndoneBill(recId: string, answer: 'paga' | 'parcial' | 'nao_paga', opts: { date?: ISODate; accountId?: string } = {}): Promise<string | null> {
  const find = () => undoneChecks().find((c) => c.rec.id === recId && c.state === 'perguntar');
  const c = find();
  if (!c || !c.bill) return 'Esta fatura não está esperando resposta.';
  if (answer === 'paga') {
    if (!opts.date || !/^\d{4}-\d{2}-\d{2}$/.test(opts.date) || opts.date > state.today || opts.date < c.bill.closingDate) return `Escolha uma data entre o fechamento da fatura (${c.bill.closingDate.split('-').reverse().join('/')}) e hoje.`;
    if (!opts.accountId || !state.data.accounts.some((a) => a.id === opts.accountId)) return 'Escolha a conta de onde saiu o pagamento.';
  }
  await db.createSafetyCopy('fatura', state.data, state.settings);
  const c2 = find();
  if (!c2) return 'Esta fatura mudou enquanto a cópia era feita; nada foi alterado.';
  const at = new Date().toISOString();
  if (answer === 'paga') await upsert('transactions', c2.pending.map((t) => ({ ...t, status: 'paid' as const, paidDate: opts.date, accountId: opts.accountId, paidVia: 'app' as const })));
  const b = billsState();
  const entry: BillReviewEntry = { id: uid('rev_'), at, action: answer, scope: 'fatura', cardId: c2.rec.cardId, dueDate: c2.rec.dueDate, items: c2.pending.map(reviewSnap) };
  await updateSettings({ bills: { ...b, review: [...b.review, entry].slice(-400), undone: b.undone.map((u) => (u.id === recId ? { ...u, answer, answeredAt: at, paidDate: answer === 'paga' ? opts.date : undefined, accountId: answer === 'paga' ? opts.accountId : undefined, evidenceFitId: undefined, seenAt: undefined } : u)) } });
  return null;
}

/** Voltar a perguntar uma fatura que você respondeu "só uma parte" ou "não paguei". Não muda lançamento. */
export async function reopenUndoneBill(recId: string): Promise<string | null> {
  const c = undoneChecks().find((x) => x.rec.id === recId && x.state === 'respondida');
  if (!c) return 'Esta fatura não tem resposta para refazer.';
  await db.createSafetyCopy('fatura', state.data, state.settings);
  const b = billsState();
  const entry: BillReviewEntry = { id: uid('rev_'), at: new Date().toISOString(), action: 'reabrir', scope: 'fatura', cardId: c.rec.cardId, dueDate: c.rec.dueDate, items: c.pending.map(reviewSnap) };
  await updateSettings({ bills: { ...b, review: [...b.review, entry].slice(-400), undone: b.undone.map((u) => (u.id === recId ? { id: u.id, cardId: u.cardId, dueDate: u.dueDate, at: u.at } : u)) } });
  return null;
}

/** Você viu o aviso de pagamento reconhecido pelo banco (só some do Início; nada muda nos lançamentos). */
export async function seenUndoneBill(recId: string): Promise<void> {
  const b = billsState();
  await updateSettings({ bills: { ...b, undone: b.undone.map((u) => (u.id === recId ? { ...u, seenAt: new Date().toISOString() } : u)) } });
}

/**
 * D4: reconhece o pagamento de fatura desfeita na revisão só quando o banco mostra uma correspondência segura (todos
 * os critérios em `bankMatch`). Marca as compras desfeitas como pagas na data e pela conta do pagamento do banco,
 * guarda qual comprovante foi usado e faz cópia de segurança antes. Dá para desfazer em Faturas.
 */
export async function recognizeBillPayments(): Promise<number> {
  let n = 0;
  for (let guard = 0; guard < 60; guard++) {
    const first = undoneChecks().find((c) => c.state === 'reconhecer');
    if (!first) break;
    if (n === 0) await db.createSafetyCopy('fatura', state.data, state.settings);
    const c = undoneChecks().find((x) => x.rec.id === first.rec.id && x.state === 'reconhecer');
    if (!c?.bank?.match || !c.card) break;
    const p = c.bank.match;
    const accountId = p.side === 'conta' ? p.accountId : c.card.accountId;
    const at = new Date().toISOString();
    await upsert('transactions', c.pending.map((t) => ({ ...t, status: 'paid' as const, paidDate: p.date, accountId, paidVia: 'banco' as const })));
    const b = billsState();
    const entry: BillReviewEntry = { id: uid('rev_'), at, action: 'banco', scope: 'fatura', cardId: c.rec.cardId, dueDate: c.rec.dueDate, items: c.pending.map(reviewSnap), evidenceFitId: p.fitId };
    await updateSettings({ bills: { ...b, review: [...b.review, entry].slice(-400), undone: b.undone.map((u) => (u.id === c.rec.id ? { ...u, answer: 'banco' as const, answeredAt: at, paidDate: p.date, accountId, evidenceFitId: p.fitId, seenAt: undefined } : u)) } });
    n++;
  }
  return n;
}

export async function deleteRecurrence(id: string): Promise<void> {
  const pend = state.data.transactions.filter((t) => t.recurrenceId === id && t.status === 'pending').map((t) => t.id);
  await remove('transactions', pend);
  await remove('recurrences', id);
}
export async function saveSalary(amountCents: number, payDay: number, savePct: number, investPct: number, accountId?: string): Promise<void> {
  // mantém o que já existe no salário (salário pelo banco, histórico de associações)
  await updateSettings({ salary: { ...state.settings.salary, amountCents, payDay, savePct, investPct, accountId } });
  const existing = state.data.recurrences.find((r) => r.source === 'salary');
  if (amountCents <= 0) {
    if (existing) await deleteRecurrence(existing.id);
    return;
  }
  // meses com salário do banco associado não ganham previsão (não conta duas vezes)
  const skip = [...new Set([...(existing?.skipMonths ?? []), ...linkedMonths(state.settings)])];
  const rec = { id: existing?.id ?? 'salary', type: 'income' as const, kind: 'salario' as const, description: 'Salário', amountCents, categoryId: 'salario', paymentMethod: 'transferencia' as const, accountId: accountId ?? defaultAccountId(), dayOfMonth: payDay, startMonth: existing?.startMonth ?? monthOf(state.today), active: true, skipMonths: skip.length ? skip : undefined, source: 'salary' as const };
  await upsert('recurrences', rec);
  // atualiza as ocorrências ainda pendentes
  const pend = state.data.transactions.filter((t) => t.recurrenceId === rec.id && t.status === 'pending').map((t) => ({ ...t, amountCents, date: makeDate(t.recurrenceMonth!, payDay), accountId: rec.accountId }));
  if (pend.length) await upsert('transactions', pend);
  await rollDay();
}

// ---------- salário pelo banco (Etapa 1b.1) ----------
// Regras do dono (29/11/2026): o crédito do banco nunca é alterado nem apagado; só vira salário depois da sua
// confirmação; a previsão do mês sai quando o salário chega (sem contar duas vezes); tudo pode ser desfeito.
const salaryRec = () => state.data.recurrences.find((r) => r.source === 'salary');

// Uma operação de salário por vez (toque duplo, virada do dia e sincronização não se atropelam).
let salaryQueue: Promise<unknown> = Promise.resolve();
let salaryRunning = false;
function salaryOp<T>(fn: () => Promise<T>): Promise<T> {
  const run = salaryQueue.then(async () => {
    salaryRunning = true;
    try {
      return await fn();
    } finally {
      salaryRunning = false;
    }
  });
  salaryQueue = run.catch(() => undefined);
  return run;
}

/** Você confirmou: este pagador é o seu salário. Usa o valor e o dia que você ajustou. */
export function confirmSalaryFromBank(c: Pick<SalaryCandidate, 'key' | 'label' | 'accountId' | 'doc'>, amountCents: number, payDay: number): Promise<void> {
  return salaryOp(async () => {
    await db.createSafetyCopy('salario', state.data, state.settings);
    const s = state.settings.salary;
    await updateSettings({ salary: { ...s, bank: { key: c.key, label: c.label, accountId: c.accountId, confirmedAt: new Date().toISOString(), doc: c.doc }, dismissedKeys: (s.dismissedKeys ?? []).filter((k) => k !== c.key) } });
    await saveSalary(amountCents, payDay, s.savePct, s.investPct, c.accountId ?? s.accountId);
    await reconcileSalaryInner();
  });
}

/** "Não é salário": o app não sugere mais este pagador. */
export async function dismissSalaryCandidate(key: string): Promise<void> {
  const s = state.settings.salary;
  await updateSettings({ salary: { ...s, dismissedKeys: [...new Set([...(s.dismissedKeys ?? []), key])] } });
}

/** Para de reconhecer o salário pelo banco. As associações já feitas continuam (cada uma pode ser desfeita). */
export function stopBankSalary(): Promise<void> {
  return salaryOp(() => updateSettings({ salary: { ...state.settings.salary, bank: undefined } }));
}

/**
 * Associa créditos do banco à previsão do salário: a previsão daquele mês sai (guardada no histórico para desfazer)
 * e o mês é pulado na recorrência. O lançamento do banco não é tocado. Cópia de segurança antes.
 * Recusa mês que já tem salário associado e crédito já associado (nunca dois salários no mesmo mês).
 */
async function linkSalary(items: { month: string; tx: Transaction; how: 'auto' | 'voce'; via?: string }[]): Promise<number> {
  const busy = () => new Set((state.settings.salary.links ?? []).filter((l) => !l.undoneAt).flatMap((l) => [l.month, l.txId]));
  const ok = (list: typeof items) => {
    const b = busy();
    const t13 = thirteenthIds(state.data, state.settings); // 13º marcado por você nunca vira salário (parte 3)
    const seen = new Set<string>();
    return list.filter((i) => {
      if (b.has(i.month) || b.has(i.tx.id) || t13.has(i.tx.id) || seen.has(i.month) || seen.has(i.tx.id) || !state.data.transactions.some((t) => t.id === i.tx.id)) return false;
      seen.add(i.month).add(i.tx.id);
      return true;
    });
  };
  if (!salaryRec() || !ok(items).length) return 0;
  await db.createSafetyCopy('salario', state.data, state.settings);
  const rec = salaryRec();
  items = ok(items); // confere de novo depois da cópia (o estado pode ter mudado)
  if (!rec || !items.length) return 0;
  const at = new Date().toISOString();
  const drop: string[] = [];
  // parte 2 (D2): confirmação sua de um crédito do mesmo pagador com descrição diferente ensina a variação
  const learned: SalaryVariant[] = [];
  const links: SalaryLink[] = items.map(({ month, tx, how, via }) => {
    // todas as previsões do mês saem (se por algum motivo houver mais de uma, nenhuma fica contando)
    const occs = state.data.transactions.filter((t) => t.recurrenceId === rec.id && t.recurrenceMonth === month);
    drop.push(...occs.map((o) => o.id));
    const occ = occs.find((o) => o.status === 'paid') ?? occs[0];
    const key = how === 'voce' ? learnableVariant(state.settings, tx) : undefined;
    const variant = key && !learned.some((v) => v.key === key) ? { id: uid('var'), key, label: tx.description.slice(0, 60), month, txId: tx.id, from: state.today, at } : undefined;
    if (variant) learned.push(variant);
    return {
      month, txId: tx.id, amountCents: tx.amountCents, date: tx.date, forecastCents: occ?.amountCents ?? rec.amountCents, how, at,
      fitId: tx.fitId, payerKey: salaryKey(tx.description),
      restore: occ ? { id: occ.id, status: occ.status, date: occ.date, paidDate: occ.paidDate, accountId: occ.accountId, amountCents: occ.amountCents } : undefined,
      ...(variant ? { learnedVariant: variant.id } : {}),
      ...(how === 'auto' && via ? { viaVariant: via } : {}),
    };
  });
  // ordem segura: primeiro o histórico (marca o mês como associado), depois o pulo do mês, por último a previsão sai
  const s0 = state.settings.salary;
  const bank = learned.length && s0.bank ? { ...s0.bank, variants: [...(s0.bank.variants ?? []), ...learned].slice(-50) } : s0.bank;
  await updateSettings({ salary: { ...s0, bank, links: [...(s0.links ?? []), ...links].slice(-240) } });
  await upsert('recurrences', { ...rec, skipMonths: [...new Set([...(rec.skipMonths ?? []), ...items.map((i) => i.month)])] });
  if (drop.length) await remove('transactions', drop);
  const last = links[links.length - 1];
  if (last.month === monthOf(state.today)) {
    const a = salaryReceivedAlert(state.data, state.settings, last.month, state.today);
    if (a) await fireOnce(a);
  }
  return links.length;
}

/** Associa sozinho só o que não tem dúvida; reaponta a associação para o mesmo crédito importado de novo. */
async function reconcileSalaryInner(): Promise<number> {
  // primeira vez na 1.29.3 com salário pelo banco: guarda o dia em que as regras novas começam a valer
  // (créditos com data anterior ficam como estavam; decisão D1 do dono)
  if (state.settings.salary.bank && !state.settings.salary.rulesFrom) await updateSettings({ salary: { ...state.settings.salary, rulesFrom: state.today } });
  const r = reconcileSalary(state.data, state.settings, state.today);
  if (r.repoint.length) {
    const s = state.settings.salary;
    await updateSettings({ salary: { ...s, links: (s.links ?? []).map((l) => { const p = !l.undoneAt && r.repoint.find((x) => x.month === l.month && x.from === l.txId); return p ? { ...l, txId: p.to } : l; }) } });
  }
  if (!r.link.length) return 0;
  return linkSalary(r.link.map((l) => ({ month: l.month, tx: l.tx, how: 'auto' as const, via: l.via })));
}
export async function reconcileSalaryNow(): Promise<number> {
  if (salaryRunning) return 0; // uma operação de salário está em andamento e confere no fim
  return salaryOp(reconcileSalaryInner);
}

/** Sua resposta a uma dúvida sobre o salário. */
export function answerSalaryQuestion(q: SalaryQuestion, choice: string): Promise<void> {
  return salaryOp(async () => {
    const s = state.settings.salary;
    const notSalary = async (ids: string[]) => updateSettings({ salary: { ...state.settings.salary, notSalaryTxIds: [...new Set([...(state.settings.salary.notSalaryTxIds ?? []), ...ids])] } });
    if (q.kind === 'dois' || q.kind === 'parecido') {
      if (choice === 'nenhum') return notSalary(q.txs.map((t) => t.id));
      const tx = q.txs.find((t) => t.id === choice);
      if (tx) await linkSalary([{ month: q.month, tx, how: 'voce' }]);
    } else if (q.kind === 'valor') {
      if (choice === 'sim') await linkSalary([{ month: q.month, tx: q.tx, how: 'voce' }]);
      else await notSalary([q.tx.id]);
    } else if (q.kind === 'dobro') {
      // "é o mesmo": fica o do banco e sai o que você tinha confirmado (guardado no histórico para desfazer)
      if (choice === 'mesmo') await linkSalary([{ month: q.month, tx: q.tx, how: 'voce' }]);
      else await updateSettings({ salary: { ...s, keepBothMonths: [...new Set([...(s.keepBothMonths ?? []), q.month])] } });
    } else if (q.kind === 'reajuste') {
      if (choice === 'aceitar') {
        await saveSalary(q.newCents, s.payDay, s.savePct, s.investPct, s.accountId);
        await reconcileSalaryInner();
      } else await updateSettings({ salary: { ...s, ignoredRaiseCents: q.newCents } });
    } else if (q.kind === 'sumiu' && choice === 'devolver') {
      await undoSalaryInner(q.month);
    } else if (q.kind === 'revisar') {
      if (choice === 'desfazer') await undoSalaryInner(q.month);
      else if (choice === 'manter') await keepSalaryInner(q.month);
    }
  });
}

/**
 * Desfaz a associação de um mês: a previsão volta exatamente como estava (ou é refeita pela recorrência) e o crédito
 * do banco continua como está, contando como outra receita. O mês não é associado sozinho de novo.
 */
export function undoSalaryLink(month: string): Promise<string | null> {
  return salaryOp(() => undoSalaryInner(month));
}
async function undoSalaryInner(month: string): Promise<string | null> {
  const link = (state.settings.salary.links ?? []).find((l) => l.month === month && !l.undoneAt);
  if (!link) return 'Associação não encontrada.';
  await db.createSafetyCopy('salario', state.data, state.settings);
  const s = state.settings.salary;
  const now = new Date().toISOString();
  // parte 2 (D2): desfazer a associação que ensinou uma variação apaga a variação; as associações automáticas que
  // dependeram dela ficam "Precisa revisar" (nenhuma é desfeita sozinha; o histórico fica)
  const taught = link.learnedVariant;
  const bank = taught && s.bank?.variants ? { ...s.bank, variants: s.bank.variants.filter((v) => v.id !== taught) } : s.bank;
  const links = (s.links ?? []).map((l) => {
    if (l.month === month && !l.undoneAt) return { ...l, undoneAt: now };
    if (taught && !l.undoneAt && l.viaVariant === taught) return { ...l, reviewAt: now, keptAt: undefined };
    return l;
  });
  await updateSettings({ salary: { ...s, bank, links } });
  const rec = salaryRec();
  if (!rec) return null;
  // ordem segura: primeiro a previsão volta (com o mês ainda pulado), depois o mês deixa de ser pulado;
  // assim a criação automática do mês nunca encontra o mês vazio e não gera uma segunda previsão
  const exists = state.data.transactions.some((t) => t.recurrenceId === rec.id && t.recurrenceMonth === month);
  if (link.restore && !exists && month >= rec.startMonth) {
    const r = link.restore;
    await upsert('transactions', { ...transactionFromRecurrence(rec, month, state.data.cards), id: r.id, status: r.status, date: r.date, paidDate: r.paidDate, accountId: r.accountId, amountCents: r.amountCents });
  }
  const cur = salaryRec() ?? rec;
  await upsert('recurrences', { ...cur, skipMonths: (cur.skipMonths ?? []).filter((m) => m !== month) });
  await rollDay();
  return null;
}

/**
 * "Manter" numa associação que precisa de revisão (D2): a associação e o histórico ficam; a variação apagada não volta,
 * então nos próximos meses a mesma descrição volta a perguntar. Nada é desfeito. Cópia de segurança antes.
 */
export function keepSalaryLink(month: string): Promise<string | null> {
  return salaryOp(() => keepSalaryInner(month));
}
async function keepSalaryInner(month: string): Promise<string | null> {
  const link = (state.settings.salary.links ?? []).find((l) => l.month === month && !l.undoneAt && l.reviewAt && !l.keptAt);
  if (!link) return 'Nada para revisar neste mês.';
  await db.createSafetyCopy('salario', state.data, state.settings);
  const s = state.settings.salary;
  const now = new Date().toISOString();
  await updateSettings({ salary: { ...s, links: (s.links ?? []).map((l) => (l === link || (l.month === month && !l.undoneAt && l.at === link.at) ? { ...l, keptAt: now } : l)) } });
  return null;
}

/** Associa de novo, por escolha sua, um crédito cuja associação foi desfeita. */
export function relinkSalary(month: string, txId: string): Promise<string | null> {
  return linkSalaryManually(month, txId);
}

/** Você escolhe o crédito do salário de um mês (qualquer valor, qualquer pagador). */
export function linkSalaryManually(month: string, txId: string): Promise<string | null> {
  return salaryOp(async () => {
    const tx = state.data.transactions.find((t) => t.id === txId);
    if (!tx) return 'O crédito do banco não está mais no app.';
    if (!salaryRec()) return 'Cadastre o salário antes (Planejar → Salário).';
    const active = (state.settings.salary.links ?? []).filter((l) => !l.undoneAt);
    if (active.some((l) => l.month === month)) return 'Este mês já tem um salário associado. Desfaça antes para escolher outro.';
    if (active.some((l) => l.txId === txId)) return 'Este crédito já está associado a outro mês.';
    if (thirteenthIds(state.data, state.settings).has(txId)) return 'Este crédito está marcado como 13º. Desmarque antes (Planejar → Salário → 13º salário).';
    return (await linkSalary([{ month, tx, how: 'voce' }])) ? null : 'Não foi possível associar.';
  });
}

// ---------- 13º salário (1.29.3, parte 3, decisão D3) ----------
// A marcação é sua e fica nas configurações: o lançamento do banco não muda, nenhum pagamento ou previsão é alterado.

/** Marca um crédito do banco como 13º (1ª ou 2ª parcela). Cópia de segurança antes. */
export function markThirteenth(txId: string, parcel: 1 | 2): Promise<string | null> {
  return salaryOp(async () => {
    const first = thirteenthBlock(state.data, state.settings, txId, parcel);
    if (first) return first;
    await db.createSafetyCopy('salario', state.data, state.settings);
    const again = thirteenthBlock(state.data, state.settings, txId, parcel); // confere de novo depois da cópia
    if (again) return again;
    const tx = state.data.transactions.find((t) => t.id === txId)!;
    const s = state.settings.salary;
    const mark: ThirteenthMark = {
      id: uid('13o'), txId, year: Number(tx.date.slice(0, 4)), parcel, amountCents: tx.amountCents, date: tx.date,
      label: tx.description.slice(0, 60), at: new Date().toISOString(),
      ...(tx.fitId ? { fitId: tx.fitId } : {}), ...(salaryKey(tx.description) ? { payerKey: salaryKey(tx.description) } : {}),
    };
    await updateSettings({ salary: { ...s, thirteenth: trimMarks([...(s.thirteenth ?? []), mark]) } });
    return null;
  });
}

/** Desmarca (fica no histórico como desmarcado). O crédito volta a ser uma receita comum. Cópia de segurança antes. */
export function unmarkThirteenth(id: string): Promise<string | null> {
  return salaryOp(async () => {
    if (!(state.settings.salary.thirteenth ?? []).some((m) => m.id === id && !m.undoneAt)) return 'Marcação não encontrada.';
    await db.createSafetyCopy('salario', state.data, state.settings);
    const s = state.settings.salary;
    const now = new Date().toISOString();
    await updateSettings({ salary: { ...s, thirteenth: (s.thirteenth ?? []).map((m) => (m.id === id && !m.undoneAt ? { ...m, undoneAt: now } : m)) } });
    return null;
  });
}

/** D3: incluir (ou não) o 13º no "Livre para gastar". Só uma preferência de exibição; nenhum lançamento muda. */
export function setThirteenthInFree(on: boolean): Promise<void> {
  return salaryOp(() => updateSettings({ salary: { ...state.settings.salary, thirteenthInFree: on ? true : undefined } }));
}

/** Mantém todas as marcações ativas; do histórico de desmarcadas, só as mais recentes (no máximo 60 no total). */
function trimMarks(list: ThirteenthMark[]): ThirteenthMark[] {
  let extra = list.length - 60;
  return list.filter((m) => (extra > 0 && m.undoneAt ? (extra--, false) : true));
}

// ---------- investimentos ----------
export async function saveOperation(op: Operation): Promise<string | null> {
  const all = [...state.data.operations.filter((o) => o.id !== op.id), op];
  const v = operationsAreValid(all);
  if (!v.ok) return 'Venda maior que a quantidade em carteira nessa data.';
  await upsert('operations', op);
  return null;
}
export async function deleteOperation(id: string): Promise<string | null> {
  const v = operationsAreValid(state.data.operations.filter((o) => o.id !== id));
  if (!v.ok) return 'Não dá para excluir: há uma venda posterior que depende desta compra.';
  await remove('operations', id);
  return null;
}
export async function deleteAsset(id: string): Promise<void> {
  await remove('operations', state.data.operations.filter((o) => o.assetId === id).map((o) => o.id));
  await remove('dividends', state.data.dividends.filter((d) => d.assetId === id).map((d) => d.id));
  await remove('assets', id);
}

export async function refreshQuotes(): Promise<{ updated: number; errors: FetchError[] }> {
  const assets = state.data.assets;
  if (assets.length === 0) return { updated: 0, errors: [] };
  const { quotes, errors } = await fetchQuotes(assets.map((a) => a.ticker), state.settings.api);
  const fetchedAt = nowISOTime();
  const source = state.settings.api.quoteProvider === 'yahoo' ? 'Yahoo Finance (não oficial)' : 'brapi.dev';
  const updated = assets.filter((a) => quotes.some((q) => q.ticker === a.ticker)).map((a) => {
    const q = quotes.find((x) => x.ticker === a.ticker)!;
    return { ...a, name: a.name ?? q.name, quote: { priceCents: q.priceCents, time: q.time, fetchedAt, source, changePct: q.changePct } };
  });
  if (updated.length) await upsert('assets', updated);
  await addQuotePoints('b3', quotes.map((q) => ({ symbol: q.ticker, priceCents: q.priceCents, time: q.time })), source);
  await updateSettings({ api: { ...state.settings.api, lastQuoteRefresh: fetchedAt } });
  return { updated: updated.length, errors };
}

// ---------- histórico de preços e índices (fica só neste aparelho) ----------

/** Grava séries de histórico sem marcar sincronização: cada aparelho monta o seu a partir das fontes. */
async function saveHistoryLocal(records: MarketHistory[]): Promise<void> {
  if (!records.length) return;
  const ids = new Set(records.map((r) => r.id));
  set({ data: { ...state.data, marketHistory: [...state.data.marketHistory.filter((h) => !ids.has(h.id)), ...records] } });
  await db.putItems('marketHistory', records);
}
const findHistory = (id: string) => state.data.marketHistory.find((h) => h.id === id);

function mergedHistory(kind: MarketHistory['kind'], symbol: string, points: HistoryPoint[], source: string, fetched: boolean): MarketHistory {
  const id = historyId(kind, symbol);
  const old = findHistory(id);
  return { id, kind, symbol, unit: kind === 'indice' ? (symbol === 'USD' ? 'brl' : symbol === 'IBOV' ? 'pts' : 'pct') : 'cents', points: mergePoints(old?.points ?? [], points), source, updatedAt: fetched ? nowISOTime() : (old?.updatedAt ?? '') };
}

/** Cada cotação buscada vira um ponto do dia no histórico (sem gastar consulta a mais). */
async function addQuotePoints(kind: 'b3' | 'cripto', items: { symbol: string; priceCents: number; time: string }[], source: string): Promise<void> {
  await saveHistoryLocal(items.map((q) => mergedHistory(kind, q.symbol, [[localDate(q.time), q.priceCents]], findHistory(historyId(kind, q.symbol))?.source ?? source, false)));
}

const fetchedToday = (id: string) => (findHistory(id)?.updatedAt ?? '').slice(0, 10) === state.today;

/** Primeira data que o comparativo pode precisar: a operação mais antiga (no máximo 10 anos atrás). */
function indexStart(): ISODate {
  const first = [...state.data.operations, ...state.data.cryptoOps].reduce<ISODate>((m, o) => (o.date < m ? o.date : m), addMonths(state.today, -12));
  const limit = addMonths(state.today, -120);
  return first < limit ? limit : first;
}

/** CDI e IPCA do Banco Central: busca só o que falta (com uma folga para revisões recentes). */
export async function refreshIndices(force = false): Promise<FetchError[]> {
  const errors: FetchError[] = [];
  const out: MarketHistory[] = [];
  const start = indexStart();
  for (const name of ['CDI', 'IPCA'] as IndexName[]) {
    const id = historyId('indice', name);
    const old = findHistory(id);
    if (!force && fetchedToday(id) && old && old.points[0]?.[0] <= addDays(start, 31)) continue;
    const covered = old && old.points.length && old.points[0][0] <= addDays(start, 31);
    const from = covered ? addMonths(old.points[old.points.length - 1][0], -2) : start;
    const r = await fetchBcbSeries(name, from, state.today);
    if ('message' in r) errors.push(r);
    else out.push(mergedHistory('indice', name, r.points, r.source, true));
  }
  await saveHistoryLocal(out);
  return errors;
}

/** Cotação do dólar (PTAX do Banco Central): no máximo uma busca por dia; na primeira vez, 1 ano de histórico. */
export async function refreshDollar(force = false): Promise<FetchError[]> {
  const id = historyId('indice', 'USD');
  const old = findHistory(id);
  if (!force && fetchedToday(id) && old?.points.length) return [];
  const from = old?.points.length ? addDays(old.points[old.points.length - 1][0], -10) : addMonths(state.today, -12);
  const r = await fetchBcbSeries('USD', from, state.today);
  if ('message' in r) return [r];
  await saveHistoryLocal([mergedHistory('indice', 'USD', r.points, r.source, true)]);
  return [];
}

/** Faixa "Mercado hoje": Selic, CDI, IPCA 12 meses (Banco Central), dólar (PTAX) e Ibovespa. No máximo 1 busca por dia cada. */
export async function refreshMarketStrip(force = false): Promise<FetchError[]> {
  const errors: FetchError[] = [];
  const out: MarketHistory[] = [];
  for (const name of ['SELIC', 'CDIA', 'IPCA12'] as IndexName[]) {
    const id = historyId('indice', name);
    if (!force && fetchedToday(id) && findHistory(id)?.points.length) continue;
    const r = await fetchBcbSeries(name, addMonths(state.today, name === 'IPCA12' ? -3 : -1), addDays(state.today, 60));
    if ('message' in r) errors.push(r);
    else out.push(mergedHistory('indice', name, r.points, r.source, true));
  }
  const ib = historyId('indice', 'IBOV');
  if (force || !fetchedToday(ib)) {
    const r = await fetchIbovespa();
    if ('message' in r) errors.push(r);
    else out.push(mergedHistory('indice', 'IBOV', r.points, r.source, true));
  }
  if (out.length) await saveHistoryLocal(out);
  errors.push(...(await refreshDollar(force)));
  return errors;
}

/** Cotações dos ativos americanos cadastrados na aba Dólar (respeita "cotação manual" nos Ajustes). */
export async function refreshUsQuotes(): Promise<FetchError[]> {
  if (state.settings.api.quoteProvider === 'manual') return [];
  const assets = (state.data.usdHoldings ?? []).filter((h) => h.ticker && h.kind !== 'conta' && h.kind !== 'outro');
  if (!assets.length) return [];
  const { quotes, errors } = await fetchUsQuotes(assets.map((h) => h.ticker!));
  const now = new Date().toISOString();
  const upd = assets.flatMap((h) => {
    const q = quotes.find((x) => x.ticker === h.ticker!.toUpperCase());
    return q ? [{ ...h, priceUsdCents: q.priceUsdCents, priceTime: q.time, changePct: q.changePct, name: h.name || q.name || h.ticker!, updatedAt: now }] : [];
  });
  if (upd.length) await upsert('usdHoldings', upd);
  return errors;
}

/** Histórico de preços dos ativos em carteira (bolsa ou cripto) e dos índices. Uma consulta por ativo, no máximo uma vez por dia. */
export async function refreshHistory(scope: 'b3' | 'cripto', force = false): Promise<{ updated: number; errors: FetchError[] }> {
  const errors: FetchError[] = [];
  const out: MarketHistory[] = [];
  if (scope === 'b3') {
    const held = computePositions(state.data.assets, state.data.operations).filter((p) => p.quantity > 0);
    // na reserva final da cota da brapi, o histórico só é buscado quando você pede
    const api = state.settings.api;
    const save = !force && api.quoteProvider === 'brapi' && brapiQuota(api.brapiPlan).low;
    for (const p of save ? [] : held) {
      if (!force && fetchedToday(historyId('b3', p.asset.ticker))) continue;
      const r = await fetchB3History(p.asset.ticker, state.settings.api);
      if ('message' in r) errors.push(r);
      else out.push(mergedHistory('b3', p.asset.ticker, r.points, r.source, true));
    }
  } else {
    const held = computePositions(state.data.cryptoAssets, state.data.cryptoOps).filter((p) => p.quantity > 0);
    for (const p of held) {
      if (!force && fetchedToday(historyId('cripto', p.asset.coinId))) continue;
      const r = await fetchCryptoHistory(p.asset.coinId);
      if ('message' in r) errors.push({ ...r, ticker: p.asset.symbol });
      else out.push(mergedHistory('cripto', p.asset.coinId, r.points, r.source, true));
    }
  }
  await saveHistoryLocal(out);
  errors.push(...(await refreshIndices(force)));
  return { updated: out.length, errors };
}

// ---------- cripto ----------
export async function refreshCryptoQuotes(): Promise<{ updated: number; errors: FetchError[] }> {
  const assets = state.data.cryptoAssets;
  if (!assets.length) return { updated: 0, errors: [] };
  const { quotes, errors } = await fetchCryptoQuotes(assets.map((a) => a.coinId));
  const fetchedAt = nowISOTime();
  const updated = assets.flatMap((a) => {
    const q = quotes.find((x) => x.coinId === a.coinId);
    return q ? [{ ...a, quote: { priceCents: q.priceCents, time: q.time, fetchedAt, source: 'CoinGecko', changePct: q.changePct } }] : [];
  });
  if (updated.length) await upsert('cryptoAssets', updated);
  await addQuotePoints('cripto', quotes.map((q) => ({ symbol: q.coinId, priceCents: q.priceCents, time: q.time })), 'CoinGecko');
  return { updated: updated.length, errors: errors.map((e) => ({ ...e, ticker: assets.find((a) => a.coinId === e.ticker)?.symbol ?? e.ticker })) };
}

export async function saveCryptoOperation(op: CryptoOperation): Promise<string | null> {
  const all = [...state.data.cryptoOps.filter((o) => o.id !== op.id), op];
  if (!operationsAreValid(all).ok) return 'Venda maior que a quantidade em carteira nessa data.';
  await upsert('cryptoOps', op);
  return null;
}
export async function deleteCryptoOperation(id: string): Promise<string | null> {
  if (!operationsAreValid(state.data.cryptoOps.filter((o) => o.id !== id)).ok) return 'Não dá para excluir: há uma venda posterior que depende desta compra.';
  await remove('cryptoOps', id);
  return null;
}
export async function deleteCryptoAsset(id: string): Promise<void> {
  await remove('cryptoOps', state.data.cryptoOps.filter((o) => o.assetId === id).map((o) => o.id));
  await remove('cryptoAssets', id);
}

export async function refreshDividends(): Promise<{ added: number; errors: FetchError[] }> {
  const attempt = new Date().toISOString();
  let fetched: { events: DividendEvent[]; errors: FetchError[] };
  try {
    fetched = await fetchDividends(state.data.assets, state.settings.api);
  } catch (e) {
    fetched = { events: [], errors: state.data.assets.map((a) => ({ ticker: a.ticker, message: e instanceof Error ? e.message : 'falha na busca' })) };
  }
  const { events, errors } = fetched;
  // fonte fora do ar = nenhum ativo respondeu; os proventos já salvos não são tocados
  const allFailed = state.data.assets.length > 0 && errors.length >= state.data.assets.length && events.length === 0 && resolveDividendProvider(state.settings.api) !== 'manual';
  const health: DivHealth = allFailed ? { ...state.divHealth, lastAttempt: attempt, downSince: state.divHealth.downSince ?? attempt, lastError: errors[0]?.message } : { lastAttempt: attempt, lastOkAt: attempt };
  set({ divHealth: health });
  await db.setMeta(DIV_HEALTH_META, health).catch(() => undefined);
  if (allFailed) return { added: 0, errors };
  const firstTime = !state.settings.api.lastDividendRefresh;
  const failed = new Set(errors.map((e) => e.ticker));
  const covered = state.data.assets.filter((a) => !failed.has(a.ticker)).map((a) => a.id);
  const sourceName = events[0]?.sourceName ?? (resolveDividendProvider(state.settings.api) === 'yahoo' ? 'Yahoo Finance (não oficial)' : 'brapi.dev');
  const res = mergeEvents(state.data.dividends, events, { coveredAssetIds: covered, sourceName, today: state.today });
  if (res.toUpsert.length) await upsert('dividends', res.toUpsert);
  await updateSettings({ api: { ...state.settings.api, lastDividendRefresh: nowISOTime() } });
  const prefs = state.settings.notifications;
  if (!firstTime && prefs.enabled && prefs.types.dividendAnnounced) {
    const today = state.today;
    const notify = async (e: DividendEvent, title: (t: string) => string) => {
      const asset = state.data.assets.find((a) => a.id === e.assetId);
      if (!asset) return;
      const qty = quantityAt(state.data.operations, e.assetId, e.dataCom ?? today);
      const recent = e.paymentDate ? e.paymentDate >= today : !!e.dataCom && e.dataCom >= today;
      if (qty <= 0 || !recent) return;
      const total = Math.round(e.ratePerUnit * qty * 100 * (e.kind === 'jcp' ? 0.85 : 1));
      await fireOnce({ key: `div-new:${e.key}:${e.paymentDate ?? ''}`, title: title(asset.ticker), body: `${formatBRL(total)} para você${e.paymentDate ? `, pagamento em ${e.paymentDate.split('-').reverse().slice(0, 2).join('/')}` : ' (data de pagamento ainda não divulgada)'}.`, channel: 'dividendos' });
    };
    for (const e of res.added) await notify(e, (t) => `${t} anunciou ${e.kind === 'rendimento' ? 'rendimentos' : e.kind === 'jcp' ? 'JCP' : 'dividendos'}`);
    for (const e of res.dateAnnounced) await notify(e, (t) => `${t}: data de pagamento divulgada`);
  }
  if (!firstTime && prefs.enabled && prefs.types.dividendChanged) {
    const tk = (id: string) => state.data.assets.find((a) => a.id === id)?.ticker ?? '';
    for (const c of res.changed) await fireOnce({ key: `div-chg:${c.event.id}:${c.text}`, title: `${tk(c.event.assetId)}: provento alterado`, body: `A fonte corrigiu: ${c.text}.`, channel: 'dividendos' });
    for (const e of res.missing) await fireOnce({ key: `div-miss:${e.id}`, title: `${tk(e.assetId)}: provento sumiu da fonte`, body: 'Pode ter sido cancelado ou corrigido. Confira na aba Dividendos.', channel: 'dividendos' });
  }
  return { added: res.added.length, errors };
}

/**
 * Confirmação pelo extrato: liga cada provento a receber ao crédito correspondente já lançado ou importado.
 * Também desfaz a confirmação quando o crédito ligado deixa de existir (ex.: importação desfeita). Nada é apagado.
 */
export async function reconcileDividends(): Promise<number> {
  const now = new Date().toISOString();
  const txIds = new Set(state.data.transactions.map((t) => t.id));
  const orphans = state.data.dividends.filter((d) => d.receivedAt && d.receivedTxId && !txIds.has(d.receivedTxId));
  if (orphans.length) {
    await upsert('dividends', orphans.map((d) => ({ ...d, receivedAt: undefined, receivedTxId: undefined, confirmedBy: undefined, revisions: [...(d.revisions ?? []), { at: now, source: 'app', text: 'confirmação desfeita: o lançamento do recebimento foi apagado' }] })));
  }
  const matches = matchReceipts(state.data, state.today);
  if (!matches.length) return 0;
  const evs = matches.map((m) => {
    const ev = state.data.dividends.find((d) => d.id === m.eventId)!;
    const tx = state.data.transactions.find((t) => t.id === m.txId)!;
    return { ...ev, receivedAt: tx.date, receivedTxId: tx.id, confirmedBy: 'extrato' as const, revisions: [...(ev.revisions ?? []), { at: now, source: 'extrato', text: `pago: confirmado pelo lançamento "${tx.description}" de ${tx.date.split('-').reverse().join('/')}` }] };
  });
  await upsert('dividends', evs);
  // crédito importado sem categoria: passa a contar como provento
  const retag = matches.map((m) => state.data.transactions.find((t) => t.id === m.txId)!).filter((t) => t.categoryId === 'outros_rend').map((t) => ({ ...t, categoryId: 'dividendos' }));
  if (retag.length) await upsert('transactions', retag);
  const prefs = state.settings.notifications;
  if (prefs.enabled && prefs.types.dividendChanged) {
    for (const e of evs) {
      const asset = state.data.assets.find((a) => a.id === e.assetId);
      await fireOnce({ key: `div-ok:${e.id}`, title: `Provento confirmado: ${asset?.ticker ?? ''}`, body: 'O crédito apareceu no seu extrato. Já conta como recebido.', channel: 'dividendos' });
    }
  }
  return evs.length;
}

export async function cancelDividend(id: string): Promise<void> {
  const e = state.data.dividends.find((d) => d.id === id);
  if (e && !e.cancelledAt && !e.receivedAt) await upsert('dividends', cancelEvent(e, 'usuario'));
}
export async function reactivateDividend(id: string): Promise<void> {
  const e = state.data.dividends.find((d) => d.id === id);
  if (e?.cancelledAt) await upsert('dividends', reactivateEvent(e));
}

/** Confirma que o provento caiu na conta. Se o crédito já está lançado (ex.: veio no extrato), liga a ele; senão, registra a receita. */
export async function confirmDividend(eventId: string, accountId?: string): Promise<void> {
  const row = dividendRows(state.data, state.today).find((r) => r.event.id === eventId);
  if (!row || row.event.receivedAt || row.event.cancelledAt) return;
  const existing = findReceiptFor(state.data, eventId, state.today);
  if (existing) {
    await upsert('dividends', { ...row.event, receivedAt: existing.date, receivedTxId: existing.id, confirmedBy: 'extrato', revisions: [...(row.event.revisions ?? []), { at: new Date().toISOString(), source: 'você', text: `pago: ligado ao lançamento "${existing.description}" que já existia` }] });
    return;
  }
  const date = row.event.paymentDate && row.event.paymentDate <= state.today ? row.event.paymentDate : state.today;
  const tx: Transaction = { id: uid('t_'), type: 'income', kind: 'outro_rendimento', description: `${row.event.kind === 'jcp' ? 'JCP' : row.event.kind === 'rendimento' ? 'Rendimento' : 'Dividendo'} ${row.asset.ticker}`, amountCents: row.netCents, categoryId: 'dividendos', date, paymentMethod: 'transferencia', accountId: accountId ?? defaultAccountId(), status: 'paid', paidDate: date, source: 'dividend', refId: eventId, createdAt: Date.now() };
  await upsert('transactions', tx);
  await upsert('dividends', { ...row.event, receivedAt: date, receivedTxId: tx.id, confirmedBy: 'manual' });
}

// ---------- importação de extratos ----------
/**
 * Grava uma importação: guarda antes uma cópia de segurança de tudo, depois os lançamentos e o registro da importação
 * (para poder desfazer), e as regras de categoria que você ensinou na prévia.
 */
export async function applyImport(batch: ImportBatch, txs: Transaction[], rules: Settings['importRules'], opts: { safetyCopy?: boolean } = {}): Promise<void> {
  // a sincronização bancária diária não gira as cópias de segurança: só acrescenta e cada lote tem "Desfazer"
  if (opts.safetyCopy !== false) await db.createSafetyCopy('importacao', state.data, state.settings);
  await upsert('transactions', txs);
  await upsert('imports', batch);
  if (JSON.stringify(rules) !== JSON.stringify(state.settings.importRules)) await updateSettings({ importRules: rules });
}
/** Desfaz uma importação: apaga os lançamentos que ela criou (com cópia de segurança antes) e marca como desfeita. */
export async function undoImport(id: string): Promise<number> {
  const batch = state.data.imports.find((b) => b.id === id);
  if (!batch || batch.undoneAt) return 0;
  await db.createSafetyCopy('importacao', state.data, state.settings);
  const ids = state.data.transactions.filter((t) => t.importId === id).map((t) => t.id);
  await remove('transactions', ids);
  const moves = (state.data.transfers ?? []).filter((t) => t.importId === id).map((t) => t.id);
  if (moves.length) await remove('transfers', moves);
  await upsert('imports', { ...batch, undoneAt: new Date().toISOString() });
  return ids.length;
}

// ---------- conexão bancária (Meu Pluggy) ----------
export interface SyncReport { account: string; from: string; received: number; imported: number; moved?: number; pixCredit?: number; already: number; similar: number; invoice: number; pending: number; payments: number; foreign: number; error?: string }
async function saveBank(patch: Partial<BankState>): Promise<void> {
  const bank = { ...state.bank, ...patch };
  set({ bank });
  await db.setMeta(BANK_META, bank).catch(() => undefined);
}
export const bankConfigured = (): boolean => !!(state.settings.bank.clientId && state.settings.bank.clientSecret && state.settings.bank.items.length);

/** Busca na Pluggy as contas de cada banco (sem importar nada) para você vincular. */
export async function loadBankAccounts(): Promise<{ errors: string[] }> {
  const b = state.settings.bank;
  const errors: string[] = [];
  const key = await pluggyApiKey(b.clientId, b.clientSecret);
  const items: BankState['items'] = {};
  const accounts: BankState['accounts'] = [];
  for (const it of b.items) {
    try {
      const item = await getItem(key, it.itemId);
      const bankName = it.label || item.connector?.name || 'Banco';
      items[it.itemId] = { name: bankName, status: item.status, consentExpiresAt: item.consentExpiresAt, lastUpdatedAt: item.lastUpdatedAt, error: item.error?.message ?? undefined };
      for (const a of await listAccounts(key, it.itemId)) accounts.push({ ...a, bankName });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      items[it.itemId] = { name: it.label || 'Banco', status: 'ERRO', error: msg };
      errors.push(`${it.label || it.itemId}: ${msg}`);
    }
  }
  await saveBank({ items, accounts });
  return { errors };
}

/** Vincula uma conta do banco: "novo" cria conta (ou cartão) no app; ou liga a uma existente; ou ignora. */
export async function linkBankAccount(pluggyAccountId: string, choice: string): Promise<void> {
  const acc = state.bank.accounts.find((a) => a.id === pluggyAccountId);
  if (!acc) return;
  let link: Settings['bank']['links'][string];
  if (choice === 'ignorar') link = { kind: 'ignorar' };
  else if (choice.startsWith('conta:')) link = { kind: 'conta', id: choice.slice(6) };
  else if (choice.startsWith('cartao:')) link = { kind: 'cartao', id: choice.slice(7) };
  else if (acc.type === 'CREDIT' && Object.entries(state.settings.bank.links).some(([id, l]) => l.kind === 'cartao' && l.id && state.data.cards.some((c) => c.id === l.id) && state.bank.accounts.find((x) => x.id === id)?.itemId === acc.itemId)) {
    // um cartão só por banco: outro cartão do mesmo banco entra no cartão que já existe
    const same = Object.entries(state.settings.bank.links).find(([id, l]) => l.kind === 'cartao' && l.id && state.data.cards.some((c) => c.id === l.id) && state.bank.accounts.find((x) => x.id === id)?.itemId === acc.itemId)!;
    link = { kind: 'cartao', id: same[1].id };
  } else if (acc.type === 'CREDIT') {
    // o cartão é pago pela conta do mesmo banco, se ela já estiver vinculada
    const sameBank = state.bank.accounts.find((a) => a.itemId === acc.itemId && a.type !== 'CREDIT' && state.settings.bank.links[a.id]?.kind === 'conta');
    const card = newCardFor(acc, acc.bankName, uid('cd_'), (sameBank && state.settings.bank.links[sameBank.id]?.id) || defaultAccountId());
    await upsert('cards', card);
    link = { kind: 'cartao', id: card.id };
  } else {
    const account = newAccountFor(acc, acc.bankName, localDay(state.bank.items[acc.itemId]?.lastUpdatedAt), uid('ac_'));
    await upsert('accounts', account);
    link = { kind: 'conta', id: account.id };
  }
  await updateSettings({ bank: { ...state.settings.bank, links: { ...state.settings.bank.links, [pluggyAccountId]: link } } });
}

/**
 * Sincroniza: para cada conta vinculada, busca as transações novas e importa pelo mesmo caminho da importação de
 * extrato (sem duplicar, com categorias e "Desfazer"). O que a prévia marcaria para conferir fica de fora.
 * Um banco com erro não impede os outros.
 */
export async function syncBank(): Promise<{ imported: number; accounts: number; errors: string[] }> {
  const attempt = new Date().toISOString();
  const errors: string[] = [];
  let imported = 0, accountsDone = 0;
  try {
    const loaded = await loadBankAccounts();
    errors.push(...loaded.errors);
    await ensureLinkedCards();
    await mergeBankCards();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await saveBank({ lastAttempt: attempt, error: msg });
    return { imported: 0, accounts: 0, errors: [msg] };
  }
  const b = state.settings.bank;
  const key = await pluggyApiKey(b.clientId, b.clientSecret);
  const cardsSynced = state.bank.accounts.some((a) => b.links[a.id]?.kind === 'cartao');
  const lastByAcc = { ...state.bank.lastSyncByAccount };
  const report: SyncReport[] = [];
  const bills: NonNullable<BankState['bills']> = { ...(state.bank.bills ?? {}) };
  const billPays: BankBillPayment[] = [];
  for (const acc of state.bank.accounts) {
    const target = targetFor(b.links[acc.id]);
    if (!target) continue;
    const name = `${acc.bankName} · ${acc.marketingName || acc.name}`;
    const from = syncFrom(lastByAcc[acc.id], b.historyDays, state.today);
    try {
      const txs = await listTransactions(key, acc.id, from);
      // cartão: a fatura de cada compra vem do banco (billId → vencimento); sem isso, o app usa o dia de fechamento
      let billDue: Record<string, ISODate> = {};
      if (acc.type === 'CREDIT') {
        try {
          const list = await listBills(key, acc.id);
          bills[acc.id] = list.filter((x) => typeof x.dueDate === 'string').map((x) => ({ id: x.id, dueDate: x.dueDate.slice(0, 10), closingDate: x.billClosingDate ? x.billClosingDate.slice(0, 10) : undefined, totalCents: Math.round((x.totalAmount ?? 0) * 100) }));
          billDue = Object.fromEntries(bills[acc.id].map((x) => [x.id, x.dueDate]));
          // dias de fechamento e vencimento do cartão pela última fatura do banco (o que vem no cadastro do cartão pode estar desatualizado)
          if (target.kind === 'cartao') await syncCardDays(target.cardId, bills[acc.id]);
        } catch {
          /* sem faturas: segue pelo dia de fechamento */
        }
      }
      const st = toStatement(acc, txs, billDue);
      if (target.kind === 'cartao') await fixCardDueDates(target.cardId, st.rows);
      // 1.29.3 (D4): pagamento da fatura informado pelo banco fica só como comprovante (nunca vira lançamento)
      if (target.kind === 'cartao') billPays.push(...st.payments.map((p) => ({ ...p, side: 'cartao' as const, cardId: target.cardId, at: attempt })));
      const pre = autoSelect(applyBankCategories(buildPreview(st, target, state.data, state.settings)), cardsSynced);
      const pixCredit = target.kind === 'conta' && cardsSynced ? pixOnCreditPairs(pre) : new Set<string>();
      const preview = pre.map((r) => (pixCredit.has(r.key) ? { ...r, include: false } : r));
      if (target.kind === 'conta') billPays.push(...accountBillPayments(preview).map((p) => ({ ...p, side: 'conta' as const, accountId: target.accountId, at: attempt })));
      const count = (f: string) => preview.filter((r) => r.flag === f && !r.include).length;
      const id = uid('imp_');
      // entre contas suas e aplicação/resgate de investimento: viram transferência (mexem no saldo, não em receitas/despesas)
      const moves: Transfer[] = [];
      const rows = preview.map((r) => {
        const kind = target.kind === 'conta' && r.include ? neutralKind(r.row.bankCategory, r.row.description) : null;
        if (!kind || target.kind !== 'conta') return r;
        const ignoredFit = !!r.row.fitId && (state.settings.bank.ignored ?? []).some((x) => x.fitId === r.row.fitId);
        if (!ignoredFit && !(r.row.fitId && (state.data.transfers ?? []).some((t) => t.fitId === r.row.fitId))) {
          const out = r.type === 'expense';
          moves.push({ id: uid('tr_'), fromAccountId: out ? target.accountId : '', toAccountId: out ? '' : target.accountId, amountCents: r.amountCents, date: r.row.date, note: r.row.description.slice(0, 80), kind, importId: id, fitId: r.row.fitId, createdAt: Date.now() + moves.length });
        }
        return { ...r, include: false };
      });
      const built = buildTransactions(rows, target, state.data, id, () => uid('t_'), state.today);
      if (built.length || moves.length) {
        if (moves.length) await upsert('transfers', moves);
        await applyImport(makeBatch(id, `Meu Pluggy · ${acc.bankName} · ${acc.marketingName || acc.name}`, st, target, rows), built, state.settings.importRules ?? [], { safetyCopy: false });
        imported += built.length + moves.length;
      }
      report.push({ account: name, from, received: txs.length, imported: built.length, moved: moves.length, pixCredit: pixCredit.size, already: count('importado') + count('repetido'), similar: count('possivel'), invoice: count('fatura'), ...st.skipped });
      // Banco ainda sem transações (o Meu Pluggy pode estar coletando): não avança a data, para o histórico vir depois.
      if (txs.length || lastByAcc[acc.id]) lastByAcc[acc.id] = attempt;
      accountsDone++;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      report.push({ account: name, from, received: 0, imported: 0, already: 0, similar: 0, invoice: 0, pending: 0, payments: 0, foreign: 0, error: msg });
      errors.push(`${name}: ${msg}`);
    }
  }
  // investimentos de cada banco (foto das posições; um banco com erro não apaga o que já estava salvo)
  const investReport: NonNullable<BankState['investReport']> = [];
  for (const it of b.items) {
    const bankName = it.label || state.bank.items[it.itemId]?.name || 'Banco';
    try {
      const got = await listInvestments(key, it.itemId);
      const prev = (state.data.bankInvestments ?? []).filter((x) => x.itemId === it.itemId);
      const { list, skippedForeign } = mergeInvestments(prev, got, it.itemId, bankName, state.data, attempt);
      const gone = prev.filter((p) => !list.some((x) => x.id === p.id)).map((p) => p.id);
      if (gone.length) await remove('bankInvestments', gone);
      if (list.length) await upsert('bankInvestments', list);
      investReport.push({ bank: bankName, count: list.length, foreign: skippedForeign });
    } catch (e) {
      investReport.push({ bank: bankName, count: 0, foreign: 0, error: e instanceof Error ? e.message : String(e) });
    }
  }
  await repairInstallments();
  await autoPayBankCards();
  await reconcileSalaryNow();
  await saveBank({ bills, investReport, report, lastAttempt: attempt, lastSyncByAccount: lastByAcc, ...(errors.length && !accountsDone ? { error: errors[0] } : { lastOkAt: attempt, error: undefined }) });
  if (billPays.length) {
    const cur = billsState();
    const merged = mergeBillPayments(cur.payments, billPays, state.today);
    if (merged.map((p) => p.fitId).join() !== cur.payments.map((p) => p.fitId).join()) await updateSettings({ bills: { ...billsState(), payments: merged } });
  }
  await recognizeBillPayments();
  return { imported, accounts: accountsDone, errors };
}

/** Acerta fechamento e vencimento do cartão pela fatura mais recente informada pelo banco; refaz o vencimento das compras sem fatura do banco. */
async function syncCardDays(cardId: string, list: { dueDate: ISODate; closingDate?: ISODate }[]): Promise<void> {
  const card = state.data.cards.find((c) => c.id === cardId);
  const last = [...list].filter((b) => b.closingDate).sort((a, b) => b.dueDate.localeCompare(a.dueDate))[0];
  if (!card || !last?.closingDate) return;
  const closingDay = Number(last.closingDate.slice(8, 10));
  const dueDay = Number(last.dueDate.slice(8, 10));
  if (card.closingDay === closingDay && card.dueDay === dueDay) return;
  const fixed = { ...card, closingDay, dueDay };
  await upsert('cards', fixed);
  // compras pendentes que o banco ainda não pôs em fatura: vencimento recalculado com os dias certos
  const known = new Set(list.map((b) => b.dueDate));
  const cards = state.data.cards.map((c) => (c.id === cardId ? fixed : c));
  const upd = state.data.transactions.filter((t) => t.cardId === cardId && t.status === 'pending' && t.type === 'expense' && (!t.dueDate || !known.has(t.dueDate))).map((t) => ({ ...t, dueDate: dueForCardPurchase(fixed, t, { ...state.data, cards }) }));
  if (upd.length) await upsert('transactions', upd);
}

/**
 * Lançamentos do cartão já importados que o banco passou para outra fatura (ex.: fatura que fechou, parcela futura):
 * acerta o vencimento e a situação (paga se a fatura já venceu, pendente se não). Nada é apagado.
 */
async function fixCardDueDates(cardId: string, rows: { fitId?: string; dueDate?: ISODate }[]): Promise<void> {
  const card = state.data.cards.find((c) => c.id === cardId);
  const byFit = new Map(rows.filter((r) => r.fitId && r.dueDate).map((r) => [r.fitId!, r.dueDate!]));
  if (!byFit.size) return;
  const today = state.today;
  const upd = state.data.transactions.flatMap((t) => {
    const due = t.cardId === cardId && t.fitId ? byFit.get(t.fitId) : undefined;
    if (!due || t.dueDate === due) return [];
    if (t.type === 'income') return [{ ...t, dueDate: due }];
    return [due < today ? { ...t, dueDate: due, status: 'paid' as const, paidDate: due, accountId: card?.accountId } : { ...t, dueDate: due, status: 'pending' as const, paidDate: undefined, accountId: undefined }];
  });
  if (upd.length) await upsert('transactions', upd);
}

/** Soma um câmbio na conta em dólar escolhida (valor em centavos de dólar informado ou estimado pela PTAX). */
export async function applyCambio(transferId: string, holdingId: string, usdCents: number): Promise<void> {
  const tr = (state.data.transfers ?? []).find((x) => x.id === transferId);
  const h = (state.data.usdHoldings ?? []).find((x) => x.id === holdingId);
  if (!tr || !h || usdCents <= 0) return;
  await upsert('usdHoldings', { ...h, balanceUsdCents: Math.round((h.balanceUsdCents ?? 0) + usdCents), updatedAt: new Date().toISOString() });
  await upsert('transfers', { ...tr, usdApplied: true });
}
export async function dismissCambio(transferId: string): Promise<void> {
  const tr = (state.data.transfers ?? []).find((x) => x.id === transferId);
  if (tr) await upsert('transfers', { ...tr, usdApplied: true });
}

/** Conta (ou não) um investimento do banco no patrimônio. A escolha fica guardada nas próximas sincronizações. */
export async function setBankInvestmentCounted(id: string, counted: boolean): Promise<void> {
  const inv = (state.data.bankInvestments ?? []).find((x) => x.id === id);
  if (inv) await upsert('bankInvestments', { ...inv, counted, countedReason: 'voce' });
}

/**
 * A conta do app passa a começar com o saldo do banco (soma das contas do banco ligadas a ela), no dia seguinte à
 * última atualização da Pluggy. Nada é apagado: o histórico continua nos relatórios, só deixa de mexer no saldo de hoje.
 */
export async function startAccountAtBankBalance(appAccountId: string): Promise<void> {
  const acc = state.data.accounts.find((a) => a.id === appAccountId);
  if (!acc) return;
  const linked = state.bank.accounts.filter((a) => { const l = state.settings.bank.links[a.id]; return l?.kind === 'conta' && l.id === appAccountId; });
  if (!linked.length) return;
  const cents = linked.reduce((s, a) => s + Math.round(a.balance * 100), 0);
  const days = linked.map((a) => localDay(state.bank.items[a.itemId]?.lastUpdatedAt)).sort();
  const balanceDay = days[days.length - 1];
  await db.createSafetyCopy('importacao', state.data, state.settings);
  await upsert('accounts', { ...acc, initialCents: cents, initialDate: addDays(balanceDay, 1) });
}

/**
 * Refaz o que veio pela conexão com as regras novas: desfaz as importações do Meu Pluggy (com cópia de segurança
 * antes) e busca de novo o histórico escolhido. Lançamentos que você criou à mão não são tocados.
 */
export async function reimportBank(): Promise<{ imported: number; accounts: number; errors: string[] }> {
  await db.createSafetyCopy('importacao', state.data, state.settings);
  for (const b of state.data.imports.filter((x) => !x.undoneAt && x.fileName.startsWith('Meu Pluggy'))) {
    const ids = state.data.transactions.filter((t) => t.importId === b.id).map((t) => t.id);
    if (ids.length) await remove('transactions', ids);
    const moves = (state.data.transfers ?? []).filter((t) => t.importId === b.id).map((t) => t.id);
    if (moves.length) await remove('transfers', moves);
    await upsert('imports', { ...b, undoneAt: new Date().toISOString() });
  }
  await saveBank({ lastSyncByAccount: {} });
  return syncBank();
}

/** Sincroniza sozinho ao abrir o app (Android), no máximo a cada 12 h, se houver conta vinculada. */
export async function autoSyncBank(now = Date.now()): Promise<boolean> {
  if (!bankConfigured() || !Object.values(state.settings.bank.links).some((l) => l.kind !== 'ignorar')) return false;
  const last = state.bank.lastAttempt ? Date.parse(state.bank.lastAttempt) : 0;
  if (now - last < AUTO_BANK_HOURS * 3_600_000) return false;
  try {
    await syncBank();
  } catch {
    /* registrado em bank.error */
  }
  return true;
}

/** Remove a conexão deste aparelho: apaga as credenciais do cofre e os vínculos. Os lançamentos já importados ficam. */
export async function disconnectBank(): Promise<void> {
  forgetPluggyKey();
  // investimentos do banco são só uma foto da conexão: saem junto (nada que você lançou é tocado)
  const invIds = (state.data.bankInvestments ?? []).map((x) => x.id);
  if (invIds.length) await remove('bankInvestments', invIds);
  await updateSettings({ bank: { ...DEFAULT_SETTINGS.bank } });
  await saveBank({ items: {}, accounts: [], lastSyncByAccount: {}, report: undefined, error: undefined, lastAttempt: undefined, lastOkAt: undefined });
}

// ---------- metas ----------
export async function moveGoal(goal: Goal, amountCents: number, date: ISODate, accountId?: string, note?: string): Promise<string | null> {
  const acc = goalProgress(goal, state.data.goalMoves, state.today).accumulatedCents;
  if (acc + amountCents < 0) return 'Retirada maior que o valor guardado.';
  await upsert('goalMoves', { id: uid('gm_'), goalId: goal.id, amountCents, date, accountId, note, createdAt: Date.now() });
  return null;
}
export async function deleteGoal(id: string): Promise<void> {
  await remove('goalMoves', state.data.goalMoves.filter((m) => m.goalId === id).map((m) => m.id));
  await remove('goals', id);
}

// ---------- backup / reset ----------
/**
 * Substitui todos os dados do aparelho pelos informados (restauração de backup ou de uma cópia de segurança).
 * Antes de substituir, guarda uma cópia do que existe agora, para a operação poder ser desfeita.
 */
export async function restoreAll(data: AppData, settings: Omit<Settings, 'security'>, reason: db.SafetyReason = 'restauracao'): Promise<void> {
  await db.createSafetyCopy(reason, state.data, state.settings);
  // configurações do arquivo completadas com os padrões (backups antigos não têm as opções novas);
  // o PIN é o deste aparelho, e um token/chave já configurado aqui não é apagado por um arquivo que não o traz
  const merged = db.mergeSettings(settings as Partial<Settings>);
  const current = extractSecrets(state.settings);
  const full: Settings = {
    ...merged,
    api: { ...merged.api, brapiToken: merged.api.brapiToken || current.brapiToken },
    ai: { ...merged.ai, apiKey: merged.ai.apiKey || current.aiApiKey },
    bank: { ...merged.bank, clientId: merged.bank.clientId || current.pluggyClientId, clientSecret: merged.bank.clientSecret || current.pluggyClientSecret },
    security: state.settings.security,
    onboarded: true,
  };
  const d = { ...emptyData(), ...data };
  // para a sincronização: o que sumiu com a restauração precisa ser apagado também nos outros aparelhos
  const removed = DATA_KEYS.flatMap((name) => {
    const kept = new Set((d[name] as { id: string }[]).map((x) => x.id));
    return (state.data[name] as { id: string }[]).filter((x) => !kept.has(x.id)).map((x) => ({ collection: name as string, id: x.id }));
  });
  await db.replaceEverything(d, await settingsForDb(full));
  set({ data: d, settings: full });
  await markAllDirty(removed);
  applyTheme(full.theme);
  await rollDay();
}

/** Volta os dados para uma das cópias de segurança automáticas. O estado atual também é guardado antes. */
export async function restoreSafetyCopy(id: string): Promise<boolean> {
  const copy = await db.getSafetyCopy(id);
  if (!copy) return false;
  await restoreAll(copy.data, copy.settings);
  return true;
}

export async function wipeAll(): Promise<void> {
  const d = emptyData();
  await clearSecrets();
  await db.clearSafetyCopies();
  // sai da nuvem neste aparelho (a cópia da nuvem não é apagada) e zera o controle de sincronização
  await secureRemove('cloud_session');
  await secureRemove('vault_key');
  sync = emptySyncState();
  await db.replaceEverything(d, DEFAULT_SETTINGS);
  await db.setMeta(SYNC_META, sync);
  forgetPluggyKey();
  await db.setMeta(BANK_META, { items: {}, accounts: [], lastSyncByAccount: {} });
  set({ data: d, settings: DEFAULT_SETTINGS, locked: false, bank: { items: {}, accounts: [], lastSyncByAccount: {} } });
  applyTheme('dark');
}

/** Parcelas do cartão vindas do banco: cada uma na sua fatura (cópia de segurança antes, se algo mudar). */
export async function repairInstallments(): Promise<number> {
  const fix = repairCardInstallments(state.data, state.today);
  if (!fix.length) return 0;
  await db.createSafetyCopy('importacao', state.data, state.settings);
  await upsert('transactions', fix);
  return fix.length;
}

/**
 * Cartão vinculado na conexão bancária que não existe mais no app (apagado ou nunca chegou deste aparelho):
 * é recriado com o mesmo código, pelos dados do banco, para as compras voltarem a entrar no cartão.
 */
export async function ensureLinkedCards(): Promise<number> {
  const links = state.settings.bank.links ?? {};
  const missing = Object.entries(links).filter(([, l]) => l.kind === 'cartao' && l.id && !state.data.cards.some((c) => c.id === l.id));
  const cards = missing.map(([accId, l]) => {
    const acc = state.bank.accounts.find((a) => a.id === accId);
    const sameBank = acc ? state.bank.accounts.find((a) => a.itemId === acc.itemId && a.type !== 'CREDIT' && links[a.id]?.kind === 'conta') : undefined;
    const pay = (sameBank && links[sameBank.id]?.id) || defaultAccountId();
    return acc ? newCardFor(acc, acc.bankName, l.id!, pay) : { id: l.id!, name: 'Cartão do banco', closingDay: 1, dueDay: 10, accountId: pay };
  });
  if (cards.length) await upsert('cards', cards);
  return cards.length;
}

/** Um cartão só por banco: junta cartões repetidos do mesmo banco no cartão ligado à conexão (cópia de segurança antes). */
export async function mergeBankCards(): Promise<number> {
  const { map, links } = planCardMerge(state.data, state.settings.bank.links, state.bank.accounts);
  if (!map.size) return 0;
  await db.createSafetyCopy('importacao', state.data, state.settings);
  const to = (id?: string) => (id && map.has(id) ? map.get(id)! : id);
  const txs = state.data.transactions.filter((t) => t.cardId && map.has(t.cardId)).map((t) => ({ ...t, cardId: to(t.cardId) }));
  const recs = state.data.recurrences.filter((r) => r.cardId && map.has(r.cardId)).map((r) => ({ ...r, cardId: to(r.cardId) }));
  const imps = state.data.imports.filter((b) => b.cardId && map.has(b.cardId)).map((b) => ({ ...b, cardId: to(b.cardId) }));
  if (txs.length) await upsert('transactions', txs);
  if (recs.length) await upsert('recurrences', recs);
  if (imps.length) await upsert('imports', imps);
  if (JSON.stringify(links) !== JSON.stringify(state.settings.bank.links)) await updateSettings({ bank: { ...state.settings.bank, links } });
  await remove('cards', [...map.keys()].filter((id) => state.data.cards.some((c) => c.id === id)));
  return map.size;
}

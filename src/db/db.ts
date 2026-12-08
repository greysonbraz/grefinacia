import { openDB, type IDBPDatabase } from 'idb';
import type { AppData, CollectionName, SalaryLink, SalaryVariant, Settings, ThirteenthMark } from '../lib/types';
import { DATA_KEYS, DEFAULT_SETTINGS, emptyData } from '../lib/defaults';
import { withoutSecrets } from '../lib/secretFields';

const DB_NAME = 'grefinacia';
/**
 * Versão da ESTRUTURA do banco (quais "gavetas" existem). Regra fixa: uma versão nova só cria o que falta,
 * nunca apaga nem recria uma gaveta existente. Assim atualizar o app nunca perde dados.
 *   1 — coleções de dados + meta
 *   2 — + "safety" (cópias de segurança automáticas guardadas no aparelho)
 *   3 — + "transfers" (transferências entre contas)
 *   4 — + "cryptoAssets", "cryptoOps" (carteira de cripto) e "marketHistory" (histórico de preços e índices)
 *   5 — + "imports" (importações de extratos)
 *   6 — + "bankInvestments" (investimentos lidos do banco pela conexão)
 *   7 — + "usdHoldings" (dinheiro e investimentos em dólar)
 */
export const DB_VERSION = 7;
const SAFETY = 'safety';
/** Quantas cópias automáticas ficam guardadas; a mais antiga sai quando entra uma nova. */
export const MAX_SAFETY_COPIES = 3;

export type SafetyReason = 'atualizacao' | 'restauracao' | 'importacao' | 'sincronizacao' | 'exclusao' | 'fatura' | 'salario';

/** Retrato completo dos dados, guardado no próprio aparelho antes de uma operação que substitui ou transforma tudo. */
export interface SafetyCopy {
  id: string;
  createdAt: string; // data e hora ISO
  reason: SafetyReason;
  records: number; // quantos registros a cópia tem (para mostrar na tela)
  data: AppData;
  settings: Omit<Settings, 'security'>; // sem o PIN e sem segredos
}
export type SafetyCopyInfo = Omit<SafetyCopy, 'data' | 'settings'>;

let dbp: Promise<IDBPDatabase> | null = null;
/** Versão que o banco tinha antes de ser atualizado nesta abertura (null se não houve atualização). */
let upgradedFrom: number | null = null;

export function getDB(): Promise<IDBPDatabase> {
  if (!dbp) {
    dbp = openDB(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion) {
        for (const name of DATA_KEYS) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
        if (!db.objectStoreNames.contains(SAFETY)) db.createObjectStore(SAFETY, { keyPath: 'id' });
        if (oldVersion >= 1) upgradedFrom = oldVersion;
      },
    });
  }
  return dbp;
}

/** Fecha a conexão (usado em testes). */
export async function closeDB(): Promise<void> {
  if (dbp) (await dbp).close();
  dbp = null;
  upgradedFrom = null;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Variações aprendidas do pagador do salário (1.29.3, parte 2): só entradas completas, no máximo 50. */
function cleanVariants(list: unknown): SalaryVariant[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const ok = list.filter((v): v is SalaryVariant => !!v && typeof v === 'object' && ['id', 'key', 'label', 'month', 'txId', 'at'].every((k) => typeof (v as Record<string, unknown>)[k] === 'string' && (v as Record<string, string>)[k] !== '') && typeof (v as SalaryVariant).from === 'string' && ISO_DAY.test((v as SalaryVariant).from));
  return ok.slice(-50);
}
/** Campos opcionais da associação do salário (1.29.3, parte 2): valor que não é texto é descartado. */
function cleanLink(l: SalaryLink): SalaryLink {
  const out = { ...l };
  for (const k of ['learnedVariant', 'viaVariant', 'reviewAt', 'keptAt'] as const) if (out[k] !== undefined && (typeof out[k] !== 'string' || !out[k])) delete out[k];
  return out;
}

/** Marcações do 13º (1.29.3, parte 3): só entradas completas; campos opcionais inválidos são descartados. */
function cleanThirteenth(list: unknown): ThirteenthMark[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const str = (v: unknown) => typeof v === 'string' && v !== '';
  const ok = list.filter((m): m is ThirteenthMark => {
    if (!m || typeof m !== 'object') return false;
    const x = m as Record<string, unknown>;
    return str(x.id) && str(x.txId) && str(x.at) && typeof x.label === 'string' && (x.parcel === 1 || x.parcel === 2)
      && Number.isInteger(x.year) && Number.isFinite(x.amountCents) && typeof x.date === 'string' && ISO_DAY.test(x.date);
  });
  return ok.map((m) => {
    const out = { ...m };
    for (const k of ['fitId', 'payerKey', 'undoneAt'] as const) if (out[k] !== undefined && (typeof out[k] !== 'string' || !out[k])) delete out[k];
    return out;
  }).slice(-60);
}

const isDay = (v: unknown): v is string => typeof v === 'string' && ISO_DAY.test(v);
const optStr = <T extends object>(o: T, keys: (keyof T)[]): T => {
  const out = { ...o };
  for (const k of keys) if (out[k] !== undefined && (typeof out[k] !== 'string' || !out[k])) delete out[k];
  return out;
};
const PAID_VIA = ['app', 'vencimento', 'desfeito', 'banco'];
const REVIEW_ACTIONS = ['manter', 'desfazer', 'paga', 'parcial', 'nao_paga', 'banco', 'reabrir'];
const ANSWERS = ['paga', 'parcial', 'nao_paga', 'banco'];

/**
 * Revisão das faturas (1.29.3, Parte 5): descarta o que estiver torto (backup antigo não tem nada disso) e limita o
 * tamanho. Histórico: últimos 400 registros; faturas desfeitas: 120; comprovantes do banco: 200.
 */
export function cleanBillsReview(v: unknown): Settings['bills'] {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const x = v as Record<string, unknown>;
  const str = (s: unknown) => typeof s === 'string' && s.length > 0;
  const cents = (c: unknown) => Number.isInteger(c);
  const review = (Array.isArray(x.review) ? x.review : []).filter((e) => {
    if (!e || typeof e !== 'object') return false;
    const r = e as Record<string, unknown>;
    return str(r.id) && str(r.at) && REVIEW_ACTIONS.includes(r.action as string) && (r.scope === 'compra' || r.scope === 'fatura') && str(r.cardId) && isDay(r.dueDate) && Array.isArray(r.items);
  }).map((e) => {
    const r = optStr(e as NonNullable<Settings['bills']>['review'][number], ['evidenceFitId', 'revertedAt']);
    const items = r.items.filter((i) => i && str(i.txId) && typeof i.description === 'string' && cents(i.amountCents) && (i.status === 'paid' || i.status === 'pending')).map((i) => {
      const o = optStr(i, ['accountId']);
      if (o.paidDate !== undefined && !isDay(o.paidDate)) delete o.paidDate;
      if (o.paidVia !== undefined && !PAID_VIA.includes(o.paidVia)) delete o.paidVia;
      return o;
    });
    return { ...r, items };
  }).slice(-400);
  const undone = (Array.isArray(x.undone) ? x.undone : []).filter((e) => {
    if (!e || typeof e !== 'object') return false;
    const r = e as Record<string, unknown>;
    return str(r.id) && str(r.cardId) && isDay(r.dueDate) && str(r.at);
  }).map((e) => {
    const r = optStr(e as NonNullable<Settings['bills']>['undone'][number], ['answeredAt', 'accountId', 'evidenceFitId', 'seenAt']);
    if (r.answer !== undefined && !ANSWERS.includes(r.answer)) delete r.answer;
    if (r.paidDate !== undefined && !isDay(r.paidDate)) delete r.paidDate;
    return r;
  }).slice(-120);
  const payments = (Array.isArray(x.payments) ? x.payments : []).filter((e) => {
    if (!e || typeof e !== 'object') return false;
    const r = e as Record<string, unknown>;
    return str(r.fitId) && (r.side === 'cartao' || r.side === 'conta') && isDay(r.date) && cents(r.amountCents) && (r.amountCents as number) > 0 && typeof r.description === 'string' && str(r.at);
  }).map((e) => optStr(e as NonNullable<Settings['bills']>['payments'][number], ['cardId', 'accountId'])).slice(-200);
  return { review, undone, payments };
}

/** Completa configurações salvas (ou vindas de um backup antigo) com os padrões do que ainda não existia. */
export function mergeSettings(saved: Partial<Settings> | undefined): Settings {
  const s = saved ?? {};
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    security: { ...DEFAULT_SETTINGS.security, ...s.security },
    salary: {
      ...DEFAULT_SETTINGS.salary,
      ...s.salary,
      bank: s.salary?.bank && typeof s.salary.bank.key === 'string' && s.salary.bank.key ? { ...s.salary.bank, doc: typeof s.salary.bank.doc === 'string' && /^\d{11,14}$/.test(s.salary.bank.doc) ? s.salary.bank.doc : undefined, variants: cleanVariants(s.salary.bank.variants) } : undefined,
      dismissedKeys: Array.isArray(s.salary?.dismissedKeys) ? s.salary.dismissedKeys.filter((x) => typeof x === 'string').slice(-100) : [],
      links: Array.isArray(s.salary?.links) ? s.salary.links.filter((l) => l && typeof l.month === 'string' && typeof l.txId === 'string' && Number.isFinite(l.amountCents) && Number.isFinite(l.forecastCents)).map(cleanLink).slice(-240) : [],
      notSalaryTxIds: Array.isArray(s.salary?.notSalaryTxIds) ? s.salary.notSalaryTxIds.filter((x) => typeof x === 'string').slice(-500) : [],
      keepBothMonths: Array.isArray(s.salary?.keepBothMonths) ? s.salary.keepBothMonths.filter((x) => typeof x === 'string').slice(-120) : [],
      ignoredRaiseCents: Number.isFinite(s.salary?.ignoredRaiseCents) && (s.salary?.ignoredRaiseCents ?? 0) > 0 ? s.salary!.ignoredRaiseCents : undefined,
      rulesFrom: typeof s.salary?.rulesFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.salary.rulesFrom) ? s.salary.rulesFrom : undefined,
      thirteenth: cleanThirteenth(s.salary?.thirteenth),
      thirteenthInFree: s.salary?.thirteenthInFree === true ? true : undefined,
    },
    notifications: { ...DEFAULT_SETTINGS.notifications, ...s.notifications, types: { ...DEFAULT_SETTINGS.notifications.types, ...s.notifications?.types } },
    api: { ...DEFAULT_SETTINGS.api, ...s.api },
    ai: { ...DEFAULT_SETTINGS.ai, ...s.ai },
    freedom: { ...DEFAULT_SETTINGS.freedom, ...s.freedom },
    news: { disabledSources: Array.isArray(s.news?.disabledSources) ? s.news.disabledSources.filter((x) => typeof x === 'string') : [] },
    bank: {
      ...DEFAULT_SETTINGS.bank,
      ...s.bank,
      items: Array.isArray(s.bank?.items) ? s.bank.items.filter((i) => i && typeof i.itemId === 'string' && i.itemId.trim()).slice(0, 10) : [],
      links: s.bank?.links && typeof s.bank.links === 'object' && !Array.isArray(s.bank.links) ? s.bank.links : {},
      ignored: Array.isArray(s.bank?.ignored) ? s.bank.ignored.filter((i) => i && typeof i.fitId === 'string' && i.fitId && typeof i.date === 'string').slice(-2000) : [],
      autoPaySince: typeof s.bank?.autoPaySince === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.bank.autoPaySince) ? s.bank.autoPaySince : undefined,
    },
    challenges: Array.isArray(s.challenges) ? s.challenges.filter((c) => c && typeof c.id === 'string' && ['sem-gasto', 'limite', 'guardar'].includes(c.kind) && typeof c.start === 'string' && Number.isFinite(c.days) && c.days > 0).slice(-50) : [],
    importRules: Array.isArray(s.importRules) ? s.importRules.filter((r) => r && typeof r.pattern === 'string' && r.pattern && typeof r.categoryId === 'string').slice(-300) : [],
    analysis: { ignoredDuplicates: Array.isArray(s.analysis?.ignoredDuplicates) ? s.analysis.ignoredDuplicates.filter((x) => typeof x === 'string').slice(-500) : [], keptInvoicePayments: Array.isArray(s.analysis?.keptInvoicePayments) ? s.analysis.keptInvoicePayments.filter((x) => typeof x === 'string').slice(-500) : [] },
    budgets: { ...s.budgets },
    bills: cleanBillsReview(s.bills),
  };
}

export async function loadAll(): Promise<{ data: AppData; settings: Settings; hadData: boolean }> {
  const db = await getDB();
  const data = emptyData();
  let hadData = false;
  for (const name of DATA_KEYS) {
    const items = await db.getAll(name);
    if (items.length > 0) {
      (data[name] as unknown[]) = items;
      if (name !== 'categories' && name !== 'marketHistory') hadData = true;
    }
  }
  const saved = (await db.get('meta', 'settings')) as Partial<Settings> | undefined;
  if (saved) hadData = true;
  const settings = mergeSettings(saved);
  // primeira abertura depois de uma atualização da estrutura: guarda um retrato do que havia
  if (upgradedFrom !== null) {
    upgradedFrom = null;
    if (hadData) await createSafetyCopy('atualizacao', data, settings);
  }
  return { data, settings, hadData };
}

export async function putItems(name: CollectionName, items: { id: string }[]): Promise<void> {
  if (items.length === 0) return;
  const db = await getDB();
  const tx = db.transaction(name, 'readwrite');
  await Promise.all([...items.map((i) => tx.store.put(i)), tx.done]);
}

export async function deleteItems(name: CollectionName, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await getDB();
  const tx = db.transaction(name, 'readwrite');
  await Promise.all([...ids.map((id) => tx.store.delete(id)), tx.done]);
}

export async function saveSettings(settings: Settings): Promise<void> {
  const db = await getDB();
  await db.put('meta', settings, 'settings');
}

/** Lê/grava um valor avulso (ex.: estado da sincronização) na gaveta de configurações. */
export async function getMeta<T>(key: string): Promise<T | undefined> {
  const db = await getDB();
  return (await db.get('meta', key)) as T | undefined;
}
export async function setMeta(key: string, value: unknown): Promise<void> {
  const db = await getDB();
  await db.put('meta', value, key);
}

/** Apaga tudo e grava o conteúdo informado (restauração de backup / recomeçar do zero). */
export async function replaceEverything(data: AppData, settings: Settings): Promise<void> {
  const db = await getDB();
  const tx = db.transaction([...DATA_KEYS, 'meta'], 'readwrite');
  for (const name of DATA_KEYS) {
    await tx.objectStore(name).clear();
    for (const item of data[name] as { id: string }[]) await tx.objectStore(name).put(item);
  }
  await tx.objectStore('meta').put(settings, 'settings');
  await tx.done;
}

// ---------- cópias de segurança automáticas ----------

/** Registros que a pessoa cadastrou (não conta categorias padrão, retratos de patrimônio nem controle de alertas). */
const countRecords = (d: AppData): number => d.accounts.length + d.cards.length + d.transactions.length + d.recurrences.length + d.goals.length + d.goalMoves.length + d.assets.length + d.operations.length + d.fixedIncomes.length + d.dividends.length + d.debts.length + d.transfers.length + (d.cryptoAssets?.length ?? 0) + (d.cryptoOps?.length ?? 0);

/**
 * Guarda no aparelho um retrato completo dos dados, para poder desfazer uma restauração, importação ou atualização.
 * Nunca derruba a operação principal: se não der para gravar a cópia, devolve `null`.
 */
export async function createSafetyCopy(reason: SafetyReason, data: AppData, settings: Settings): Promise<SafetyCopyInfo | null> {
  const records = countRecords(data);
  if (records === 0) return null; // nada cadastrado ainda: não há o que proteger
  try {
    const db = await getDB();
    const createdAt = new Date().toISOString();
    const { security: _security, ...rest } = withoutSecrets(settings);
    void _security;
    const copy: SafetyCopy = { id: `${createdAt}-${Math.random().toString(36).slice(2, 8)}`, createdAt, reason, records, data, settings: rest };
    const tx = db.transaction(SAFETY, 'readwrite');
    await tx.store.put(copy);
    const keys = (await tx.store.getAllKeys()) as string[];
    for (const old of keys.sort().slice(0, Math.max(keys.length - MAX_SAFETY_COPIES, 0))) await tx.store.delete(old);
    await tx.done;
    return { id: copy.id, createdAt, reason, records };
  } catch {
    return null;
  }
}

/** Lista as cópias guardadas, da mais nova para a mais antiga (sem carregar o conteúdo). */
export async function listSafetyCopies(): Promise<SafetyCopyInfo[]> {
  const db = await getDB();
  const all = (await db.getAll(SAFETY)) as SafetyCopy[];
  return all.map(({ id, createdAt, reason, records }) => ({ id, createdAt, reason, records })).sort((a, b) => b.id.localeCompare(a.id));
}

export async function getSafetyCopy(id: string): Promise<SafetyCopy | undefined> {
  const db = await getDB();
  return (await db.get(SAFETY, id)) as SafetyCopy | undefined;
}

/** Apaga todas as cópias (usado em "Apagar todos os meus dados"). */
export async function clearSafetyCopies(): Promise<void> {
  const db = await getDB();
  await db.clear(SAFETY);
}

/** Pede ao Android/navegador que não apague os dados por falta de espaço. */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (navigator.storage?.persist) return await navigator.storage.persist();
  } catch {
    /* ignora */
  }
  return false;
}

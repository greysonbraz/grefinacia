import { costMonth } from './ledger';
import type { AppData, Cents, ISODate, SalaryLink, SalaryVariant, Settings, ThirteenthMark, Transaction, YearMonth } from '../lib/types';
import { addDays, addMonthsYM, daysInMonth, diffDays, formatDateBR, makeDate, monthLong, monthOf, monthRange } from '../lib/dates';
import { formatBRL, mulCents } from '../lib/money';
import { COMMITMENT_KINDS } from '../lib/categories';

export interface SalaryPlan {
  incomeCents: Cents;
  fixedCents: Cents;
  availableCents: Cents; // receita − despesas fixas
  saveCents: Cents;
  investCents: Cents;
  freeCents: Cents; // sobra para gastar no mês
  savePct: number;
  investPct: number;
  freePct: number;
  deficitCents: Cents; // > 0 quando as despesas fixas passam da receita
  risk: 'ok' | 'apertado' | 'deficit' | 'sem_receita';
}

export function normalizePcts(savePct: number, investPct: number): { savePct: number; investPct: number; freePct: number } {
  const s = Math.min(Math.max(savePct, 0), 100);
  const i = Math.min(Math.max(investPct, 0), 100 - s);
  return { savePct: s, investPct: i, freePct: Math.round((100 - s - i) * 100) / 100 };
}

/** Divide a receita: separa as despesas fixas e distribui o que sobra entre guardar, investir e gastar. */
export function computeSalaryPlan(incomeCents: Cents, fixedCents: Cents, savePct: number, investPct: number): SalaryPlan {
  const p = normalizePcts(savePct, investPct);
  const available = incomeCents - fixedCents;
  if (incomeCents <= 0 && fixedCents <= 0) {
    return { incomeCents, fixedCents, availableCents: 0, saveCents: 0, investCents: 0, freeCents: 0, ...p, deficitCents: 0, risk: 'sem_receita' };
  }
  if (available <= 0) {
    return { incomeCents, fixedCents, availableCents: available, saveCents: 0, investCents: 0, freeCents: 0, ...p, deficitCents: -available, risk: 'deficit' };
  }
  const save = mulCents(available, p.savePct / 100);
  const invest = mulCents(available, p.investPct / 100);
  const free = available - save - invest;
  const risk = free < incomeCents * 0.1 ? 'apertado' : 'ok';
  return { incomeCents, fixedCents, availableCents: available, saveCents: save, investCents: invest, freeCents: free, ...p, deficitCents: 0, risk };
}

export interface SpendableView {
  ym: YearMonth;
  plan: SalaryPlan;
  incomeSource: 'recebido' | 'previsto' | 'lancado' | 'nenhum';
  variableSpentCents: Cents;
  remainingCents: Cents; // quanto ainda posso gastar
  perDayCents: Cents;
  daysLeft: number;
  fixedItems: { description: string; amountCents: Cents; status: 'paid' | 'pending' }[];
  /** 13º marcado por você que caiu neste mês (parte 3, D3). */
  thirteenthCents: Cents;
  /** true quando você ligou "Incluir o 13º no Livre para gastar" e há 13º no mês. */
  thirteenthIncluded: boolean;
}

const SALARY_KINDS = ['salario', 'hora_extra', 'adicional'];

export function spendableView(data: AppData, settings: Settings, ym: YearMonth, today: ISODate): SpendableView {
  const inMonth = data.transactions.filter((t) => costMonth(t) === ym);
  // salário do banco associado a este mês conta como recebido (o lançamento do banco não é alterado; Etapa 1b.1)
  const linkedIds = new Set((settings.salary.links ?? []).filter((l) => !l.undoneAt && l.month === ym).map((l) => l.txId));
  // 13º marcado por você (parte 3, D3): nunca é salário e fica fora da receita do plano, a menos que você ligue a opção
  const t13 = thirteenthIds(data, settings);
  const isSalary = (t: Transaction) => !t13.has(t.id) && ((SALARY_KINDS.includes(t.kind) && costMonth(t) === ym) || linkedIds.has(t.id));
  const paidSalary = data.transactions.filter((t) => t.type === 'income' && t.status === 'paid' && isSalary(t)).reduce((s, t) => s + t.amountCents, 0);
  const allIncome = inMonth.filter((t) => t.type === 'income' && !t13.has(t.id)).reduce((s, t) => s + t.amountCents, 0);
  const thirteenthCents = inMonth.filter((t) => t.type === 'income' && t.status === 'paid' && t13.has(t.id)).reduce((s, t) => s + t.amountCents, 0);
  const thirteenthIncluded = !!settings.salary.thirteenthInFree && thirteenthCents > 0;
  let income = 0;
  let incomeSource: SpendableView['incomeSource'] = 'nenhum';
  if (paidSalary > 0) {
    income = paidSalary;
    incomeSource = 'recebido';
  } else if (settings.salary.amountCents > 0) {
    income = settings.salary.amountCents;
    incomeSource = 'previsto';
  } else if (allIncome > 0) {
    income = allIncome;
    incomeSource = 'lancado';
  }
  if (thirteenthIncluded) income += thirteenthCents;
  const fixedTx = inMonth.filter((t) => t.type === 'expense' && COMMITMENT_KINDS.includes(t.kind));
  const fixed = fixedTx.reduce((s, t) => s + t.amountCents, 0);
  const plan = computeSalaryPlan(income, fixed, settings.salary.savePct, settings.salary.investPct);
  const variableSpent = inMonth.filter((t) => t.type === 'expense' && !COMMITMENT_KINDS.includes(t.kind)).reduce((s, t) => s + t.amountCents, 0);
  const remaining = plan.freeCents - variableSpent;
  const isCurrent = monthOf(today) === ym;
  const daysLeft = isCurrent ? daysInMonth(ym) - Number(today.slice(8, 10)) + 1 : 0;
  const perDay = remaining > 0 && daysLeft > 0 ? Math.floor(remaining / daysLeft) : 0;
  return { ym, plan, incomeSource, variableSpentCents: variableSpent, remainingCents: remaining, perDayCents: perDay, daysLeft, fixedItems: fixedTx.map((t) => ({ description: t.description, amountCents: t.amountCents, status: t.status })), thirteenthCents, thirteenthIncluded };
}

// ============================ SALÁRIO PELO BANCO (Etapa 1b.1) ============================
// Regras aprovadas pelo dono (29/11/2026): nunca classificar um crédito como salário sem confirmação; reconhecer por
// origem (conta), identificação (pagador), recorrência, data (±7 dias) e valor aproximado (±25%); não contar duas
// vezes; dúvida ou dois créditos parecidos → perguntar; o lançamento do banco nunca é apagado nem alterado.

export const SALARY_DAY_WINDOW = 7;
export const SALARY_TOLERANCE = 0.25;
/** Valor mínimo só para a SUGESTÃO automática (evita sugerir Pix de amigos); à mão dá para escolher qualquer crédito. */
export const SALARY_SUGGEST_MIN_CENTS = 30000;

// Palavras que os bancos põem em volta do nome do pagador (não identificam quem pagou).
const NOISE = new Set([
  'pix', 'recebido', 'recebida', 'receb', 'rec', 'recebimento', 'ted', 'doc', 'tef', 'credito', 'cred', 'creditado', 'deposito', 'dep',
  'transferencia', 'transf', 'trf', 'salario', 'salarios', 'sal', 'pagamento', 'pagto', 'pgto', 'pag', 'folha', 'proventos', 'remuneracao',
  'liquido', 'liq', 'mensal', 'ref', 'referente', 'competencia', 'comp', 'de', 'do', 'da', 'dos', 'das', 'em', 'para', 'no', 'na', 'conta',
  'corrente', 'cc', 'cp', 'instantaneo', 'internet', 'banking', 'outra', 'outras', 'instituicao', 'inst', 'filial', 'matriz', 'via', 'app',
  'jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez', 'janeiro', 'fevereiro', 'marco', 'abril', 'maio',
  'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
]);
// Sufixos de empresa: fazem parte do nome, mas sozinhos não aproximam dois pagadores diferentes.
const SUFFIX = new Set(['ltda', 'sa', 'me', 'mei', 'epp', 'eireli', 'cia', 'ss', 'slu', 'inc', 'llc']);

const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const words = (description: string) => [...new Set(plain(description).replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !NOISE.has(w)))];

/**
 * Identificação do pagador: as palavras do nome, sem "Pix recebido", "Salário", meses, números e pontuação, em
 * ordem alfabética (até 5). Descrição sem nome nenhum ("CRED SALARIO") vira uma identificação fraca, só da frase.
 */
export function salaryKey(description: string): string {
  const w = words(description).sort().slice(0, 5);
  if (w.length) return w.join(' ');
  const phrase = plain(description).replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  return phrase ? 'frase:' + phrase : '';
}

/** CPF ou CNPJ escrito na descrição (11 ou 14 dígitos seguidos, sem pontuação). */
export function payerDoc(description: string): string | undefined {
  const runs = description.replace(/(\d)[.\/-](?=\d)/g, '$1').match(/\d+/g) ?? [];
  return runs.find((r) => r.length === 11 || r.length === 14);
}

/** Identificação fraca: só uma palavra, ou só a frase do banco, e sem CPF/CNPJ. Nunca associa sozinha. */
export const weakPayer = (src: { key: string; doc?: string }) => !src.doc && (src.key.startsWith('frase:') || src.key.split(' ').length < 2);

/**
 * Quão parecido o crédito é com o pagador confirmado:
 * - "mesmo": as mesmas palavras do nome e nenhum CPF/CNPJ diferente;
 * - "parecido": divide alguma palavra do nome (ex.: "ACME COMERCIO" × "ACME") ou tem o mesmo nome com outro CNPJ;
 * - "outro": nada em comum.
 *
 * Com `suffixes` (regra da versão 1.29.3, só para créditos que chegaram depois da atualização): "SA", "S.A.", "S/A",
 * "LTDA", "ME"… não diferenciam o nome. O nome sem o sufixo precisa ter duas palavras ou mais; com uma palavra só,
 * só é "mesmo" se o CPF/CNPJ da descrição for igual ao confirmado. CPF/CNPJ diferente continua sendo "parecido".
 */
export function payerMatch(src: { key: string; doc?: string }, description: string, suffixes = false): 'mesmo' | 'parecido' | 'outro' {
  const key = salaryKey(description);
  if (!key) return 'outro';
  const doc = payerDoc(description);
  const docConflict = !!src.doc && !!doc && src.doc !== doc;
  if (key === src.key) return docConflict ? 'parecido' : 'mesmo';
  if (key.startsWith('frase:') || src.key.startsWith('frase:')) return 'outro';
  if (suffixes && !docConflict) {
    const core = coreWords(description);
    const srcCore = src.key.split(' ').filter((w) => !SUFFIX.has(w)).sort();
    if (core.length && core.join(' ') === srcCore.join(' ') && (core.length >= 2 || (!!src.doc && src.doc === doc))) return 'mesmo';
  }
  const a = new Set(src.key.split(' ').filter((w) => w.length >= 3 && !SUFFIX.has(w)));
  return key.split(' ').some((w) => a.has(w)) ? 'parecido' : 'outro';
}

/** Palavras do nome sem os sufixos de empresa (SA, S.A., S/A, LTDA, ME…), em ordem alfabética (até 5). */
function coreWords(description: string): string[] {
  return words(description).filter((w) => !SUFFIX.has(w)).sort().slice(0, 5);
}

export type ExtraPayKind = '13' | 'ferias' | 'plr' | 'adiantamento' | 'rescisao';

/**
 * Crédito que a descrição diz ser 13º, férias, PLR, adiantamento ou rescisão (versão 1.29.3). Esses créditos nunca
 * são associados sozinhos ao salário do mês. Lê a descrição original: "13/11" (data), "R$ 13,00" ou "2013" não contam.
 */
export function extraPayKind(description: string): ExtraPayKind | undefined {
  const d = plain(description);
  if (/(^|[^\d.,/-])13\s*(º|°|ª)/.test(d) || /(^|[^\d.,/-])13o(?![a-z\d])/.test(d) || /(^|[^\d.,/-])13\s*(sal|salario)(?![a-z])/.test(d) || /decimo\s*terceiro/.test(d) || /(^|[^a-z])dec\.?\s*terc/.test(d)) return '13';
  if (/(^|[^a-z])ferias(?![a-z])/.test(d)) return 'ferias';
  if (/(^|[^a-z])(plr|ppr)(?![a-z])/.test(d) || /participac[a-z]*\s+(nos\s+|nas\s+)?(lucros|resultados)/.test(d)) return 'plr';
  if (/(^|[^a-z])(adiantamentos?|adiantam|adiant|adto)(?![a-z])/.test(d)) return 'adiantamento'; // "adiante" não conta
  if (/(^|[^a-z])(rescis[a-z]*|trct)(?![a-z])/.test(d)) return 'rescisao';
  return undefined;
}

export const EXTRA_PAY_LABEL: Record<ExtraPayKind, string> = { '13': '13º salário', ferias: 'férias', plr: 'PLR', adiantamento: 'adiantamento', rescisao: 'rescisão' };

// Palavra a mais que indica outro tipo de pagamento do mesmo pagador: nunca é aprendida como variação do salário.
const OTHER_PAY = new Set([
  'bonus', 'bonificacao', 'premio', 'premiacao', 'gratificacao', 'comissao', 'comissoes', 'abono', 'reembolso', 'auxilio', 'ajuda',
  'beneficio', 'beneficios', 'diaria', 'diarias', 'extra', 'extras', 'hora', 'horas', 'vale', 'indenizacao', 'restituicao', 'acerto',
]);
/** Mesma palavra, aceitando nome cortado pelo banco ("ALIMENT" × "ALIMENTOS"; pelo menos 4 letras). */
const sameWord = (a: string, b: string) => a === b || (a.length >= 4 && b.startsWith(a)) || (b.length >= 4 && a.startsWith(b));

/**
 * Variação da descrição que o app aprende quando você confirma que o crédito é o salário (versão 1.29.3, parte 2, D2).
 * Só do MESMO pagador: todas as palavras do nome mais curto aparecem no outro (aceita nome cortado), com pelo menos
 * duas palavras ou o mesmo CPF/CNPJ. Nunca aprende: CPF/CNPJ diferente, 13º/férias/PLR/adiantamento/rescisão, palavra a
 * mais de outro tipo de pagamento (bônus, prêmio, comissão…), pagador fraco ou sem conta, outra conta, descrição que o
 * app já reconhece ou que já foi aprendida. Devolve a identificação a aprender (ou nada).
 */
export function learnableVariant(settings: Settings, tx: Transaction): string | undefined {
  const src = settings.salary.bank;
  if (!src || weakPayer(src) || !src.accountId || tx.accountId !== src.accountId || !isBankIncome(tx)) return undefined;
  const key = salaryKey(tx.description);
  if (!key || key.startsWith('frase:') || key === src.key || extraPayKind(tx.description)) return undefined;
  if ((src.variants ?? []).some((v) => v.key === key)) return undefined;
  const doc = payerDoc(tx.description);
  if (src.doc && doc && src.doc !== doc) return undefined;
  if (payerMatch(src, tx.description, true) !== 'parecido') return undefined; // "mesmo" já é reconhecido; "outro" é outro pagador
  const a = src.key.split(' ').filter((w) => !SUFFIX.has(w));
  const b = coreWords(tx.description);
  if (b.some((w) => OTHER_PAY.has(w) && !a.includes(w))) return undefined;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (!short.length || !short.every((w) => long.some((x) => sameWord(w, x)))) return undefined;
  if (short.length < 2 && !(src.doc && doc === src.doc)) return undefined;
  return key;
}

/** Variação aprendida que reconhece este crédito (só créditos com data a partir do dia em que foi aprendida). */
export function variantFor(src: { key: string; doc?: string; variants?: SalaryVariant[] }, tx: Transaction): SalaryVariant | undefined {
  if (!src.variants?.length) return undefined;
  const doc = payerDoc(tx.description);
  if (src.doc && doc && src.doc !== doc) return undefined;
  const key = salaryKey(tx.description);
  return src.variants.find((v) => v.key === key && tx.date >= v.from);
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : 0; };
const isBankIncome = (t: Transaction) => t.type === 'income' && t.source === 'import';

export interface SalaryCandidate {
  key: string;
  label: string;
  accountId?: string;
  amountCents: Cents; // mediana dos últimos créditos
  payDay: number; // dia mais comum
  months: number; // em quantos meses apareceu
  bankSaysSalary: boolean; // o banco classificou como salário
  txIds: string[];
  doc?: string; // CPF/CNPJ da descrição, quando houver
}

/** Monta a confirmação a partir de um crédito escolhido por você (qualquer valor, mesmo com um mês só). */
export function candidateFromTx(data: AppData, tx: Transaction): SalaryCandidate {
  const key = salaryKey(tx.description);
  const same = data.transactions.filter((t) => isBankIncome(t) && salaryKey(t.description) === key && t.accountId === tx.accountId);
  return {
    key, label: tx.description.slice(0, 60), accountId: tx.accountId, amountCents: tx.amountCents, payDay: Number(tx.date.slice(8, 10)),
    months: new Set(same.map((t) => monthOf(t.date))).size || 1, bankSaysSalary: tx.categoryId === 'salario' || tx.kind === 'salario',
    txIds: same.map((t) => t.id), doc: payerDoc(tx.description),
  };
}

/** Créditos do banco dos últimos 120 dias, para você escolher o salário à mão (sem valor mínimo). */
export function bankCreditsForPick(data: AppData, settings: Settings, today: ISODate): Transaction[] {
  const linked = new Set((settings.salary.links ?? []).filter((l) => !l.undoneAt).map((l) => l.txId));
  const t13 = thirteenthIds(data, settings); // 13º marcado não é escolhido como salário
  const since = addDays(today, -120);
  return data.transactions.filter((t) => isBankIncome(t) && t.date >= since && t.date <= today && !linked.has(t.id) && !t13.has(t.id)).sort((a, b) => b.date.localeCompare(a.date) || b.amountCents - a.amountCents).slice(0, 60);
}

/**
 * Créditos do banco que parecem salário, para você confirmar (nada é registrado sozinho). Aparece quando o mesmo
 * pagador credita em 2 meses ou mais, ou quando o banco classificou como salário (mesmo com 1 mês só).
 */
export function salaryCandidates(data: AppData, settings: Settings, today: ISODate): SalaryCandidate[] {
  const since = addDays(today, -150);
  const dismissed = new Set(settings.salary.dismissedKeys ?? []);
  const t13 = thirteenthIds(data, settings);
  const groups = new Map<string, Transaction[]>();
  for (const t of data.transactions) {
    if (!isBankIncome(t) || t13.has(t.id) || t.date < since || t.date > today || t.amountCents < SALARY_SUGGEST_MIN_CENTS) continue;
    const key = salaryKey(t.description);
    if (!key || key.startsWith('frase:') || dismissed.has(key)) continue; // sem nome do pagador: só à mão
    const g = `${key}|${t.accountId ?? ''}`;
    groups.set(g, [...(groups.get(g) ?? []), t]);
  }
  const out: SalaryCandidate[] = [];
  for (const list of groups.values()) {
    const months = new Set(list.map((t) => monthOf(t.date))).size;
    const bankSaysSalary = list.some((t) => t.categoryId === 'salario' || t.kind === 'salario');
    if (months < 2 && !bankSaysSalary) continue;
    // nome, valor e dia vêm dos créditos que não falam em 13º, férias, PLR, adiantamento ou rescisão, quando houver
    // (parte 3: "13 SALARIO ALFA" tem a mesma identificação do pagador, mas não é o salário do mês)
    const regular = list.filter((t) => !extraPayKind(t.description));
    const recent = [...(regular.length ? regular : list)].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 3);
    out.push({
      key: salaryKey(list[0].description),
      label: recent[0].description.slice(0, 60),
      accountId: list[0].accountId,
      amountCents: median(recent.map((t) => t.amountCents)),
      payDay: median(recent.map((t) => Number(t.date.slice(8, 10)))),
      months,
      bankSaysSalary,
      txIds: list.map((t) => t.id),
      doc: payerDoc(recent[0].description),
    });
  }
  // mais provável primeiro: o banco disse salário, mais meses, maior valor
  return out.sort((a, b) => Number(b.bankSaysSalary) - Number(a.bankSaysSalary) || b.months - a.months || b.amountCents - a.amountCents).slice(0, 3);
}

export type SalaryQuestion =
  | { kind: 'dois'; month: YearMonth; txs: Transaction[] } // dois créditos parecidos: qual é o salário?
  | { kind: 'valor'; month: YearMonth; tx: Transaction; expectedCents: Cents } // mesmo pagador, valor fora da margem
  | { kind: 'dobro'; month: YearMonth; tx: Transaction; manual: Transaction } // você já confirmou o previsto e o banco também trouxe
  | { kind: 'reajuste'; newCents: Cents; months: YearMonth[] } // valor diferente em dois meses seguidos
  | { kind: 'parecido'; month: YearMonth; txs: Transaction[] } // descrição parecida (ou identificação fraca): é o salário?
  | { kind: 'sumiu'; month: YearMonth; amountCents: Cents; date: ISODate } // o crédito associado não está mais no app
  | { kind: 'revisar'; month: YearMonth; link: SalaryLink; tx?: Transaction }; // a variação usada foi apagada: manter ou desfazer?

export interface SalaryReconcile {
  link: { month: YearMonth; tx: Transaction; forecast?: Transaction; via?: string }[]; // associações automáticas (sem dúvida); via = variação aprendida usada
  /** O crédito associado saiu do app e voltou igual (mesma identificação do banco): a associação passa para ele. */
  repoint: { month: YearMonth; from: string; to: string }[];
  questions: SalaryQuestion[];
}

const activeLinks = (settings: Settings) => (settings.salary.links ?? []).filter((l) => !l.undoneAt);

/**
 * Compara os créditos do banco com a previsão de cada mês, desde o início da recorrência do salário. Só associa
 * sozinho quando há exatamente um crédito do pagador confirmado, perto do dia esperado e dentro da margem de valor.
 */
export function reconcileSalary(data: AppData, settings: Settings, today: ISODate): SalaryReconcile {
  const out: SalaryReconcile = { link: [], repoint: [], questions: [] };
  // associação cujo crédito sumiu (ex.: importação desfeita): procura o mesmo crédito importado de novo
  const ids = new Set(data.transactions.map((t) => t.id));
  const taken = new Set(activeLinks(settings).map((l) => l.txId));
  for (const l of activeLinks(settings)) {
    if (ids.has(l.txId)) continue;
    const same = data.transactions.find((t) => isBankIncome(t) && !taken.has(t.id) && t.amountCents === l.amountCents && t.date === l.date && (l.fitId ? t.fitId === l.fitId : true) && (!l.payerKey || salaryKey(t.description) === l.payerKey));
    if (same && (l.fitId || l.payerKey)) { out.repoint.push({ month: l.month, from: l.txId, to: same.id }); taken.add(same.id); }
    else out.questions.push({ kind: 'sumiu', month: l.month, amountCents: l.amountCents, date: l.date });
  }
  // "Precisa revisar" (D2): associação automática que dependia de uma variação apagada; nada é desfeito sozinho
  for (const l of activeLinks(settings)) {
    if (l.reviewAt && !l.keptAt) out.questions.push({ kind: 'revisar', month: l.month, link: l, tx: data.transactions.find((t) => t.id === l.txId) });
  }
  const src = settings.salary.bank;
  const rec = data.recurrences.find((r) => r.source === 'salary' && r.active);
  if (!src || !rec || settings.salary.amountCents <= 0) return out;
  const weak = weakPayer(src) || !src.accountId;
  const expected = settings.salary.amountCents;
  const payDay = settings.salary.payDay;
  const linked = activeLinks(settings);
  const linkedTx = new Set(linked.map((l) => l.txId));
  const linkedMonth = new Set(linked.map((l) => l.month));
  const undoneTx = new Set((settings.salary.links ?? []).filter((l) => l.undoneAt).map((l) => l.txId));
  const notSalary = new Set(settings.salary.notSalaryTxIds ?? []);
  const keepBoth = new Set(settings.salary.keepBothMonths ?? []);
  const t13 = thirteenthIds(data, settings); // 13º marcado por você nunca vira salário nem pergunta (parte 3)
  const sameAccount = (t: Transaction) => !src.accountId || t.accountId === src.accountId;
  const free = (t: Transaction) => isBankIncome(t) && sameAccount(t) && !linkedTx.has(t.id) && !undoneTx.has(t.id) && !notSalary.has(t.id) && !t13.has(t.id);
  const undoneMonth = new Set((settings.salary.links ?? []).filter((l) => l.undoneAt).map((l) => l.month));
  // regras da 1.29.3 (decisão D1 do dono): só para créditos com data a partir do dia em que a versão começou a valer
  const rulesFrom = settings.salary.rulesFrom;
  const fresh = (t: Transaction) => !!rulesFrom && t.date >= rulesFrom;
  const baseMatch = (t: Transaction) => payerMatch(src, t.description, fresh(t));
  // variação aprendida com a sua confirmação (parte 2): só para créditos a partir do dia em que foi aprendida
  const via = (t: Transaction) => (baseMatch(t) === 'mesmo' ? undefined : variantFor(src, t)?.id);
  const match = (t: Transaction) => (via(t) ? 'mesmo' : baseMatch(t));
  const extra = (t: Transaction) => !!extraPayKind(t.description);
  // 13º, férias, PLR, adiantamento ou rescisão (créditos novos) saem da comparação quando há outro crédito no mês:
  // o salário é decidido sem eles, e eles continuam como receita normal
  const setAside = (list: Transaction[]) => (list.some((t) => !extra(t)) ? list.filter((t) => !(extra(t) && fresh(t))) : list);
  // do início da recorrência (no máximo 6 meses atrás) até o mês que vem (salário que cai antes do dia)
  const from = rec.startMonth > addMonthsYM(monthOf(today), -6) ? rec.startMonth : addMonthsYM(monthOf(today), -6);
  for (const ym of monthRange(from, addMonthsYM(monthOf(today), 1))) {
    // mês com associação desfeita por você: fica como você deixou (nada é associado sozinho de novo)
    if (linkedMonth.has(ym) || keepBoth.has(ym) || undoneMonth.has(ym)) continue;
    const expectedDate = makeDate(ym, payDay);
    if (expectedDate > addDays(today, SALARY_DAY_WINDOW)) continue;
    const inWindow = data.transactions.filter((t) => free(t) && Math.abs(diffDays(t.date, expectedDate)) <= SALARY_DAY_WINDOW);
    const isWithin = (t: Transaction) => Math.abs(t.amountCents - expected) <= expected * SALARY_TOLERANCE;
    const near = setAside(inWindow.filter((t) => match(t) === 'mesmo'));
    if (!near.length) {
      // descrição parecida (outro CNPJ, uma palavra a mais ou a menos) e valor na margem: só pergunta
      const like = setAside(inWindow.filter((t) => match(t) === 'parecido' && isWithin(t)));
      if (like.length) out.questions.push({ kind: 'parecido', month: ym, txs: like.sort((a, b) => a.date.localeCompare(b.date)) });
      continue;
    }
    const occ = data.transactions.find((t) => t.recurrenceId === rec.id && t.recurrenceMonth === ym);
    const within = near.filter(isWithin);
    if (near.length >= 2) { out.questions.push({ kind: 'dois', month: ym, txs: near.sort((a, b) => a.date.localeCompare(b.date)) }); continue; }
    const tx = near[0];
    if (!within.length) { out.questions.push({ kind: 'valor', month: ym, tx, expectedCents: expected }); continue; }
    // previsão já confirmada por você como recebida: seria salário em dobro → perguntar
    if (occ && occ.status === 'paid') { out.questions.push({ kind: 'dobro', month: ym, tx, manual: occ }); continue; }
    // identificação fraca (uma palavra só, sem CPF/CNPJ), sem conta, ou crédito de 13º/férias/PLR/adiantamento/rescisão
    // (qualquer data): nunca associa sozinho
    if (weak || extra(tx)) { out.questions.push({ kind: 'parecido', month: ym, txs: [tx] }); continue; }
    out.link.push({ month: ym, tx, forecast: occ, via: via(tx) });
  }
  // reajuste: os dois últimos salários associados diferem mais de 10% do esperado, no mesmo sentido
  const last = linked.filter((l) => l.month >= addMonthsYM(monthOf(today), -3)).sort((a, b) => b.month.localeCompare(a.month)).slice(0, 2);
  if (last.length === 2) {
    const d = last.map((l) => (l.amountCents - expected) / expected);
    const newCents = last[0].amountCents;
    if (d.every((x) => x > 0.1) || d.every((x) => x < -0.1)) {
      // "manter a previsão": não pergunta de novo enquanto o valor ficar perto (até 10%) do que você já recusou
      const ignored = settings.salary.ignoredRaiseCents;
      if (!ignored || Math.abs(newCents - ignored) > ignored * 0.1) out.questions.push({ kind: 'reajuste', newCents, months: last.map((l) => l.month) });
    }
  }
  return out;
}

/** Meses com alguma dúvida sobre o salário ainda sem resposta (para o Início não oferecer "Seu salário já caiu?"). */
export function salaryDoubtMonths(data: AppData, settings: Settings, today: ISODate): Set<YearMonth> {
  return new Set(reconcileSalary(data, settings, today).questions.flatMap((q) => ('month' in q ? [q.month] : [])));
}

/** Meses com salário que chegou pelo banco e está associado (para não criar a previsão nesses meses). */
export const linkedMonths = (settings: Settings): YearMonth[] => activeLinks(settings).map((l) => l.month);

// ============================ 13º SALÁRIO (1.29.3, parte 3, decisão D3) ============================
// Regras do dono: a marcação é sempre sua (o app nunca classifica pelo valor nem pela data; só avisa quando a descrição
// fala em 13º); o lançamento do banco não muda; crédito marcado nunca vira salário e não conta duas vezes; o 13º fica
// fora do "Livre para gastar" por padrão, com opção para incluir.

export const activeThirteenth = (settings: Settings): ThirteenthMark[] => (settings.salary.thirteenth ?? []).filter((m) => !m.undoneAt);

/**
 * Liga cada marcação ativa ao crédito no app: pelo id; se o crédito saiu e voltou (importação refeita), pela mesma
 * identificação do banco, valor e data, e só quando há exatamente um crédito assim. Só leitura: nada é gravado.
 */
export function thirteenthByTx(data: AppData, settings: Settings): Map<string, ThirteenthMark> {
  const out = new Map<string, ThirteenthMark>();
  const marks = activeThirteenth(settings);
  if (!marks.length) return out;
  const byId = new Map(data.transactions.map((t) => [t.id, t]));
  const lost: ThirteenthMark[] = [];
  for (const m of marks) {
    if (byId.has(m.txId)) out.set(m.txId, m);
    else lost.push(m);
  }
  for (const m of lost) {
    if (!m.fitId && !m.payerKey) continue;
    const same = data.transactions.filter((t) => isBankIncome(t) && !out.has(t.id) && t.amountCents === m.amountCents && t.date === m.date && (m.fitId ? t.fitId === m.fitId : true) && (!m.payerKey || salaryKey(t.description) === m.payerKey));
    if (same.length === 1) out.set(same[0].id, m);
  }
  return out;
}
export const thirteenthIds = (data: AppData, settings: Settings): Set<string> => new Set(thirteenthByTx(data, settings).keys());

/** Créditos do banco dos últimos 400 dias que podem ser marcados como 13º (não associados ao salário, não marcados). */
export function creditsFor13(data: AppData, settings: Settings, today: ISODate): Transaction[] {
  const linked = new Set(activeLinks(settings).map((l) => l.txId));
  const t13 = thirteenthIds(data, settings);
  const since = addDays(today, -400);
  return data.transactions.filter((t) => isBankIncome(t) && t.date >= since && t.date <= today && !linked.has(t.id) && !t13.has(t.id)).sort((a, b) => b.date.localeCompare(a.date) || b.amountCents - a.amountCents).slice(0, 80);
}

/** Por que este crédito não pode ser marcado como esta parcela do 13º (ou null se pode). */
export function thirteenthBlock(data: AppData, settings: Settings, txId: string, parcel: 1 | 2): string | null {
  const tx = data.transactions.find((t) => t.id === txId);
  if (!tx) return 'O crédito não está mais no app.';
  if (!isBankIncome(tx)) return 'Só créditos que vieram do banco podem ser marcados como 13º.';
  const marked = thirteenthByTx(data, settings);
  if (marked.has(tx.id)) return 'Este crédito já está marcado como 13º.';
  const link = activeLinks(settings).find((l) => l.txId === tx.id);
  if (link) return `Este crédito está associado ao salário de ${monthLong(link.month)}. Desfaça essa associação em Planejar → Salário antes de marcar como 13º.`;
  const year = Number(tx.date.slice(0, 4));
  const twin = activeThirteenth(settings).find((m) => m.year === year && m.parcel === parcel);
  if (twin) return `A ${parcel}ª parcela do 13º de ${year} já está marcada (${formatBRL(twin.amountCents)} em ${formatDateBR(twin.date)}). Desmarque aquela antes.`;
  return null;
}

/** A descrição fala em 13º? Só para mostrar uma dica; nunca marca sozinho. */
export const mentions13 = (t: Transaction) => extraPayKind(t.description) === '13';

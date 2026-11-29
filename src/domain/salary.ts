import { costMonth } from './ledger';
import type { AppData, Cents, ISODate, Settings, Transaction, YearMonth } from '../lib/types';
import { addDays, addMonthsYM, daysInMonth, diffDays, makeDate, monthOf, monthRange } from '../lib/dates';
import { mulCents } from '../lib/money';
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
}

const SALARY_KINDS = ['salario', 'hora_extra', 'adicional'];

export function spendableView(data: AppData, settings: Settings, ym: YearMonth, today: ISODate): SpendableView {
  const inMonth = data.transactions.filter((t) => costMonth(t) === ym);
  // salário do banco associado a este mês conta como recebido (o lançamento do banco não é alterado; Etapa 1b.1)
  const linkedIds = new Set((settings.salary.links ?? []).filter((l) => !l.undoneAt && l.month === ym).map((l) => l.txId));
  const isSalary = (t: Transaction) => (SALARY_KINDS.includes(t.kind) && costMonth(t) === ym) || linkedIds.has(t.id);
  const paidSalary = data.transactions.filter((t) => t.type === 'income' && t.status === 'paid' && isSalary(t)).reduce((s, t) => s + t.amountCents, 0);
  const allIncome = inMonth.filter((t) => t.type === 'income').reduce((s, t) => s + t.amountCents, 0);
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
  const fixedTx = inMonth.filter((t) => t.type === 'expense' && COMMITMENT_KINDS.includes(t.kind));
  const fixed = fixedTx.reduce((s, t) => s + t.amountCents, 0);
  const plan = computeSalaryPlan(income, fixed, settings.salary.savePct, settings.salary.investPct);
  const variableSpent = inMonth.filter((t) => t.type === 'expense' && !COMMITMENT_KINDS.includes(t.kind)).reduce((s, t) => s + t.amountCents, 0);
  const remaining = plan.freeCents - variableSpent;
  const isCurrent = monthOf(today) === ym;
  const daysLeft = isCurrent ? daysInMonth(ym) - Number(today.slice(8, 10)) + 1 : 0;
  const perDay = remaining > 0 && daysLeft > 0 ? Math.floor(remaining / daysLeft) : 0;
  return { ym, plan, incomeSource, variableSpentCents: variableSpent, remainingCents: remaining, perDayCents: perDay, daysLeft, fixedItems: fixedTx.map((t) => ({ description: t.description, amountCents: t.amountCents, status: t.status })) };
}

// ============================ SALÁRIO PELO BANCO (Etapa 1b.1) ============================
// Regras aprovadas pelo dono (29/11/2026): nunca classificar um crédito como salário sem confirmação; reconhecer por
// origem (conta), identificação (pagador), recorrência, data (±7 dias) e valor aproximado (±25%); não contar duas
// vezes; dúvida ou dois créditos parecidos → perguntar; o lançamento do banco nunca é apagado nem alterado.

export const SALARY_DAY_WINDOW = 7;
export const SALARY_TOLERANCE = 0.25;
const NOISE = new Set(['pix', 'recebido', 'recebida', 'ted', 'doc', 'credito', 'cred', 'transferencia', 'transf', 'salario', 'salarios', 'pagamento', 'pagto', 'pgto', 'folha', 'de', 'do', 'da', 'dos', 'das', 'em', 'conta', 'sal', 'proventos', 'remuneracao']);

/** Identificação do pagador: a descrição sem "Pix recebido", "Salário", números e pontuação (as 3 primeiras palavras). */
export function salaryKey(description: string): string {
  return description.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !NOISE.has(w)).slice(0, 3).join(' ');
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
}

/**
 * Créditos do banco que parecem salário, para você confirmar (nada é registrado sozinho). Aparece quando o mesmo
 * pagador credita em 2 meses ou mais, ou quando o banco classificou como salário (mesmo com 1 mês só).
 */
export function salaryCandidates(data: AppData, settings: Settings, today: ISODate): SalaryCandidate[] {
  const since = addDays(today, -150);
  const dismissed = new Set(settings.salary.dismissedKeys ?? []);
  const groups = new Map<string, Transaction[]>();
  for (const t of data.transactions) {
    if (!isBankIncome(t) || t.date < since || t.date > today || t.amountCents < 30000) continue;
    const key = salaryKey(t.description);
    if (!key || dismissed.has(key)) continue;
    const g = `${key}|${t.accountId ?? ''}`;
    groups.set(g, [...(groups.get(g) ?? []), t]);
  }
  const out: SalaryCandidate[] = [];
  for (const list of groups.values()) {
    const months = new Set(list.map((t) => monthOf(t.date))).size;
    const bankSaysSalary = list.some((t) => t.categoryId === 'salario' || t.kind === 'salario');
    if (months < 2 && !bankSaysSalary) continue;
    const recent = [...list].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 3);
    out.push({
      key: salaryKey(list[0].description),
      label: recent[0].description.slice(0, 60),
      accountId: list[0].accountId,
      amountCents: median(recent.map((t) => t.amountCents)),
      payDay: median(recent.map((t) => Number(t.date.slice(8, 10)))),
      months,
      bankSaysSalary,
      txIds: list.map((t) => t.id),
    });
  }
  // mais provável primeiro: o banco disse salário, mais meses, maior valor
  return out.sort((a, b) => Number(b.bankSaysSalary) - Number(a.bankSaysSalary) || b.months - a.months || b.amountCents - a.amountCents).slice(0, 3);
}

export type SalaryQuestion =
  | { kind: 'dois'; month: YearMonth; txs: Transaction[] } // dois créditos parecidos: qual é o salário?
  | { kind: 'valor'; month: YearMonth; tx: Transaction; expectedCents: Cents } // mesmo pagador, valor fora da margem
  | { kind: 'dobro'; month: YearMonth; tx: Transaction; manual: Transaction } // você já confirmou o previsto e o banco também trouxe
  | { kind: 'reajuste'; newCents: Cents; months: YearMonth[] }; // valor diferente em dois meses seguidos

export interface SalaryReconcile {
  link: { month: YearMonth; tx: Transaction; forecast?: Transaction }[]; // associações automáticas (sem dúvida)
  questions: SalaryQuestion[];
}

const activeLinks = (settings: Settings) => (settings.salary.links ?? []).filter((l) => !l.undoneAt);

/**
 * Compara os créditos do banco com a previsão de cada mês, desde o início da recorrência do salário. Só associa
 * sozinho quando há exatamente um crédito do pagador confirmado, perto do dia esperado e dentro da margem de valor.
 */
export function reconcileSalary(data: AppData, settings: Settings, today: ISODate): SalaryReconcile {
  const out: SalaryReconcile = { link: [], questions: [] };
  const src = settings.salary.bank;
  const rec = data.recurrences.find((r) => r.source === 'salary' && r.active);
  if (!src || !rec || settings.salary.amountCents <= 0) return out;
  const expected = settings.salary.amountCents;
  const payDay = settings.salary.payDay;
  const linked = activeLinks(settings);
  const linkedTx = new Set(linked.map((l) => l.txId));
  const linkedMonth = new Set(linked.map((l) => l.month));
  const undoneTx = new Set((settings.salary.links ?? []).filter((l) => l.undoneAt).map((l) => l.txId));
  const notSalary = new Set(settings.salary.notSalaryTxIds ?? []);
  const keepBoth = new Set(settings.salary.keepBothMonths ?? []);
  const fromPayer = (t: Transaction) => isBankIncome(t) && salaryKey(t.description) === src.key && (!src.accountId || t.accountId === src.accountId);
  const undoneMonth = new Set((settings.salary.links ?? []).filter((l) => l.undoneAt).map((l) => l.month));
  // do início da recorrência (no máximo 6 meses atrás) até o mês que vem (salário que cai antes do dia)
  const from = rec.startMonth > addMonthsYM(monthOf(today), -6) ? rec.startMonth : addMonthsYM(monthOf(today), -6);
  for (const ym of monthRange(from, addMonthsYM(monthOf(today), 1))) {
    // mês com associação desfeita por você: fica como você deixou (nada é associado sozinho de novo)
    if (linkedMonth.has(ym) || keepBoth.has(ym) || undoneMonth.has(ym)) continue;
    const expectedDate = makeDate(ym, payDay);
    if (expectedDate > addDays(today, SALARY_DAY_WINDOW)) continue;
    const near = data.transactions.filter((t) => fromPayer(t) && !linkedTx.has(t.id) && !undoneTx.has(t.id) && !notSalary.has(t.id) && Math.abs(diffDays(t.date, expectedDate)) <= SALARY_DAY_WINDOW);
    if (!near.length) continue;
    const occ = data.transactions.find((t) => t.recurrenceId === rec.id && t.recurrenceMonth === ym);
    const within = near.filter((t) => Math.abs(t.amountCents - expected) <= expected * SALARY_TOLERANCE);
    if (near.length >= 2) { out.questions.push({ kind: 'dois', month: ym, txs: near.sort((a, b) => a.date.localeCompare(b.date)) }); continue; }
    const tx = near[0];
    if (!within.length) { out.questions.push({ kind: 'valor', month: ym, tx, expectedCents: expected }); continue; }
    // previsão já confirmada por você como recebida: seria salário em dobro → perguntar
    if (occ && occ.status === 'paid') { out.questions.push({ kind: 'dobro', month: ym, tx, manual: occ }); continue; }
    out.link.push({ month: ym, tx, forecast: occ });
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

/** Meses com salário que chegou pelo banco e está associado (para não criar a previsão nesses meses). */
export const linkedMonths = (settings: Settings): YearMonth[] => activeLinks(settings).map((l) => l.month);

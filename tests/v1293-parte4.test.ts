import { describe, expect, it } from 'vitest';
import { cashForecast, FORECAST_MAX_MONTHS, forecastMonth, forecastRows, isVariable, normDesc, type CashForecast, type ForecastMonth } from '../src/domain/analysis';
import { costDate, costMonth, effectiveDue, monthSummary, setCardMonthMode, totalBalance } from '../src/domain/ledger';
import { emptyData } from '../src/lib/defaults';
import { addMonthsYM, makeDate, monthOf, monthRange } from '../src/lib/dates';
import type { AppData, Debt, ISODate, Recurrence, Transaction, YearMonth } from '../src/lib/types';

// Versão 1.29.3 — Parte 4: "Previsto (não é dinheiro recebido)" em Movimentações nos meses futuros. Mesma conta da
// Previsão de caixa do Raio-X (cashForecast), só leitura: nada é gravado, nenhum lançamento é criado, nada entra em
// Receitas ou Despesas. Dados fictícios (ALFA ALIMENTOS, ACME LTDA). Nenhum dado real.

// A previsão de caixa exatamente como estava antes da Parte 4 (cópia do commit 67d37d4), para o teste de antes e depois.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function legacyCashForecast(data: AppData, today: ISODate, count: number): CashForecast {
  const ym = monthOf(today);
  const months = monthRange(ym, addMonthsYM(ym, count - 1));
  const start = totalBalance(data);

  const closed = [1, 2, 3].map((i) => addMonthsYM(ym, -i));
  const firstData = data.transactions.reduce<ISODate | null>((m, t) => { const d = costDate(t); return !m || d < m ? d : m; }, null);
  const basis = closed.filter((m) => firstData && monthOf(firstData) <= m);
  const variableBy = (m: YearMonth) => data.transactions.filter((t) => isVariable(t) && costMonth(t) === m).reduce((s, t) => s + t.amountCents, 0);
  const variableMonthly = basis.length ? Math.round(basis.reduce((s, m) => s + variableBy(m), 0) / basis.length) : 0;

  const pendingIn = (t: Transaction) => monthOf(t.type === 'expense' ? effectiveDue(t) : t.date);
  const existingRec = new Set(data.transactions.filter((t) => t.recurrenceId).map((t) => `${t.recurrenceId}|${t.recurrenceMonth}`));

  let bal = start;
  const out: ForecastMonth[] = [];
  months.forEach((m, idx) => {
    let income = 0, fixed = 0, debt = 0;
    const descs: string[] = [];
    for (const t of data.transactions) {
      if (t.status !== 'pending') continue;
      const tm = pendingIn(t);
      // no mês atual entram também as contas atrasadas
      if (tm !== m && !(idx === 0 && tm < m)) continue;
      if (t.type === 'income') income += t.amountCents;
      else {
        fixed += t.amountCents;
        descs.push(normDesc(t.description));
      }
    }
    for (const r of data.recurrences) {
      if (!r.active || r.startMonth > m || (r.endMonth && r.endMonth < m) || r.skipMonths?.includes(m) || existingRec.has(`${r.id}|${m}`)) continue;
      if (r.type === 'income') income += r.amountCents;
      else {
        fixed += r.amountCents;
        descs.push(normDesc(r.description));
      }
    }
    for (const d of data.debts) {
      if (d.installmentCents <= 0 || d.remainingInstallments <= 0) continue;
      // a próxima parcela vence no dia de vencimento deste mês ou do próximo
      const firstDue = makeDate(ym, d.dueDay) >= today ? ym : addMonthsYM(ym, 1);
      const k = monthRange(firstDue, m).length - 1;
      if (m < firstDue || k >= d.remainingInstallments) continue;
      const name = normDesc(d.name);
      if (name && descs.some((x) => x && (x.includes(name) || name.includes(x)))) continue;
      debt += d.installmentCents;
    }
    // compras do dia a dia já lançadas para o mês (ex.: cartão que vence nele) já estão em "contas": o estimado só completa a média
    const pendingVariable = data.transactions.filter((t) => t.status === 'pending' && isVariable(t) && pendingIn(t) === m).reduce((s, t) => s + t.amountCents, 0);
    const variable = idx === 0 ? Math.max(variableMonthly - variableBy(m), 0) : Math.max(variableMonthly - pendingVariable, 0);
    const net = income - fixed - debt - variable;
    bal += net;
    out.push({ ym: m, incomeCents: income, fixedCents: fixed, debtCents: debt, variableCents: variable, netCents: net, endBalanceCents: bal });
  });
  const firstNegative = out.find((x) => x.endBalanceCents < 0)?.ym ?? null;
  const lowest = out.reduce<ForecastMonth | null>((m, x) => (!m || x.endBalanceCents < m.endBalanceCents ? x : m), null);
  return { startCents: start, variableMonthlyCents: variableMonthly, variableBasisMonths: basis.length, months: out, firstNegative, lowest };
}

const TODAY: ISODate = '2026-12-07';
let n = 0;
const tx = (p: Partial<Transaction>): Transaction => ({ id: 't' + n++, type: 'expense', kind: 'variavel', description: 'Mercado', amountCents: 10000, categoryId: 'mercado', date: '2026-11-10', paymentMethod: 'debito', status: 'paid', accountId: 'a', source: 'manual', createdAt: n, ...p });
const rec = (p: Partial<Recurrence>): Recurrence => ({ id: 'r' + n++, type: 'expense', kind: 'fixa', description: 'Aluguel', amountCents: 150000, categoryId: 'moradia', paymentMethod: 'boleto', accountId: 'a', dayOfMonth: 10, startMonth: '2026-10', active: true, ...p });
const debt = (p: Partial<Debt>): Debt => ({ id: 'd' + n++, kind: 'emprestimo', name: 'Empréstimo ACME', institution: 'ACME LTDA', originalCents: 500000, balanceCents: 300000, installmentCents: 45000, remainingInstallments: 4, monthlyRatePct: 2, dueDay: 15, createdAt: 1, ...p } as Debt);

/** Mês com um pouco de tudo: saldo, gastos do dia a dia, cartão, contas lançadas e atrasadas, recorrentes, dívidas. */
function fixture(): AppData {
  const d: AppData = { ...emptyData(), accounts: [{ id: 'a', name: 'Conta', kind: 'corrente', initialCents: 500000, initialDate: '2026-08-01' }] };
  d.cards = [{ id: 'k', name: 'Cartão Roxo', closingDay: 3, dueDay: 10, limitCents: 500000 } as AppData['cards'][number]];
  d.transactions = [
    // gastos do dia a dia nos 3 meses fechados (média)
    tx({ date: '2026-09-12', amountCents: 90000 }), tx({ date: '2026-10-12', amountCents: 120000 }), tx({ date: '2026-11-12', amountCents: 60000 }),
    tx({ date: '2026-12-02', amountCents: 20000 }), // dezembro já gastou um pouco
    // compras no cartão que vencem nos próximos meses (pendentes)
    tx({ date: '2026-12-01', cardId: 'k', accountId: undefined, paymentMethod: 'credito', status: 'pending', dueDate: '2027-01-10', amountCents: 30000, description: 'Loja A' }),
    tx({ date: '2026-12-02', cardId: 'k', accountId: undefined, paymentMethod: 'credito', status: 'pending', dueDate: '2027-01-10', amountCents: 12000, description: 'Loja B' }),
    tx({ date: '2026-12-05', cardId: 'k', accountId: undefined, paymentMethod: 'credito', status: 'pending', dueDate: '2027-02-10', amountCents: 8000, description: 'Loja C', kind: 'parcelada', installment: { groupId: 'g', number: 2, total: 3 } as Transaction['installment'] }),
    // conta atrasada (entra no mês atual) e conta lançada para fevereiro
    tx({ date: '2026-11-20', kind: 'fixa', description: 'Internet', amountCents: 9900, status: 'pending' }),
    tx({ date: '2027-02-20', kind: 'fixa', description: 'IPVA', amountCents: 70000, status: 'pending' }),
    // parcela da dívida lançada em março (não conta em dobro)
    tx({ date: '2027-03-15', kind: 'fixa', description: 'Empréstimo ACME', amountCents: 45000, status: 'pending' }),
    // receita a receber lançada
    tx({ date: '2027-01-20', type: 'income', kind: 'outro_rendimento', description: 'Freela ALFA', amountCents: 80000, status: 'pending', categoryId: 'outros_rec' }),
  ];
  d.recurrences = [
    rec({ id: 'salary', type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', paymentMethod: 'transferencia', dayOfMonth: 5, startMonth: '2026-10', source: 'salary', skipMonths: ['2026-12'] }),
    rec({ id: 'aluguel', endMonth: '2027-06' }),
    rec({ id: 'streaming', kind: 'assinatura', description: 'Streaming', amountCents: 3990, dayOfMonth: 31 }),
    rec({ id: 'parado', description: 'Academia', active: false }),
  ];
  // salário de janeiro já criado pela recorrência (pendente); o de dezembro foi associado ao crédito do banco (mês pulado)
  d.transactions.push(tx({ id: 'sal-jan', type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', date: '2027-01-05', status: 'pending', recurrenceId: 'salary', recurrenceMonth: '2027-01', source: 'salary' }));
  d.transactions.push(tx({ id: 'banco-dez', type: 'income', kind: 'outro_rendimento', description: 'Salario ALFA ALIMENTOS S.A.', amountCents: 390000, categoryId: 'outros_rec', date: '2026-12-05', status: 'paid', source: 'import' }));
  d.debts = [debt({ id: 'acme' }), debt({ id: 'quitada', name: 'Financiamento', remainingInstallments: 0 })];
  return d;
}
const deepFreeze = <T,>(o: T): T => { if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
const NUM = (m: ForecastMonth) => ({ ym: m.ym, incomeCents: m.incomeCents, fixedCents: m.fixedCents, debtCents: m.debtCents, variableCents: m.variableCents, netCents: m.netCents, endBalanceCents: m.endBalanceCents });

describe('antes e depois: a previsão de caixa do Raio-X não mudou', () => {
  const cases: [string, () => AppData][] = [['completo', fixture], ['vazio', () => emptyData()], ['só contas', () => ({ ...emptyData(), accounts: fixture().accounts })]];
  for (const mode of ['fatura', 'compra'] as const) {
    it(`mesmos números para 1 a 12 meses (cartão pelo mês da ${mode})`, () => {
      setCardMonthMode(mode);
      try {
        for (const [, make] of cases) for (const today of [TODAY, '2026-12-31', '2027-01-01']) for (let c = 1; c <= 12; c++) {
          const d = make();
          const now: CashForecast = cashForecast(d, today, c);
          expect(now).toEqual(legacyCashForecast(d, today, c));
          expect(now.months.every((m) => !('items' in m))).toBe(true); // o Raio-X não recebe nada a mais
        }
      } finally { setCardMonthMode('fatura'); }
    });
  }
});

describe('Previsto = Raio-X, mês a mês, em 12 meses', () => {
  it('entradas, saídas e saldo de cada mês futuro são os do Raio-X', () => {
    const d = fixture();
    const raio = cashForecast(d, TODAY, 12);
    expect(raio.months).toHaveLength(12);
    for (let k = 1; k < 12; k++) {
      const p = forecastMonth(d, TODAY, raio.months[k].ym)!;
      expect(NUM(p)).toEqual(NUM(raio.months[k]));
      expect(p.startCents).toBe(raio.startCents);
    }
  });
  it('a lista soma exatamente os totais (nada a mais, nada a menos)', () => {
    const d = fixture();
    for (const ym of monthRange('2027-01', '2027-11')) {
      const p = forecastMonth(d, TODAY, ym)!;
      const sum = (f: (i: (typeof p.items)[number]) => boolean) => p.items.filter(f).reduce((s, i) => s + i.amountCents, 0);
      expect(sum((i) => i.type === 'income')).toBe(p.incomeCents);
      expect(sum((i) => i.type === 'expense' && (i.kind === 'lancado' || i.kind === 'recorrente'))).toBe(p.fixedCents);
      expect(sum((i) => i.kind === 'divida')).toBe(p.debtCents);
      expect(sum((i) => i.kind === 'dia_a_dia')).toBe(p.variableCents);
      // agrupar as compras do cartão por fatura não muda a soma
      const rows = forecastRows(p.items, d.cards);
      expect(rows.reduce((s, r) => s + (r.type === 'income' ? r.amountCents : -r.amountCents), 0)).toBe(p.netCents);
    }
  });
  it('só meses futuros, até o alcance do Raio-X', () => {
    const d = fixture();
    expect(forecastMonth(d, TODAY, '2026-12')).toBeNull(); // mês atual: Receitas/Despesas normais
    expect(forecastMonth(d, TODAY, '2026-11')).toBeNull();
    expect(forecastMonth(d, TODAY, addMonthsYM('2026-12', FORECAST_MAX_MONTHS - 1))).not.toBeNull();
    expect(forecastMonth(d, TODAY, addMonthsYM('2026-12', FORECAST_MAX_MONTHS))).toBeNull();
  });
});

describe('o que entra na lista', () => {
  const d = fixture();
  const jan = forecastMonth(d, TODAY, '2027-01')!;
  const fev = forecastMonth(d, TODAY, '2027-02')!;
  const mar = forecastMonth(d, TODAY, '2027-03')!;
  const find = (p: typeof jan, f: (i: (typeof jan.items)[number]) => boolean) => p.items.filter(f);
  it('mês com o salário já criado pela recorrência: aparece uma vez (lançado), sem a recorrente junto', () => {
    expect(find(jan, (i) => i.description === 'Salário')).toEqual([expect.objectContaining({ kind: 'lancado', txId: 'sal-jan', type: 'income', amountCents: 390000 })]);
    expect(find(fev, (i) => i.description === 'Salário')).toEqual([expect.objectContaining({ kind: 'recorrente', recurrenceId: 'salary', date: '2027-02-05' })]);
  });
  it('mês associado ao crédito do banco (pulado) não aparece no previsto e o crédito recebido não é previsão', () => {
    const d2 = fixture();
    d2.recurrences[0] = { ...d2.recurrences[0], skipMonths: ['2026-12', '2027-02'] };
    const p = forecastMonth(d2, TODAY, '2027-02')!;
    expect(p.items.filter((i) => i.recurrenceId === 'salary' || i.txId === 'banco-dez')).toEqual([]);
    expect(p.incomeCents).toBe(fev.incomeCents - 390000);
  });
  it('recorrente encerrada, parada ou ainda não iniciada não entra; dia 31 vira o último dia do mês', () => {
    expect(find(fev, (i) => i.recurrenceId === 'parado')).toEqual([]);
    expect(find(forecastMonth(d, TODAY, '2027-07')!, (i) => i.recurrenceId === 'aluguel')).toEqual([]);
    expect(find(fev, (i) => i.recurrenceId === 'aluguel')).toHaveLength(1);
    expect(find(fev, (i) => i.recurrenceId === 'streaming')[0].date).toBe(makeDate('2027-02', 31));
  });
  it('cartão pelo vencimento da fatura; dívida sem lançamento entra, com lançamento não conta em dobro; quitada não entra', () => {
    expect(find(jan, (i) => !!i.cardId).map((i) => i.amountCents)).toEqual([30000, 12000]);
    expect(forecastRows(jan.items, d.cards).find((r) => r.label === 'Fatura Cartão Roxo')).toMatchObject({ amountCents: 42000, count: 2, date: '2027-01-10' });
    expect(find(jan, (i) => i.kind === 'divida')).toEqual([expect.objectContaining({ debtId: 'acme', amountCents: 45000, date: '2027-01-15' })]);
    expect(find(mar, (i) => i.kind === 'divida')).toEqual([]); // há o lançamento "Empréstimo ACME" em março
    expect(find(mar, (i) => i.description === 'Empréstimo ACME' && i.kind === 'lancado')).toHaveLength(1);
    expect(find(jan, (i) => i.debtId === 'quitada')).toEqual([]);
  });
  it('gasto do dia a dia: a média dos meses fechados, descontadas as compras já lançadas para o mês', () => {
    const avg = Math.round((90000 + 120000 + 60000) / 3);
    expect(find(fev, (i) => i.kind === 'dia_a_dia')[0].amountCents).toBe(avg); // a parcela "Loja C" é parcelada (não é dia a dia)
    expect(find(jan, (i) => i.kind === 'dia_a_dia')[0].amountCents).toBe(avg - 42000);
  });
});

describe('só leitura: nada é gravado e nada entra em Receitas e Despesas', () => {
  it('não altera os dados (congelados) e não cria lançamentos', () => {
    const d = deepFreeze(fixture());
    const before = JSON.stringify(d);
    for (const ym of monthRange('2027-01', '2027-11')) expect(() => forecastMonth(d, TODAY, ym)).not.toThrow();
    expect(JSON.stringify(d)).toBe(before);
  });
  it('Receitas e Despesas do mês (e os relatórios) contam só os lançamentos; o previsto fica de fora', () => {
    const d = fixture();
    const fev = forecastMonth(d, TODAY, '2027-02')!;
    const s = monthSummary(d, '2027-02');
    const real = d.transactions.filter((t) => costMonth(t) === '2027-02');
    expect(s.incomeCents).toBe(real.filter((t) => t.type === 'income').reduce((x, t) => x + t.amountCents, 0));
    expect(s.expenseCents).toBe(real.filter((t) => t.type === 'expense').reduce((x, t) => x + t.amountCents, 0));
    expect(s.incomeCents).toBe(0); // o salário de fevereiro é só previsão
    expect(fev.incomeCents).toBe(390000);
    expect(s.expenseCents).toBeLessThan(fev.fixedCents + fev.debtCents + fev.variableCents);
  });
});

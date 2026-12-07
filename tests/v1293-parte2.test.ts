import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteDB } from 'idb';
import { learnableVariant, payerMatch, reconcileSalary, salaryKey, variantFor } from '../src/domain/salary';
import { monthSummary } from '../src/domain/ledger';
import { closeDB, listSafetyCopies, mergeSettings } from '../src/db/db';
import { validateImported } from '../src/services/validate';
import { DEFAULT_SETTINGS, emptyData } from '../src/lib/defaults';
import { makeDate } from '../src/lib/dates';
import type { AppData, Recurrence, SalaryLink, SalaryVariant, Settings, Transaction } from '../src/lib/types';
import { answerSalaryQuestion, getState, init, keepSalaryLink, linkSalaryManually, reconcileSalaryNow, rollDay, undoSalaryLink, updateSettings, upsert } from '../src/state/store';

// Versão 1.29.3 — Parte 2 (decisão D2): o app aprende uma variação da descrição do pagador só depois da sua
// confirmação explícita; desfazer a associação que ensinou apaga a variação; associações automáticas que dependeram
// dela ficam "Precisa revisar" (nada é desfeito sozinho), com Manter ou Desfazer uma por uma.
// Pagador fictício "ALFA ALIMENTOS S.A.", conta "a", salário previsto de R$ 3.900 no dia 5. Nenhum dado real.
let n = 0;
const credit = (p: Partial<Transaction>): Transaction => ({ id: 'c' + n++, type: 'income', kind: 'outro_rendimento', description: 'PIX ALFA ALIMENT', amountCents: 390000, categoryId: 'outros_rec', date: '2026-12-05', paymentMethod: 'pix', status: 'paid', paidDate: '2026-12-05', accountId: 'a', source: 'import', fitId: 'f' + n, createdAt: n, ...p });
const SRC = { key: salaryKey('Salário ALFA ALIMENTOS S.A.'), label: 'Salário ALFA ALIMENTOS S.A.', accountId: 'a', confirmedAt: '2026-11-01T00:00:00.000Z' };
const withSalary = (s: Partial<Settings['salary']> = {}, bank: Partial<Settings['salary']['bank']> = {}): Settings => ({ ...DEFAULT_SETTINGS, salary: { ...DEFAULT_SETTINGS.salary, amountCents: 390000, payDay: 5, bank: { ...SRC, ...bank }, ...s } });
const VAR: SalaryVariant = { id: 'v1', key: salaryKey('PIX ALFA ALIMENT'), label: 'PIX ALFA ALIMENT', month: '2026-12', txId: 'dez', from: '2026-12-07', at: '2026-12-07T12:00:00.000Z' };

describe('o que pode ser aprendido (só o mesmo pagador, só com confirmação sua)', () => {
  const s = withSalary();
  const learn = (description: string, p: Partial<Transaction> = {}, settings = s) => learnableVariant(settings, credit({ description, ...p }));
  it('nome cortado pelo banco ou com palavra a mais do mesmo pagador: aprende', () => {
    expect(SRC.key).toBe('alfa alimentos');
    expect(learn('PIX ALFA ALIMENT')).toBe('alfa aliment');
    expect(learn('TED ALFA ALIMENTOS UNIDADE SUL')).toBe('alfa alimentos sul unidade');
    expect(learn('ALFA ALIMENTOS COMERCIO SA')).toBe('alfa alimentos comercio sa');
  });
  it('outro pagador, mesmo dividindo uma palavra, nunca é aprendido', () => {
    expect(payerMatch(SRC, 'BETA ALIMENTOS')).toBe('parecido'); // continua só perguntando
    expect(learn('BETA ALIMENTOS')).toBeUndefined();
    expect(learn('ALFA BEBIDAS')).toBeUndefined();
    expect(learn('Pix recebido Maria Souza')).toBeUndefined();
  });
  it('CPF/CNPJ diferente nunca é aprendido; o mesmo CNPJ libera nome de uma palavra', () => {
    const doc = withSalary({}, { doc: '12345678000190' });
    expect(learn('PIX ALFA ALIMENT 99.999.999/0001-99', {}, doc)).toBeUndefined();
    expect(learn('PIX ALFA ALIMENT 12.345.678/0001-90', {}, doc)).toBe('alfa aliment');
    const acme = withSalary({}, { key: 'acme ltda', label: 'ACME LTDA', doc: '12345678000190' });
    expect(learn('PIX ACME COMERCIO', {}, acme)).toBeUndefined(); // uma palavra em comum, sem CNPJ
    expect(learn('PIX ACME COMERCIO 12.345.678/0001-90', {}, acme)).toBe('acme comercio');
  });
  it('13º, férias, PLR, adiantamento, rescisão e palavras de outro pagamento (bônus, prêmio…) nunca são aprendidos', () => {
    for (const d of ['ADIANTAMENTO ALFA ALIMENT', 'FERIAS ALFA ALIMENTOS', 'PLR ALFA ALIMENTOS', 'RESCISAO ALFA ALIMENTOS', '13º SALARIO ALFA ALIMENT', 'ALFA ALIMENTOS BONUS', 'ALFA ALIMENTOS PREMIO', 'ALFA ALIMENTOS COMISSAO', 'ALFA ALIMENTOS REEMBOLSO', 'ALFA ALIMENTOS HORAS EXTRAS'])
      expect([d, learn(d)]).toEqual([d, undefined]);
  });
  it('descrição já reconhecida, já aprendida, sem nome, de outra conta ou lançada à mão: nada a aprender', () => {
    expect(learn('Salário ALFA ALIMENTOS S.A.')).toBeUndefined(); // igual
    expect(learn('ALFA ALIMENTOS SA')).toBeUndefined(); // o sufixo já é o mesmo pagador (parte 1)
    expect(learn('PIX ALFA ALIMENT', {}, withSalary({}, { variants: [VAR] }))).toBeUndefined();
    expect(learn('CRED SALARIO')).toBeUndefined();
    expect(learn('PIX ALFA ALIMENT', { accountId: 'b' })).toBeUndefined();
    expect(learn('PIX ALFA ALIMENT', { source: 'manual' })).toBeUndefined();
  });
  it('pagador fraco, sem conta ou sem salário pelo banco: nada é aprendido', () => {
    expect(learn('PIX ACME COMERCIO', {}, withSalary({}, { key: 'acme', label: 'ACME' }))).toBeUndefined();
    expect(learn('PIX ALFA ALIMENT', {}, withSalary({}, { accountId: undefined }))).toBeUndefined();
    expect(learnableVariant({ ...DEFAULT_SETTINGS, salary: { ...DEFAULT_SETTINGS.salary, amountCents: 390000 } }, credit({}))).toBeUndefined();
  });
});

describe('uso da variação aprendida na associação automática', () => {
  const REC: Recurrence = { id: 'salary', type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', paymentMethod: 'transferencia', accountId: 'a', dayOfMonth: 5, startMonth: '2026-12', active: true, source: 'salary' };
  const forecast = (ym: string): Transaction => ({ id: 'prev-' + ym, type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', date: makeDate(ym, 5), paymentMethod: 'transferencia', status: 'pending', accountId: 'a', recurrenceId: 'salary', recurrenceMonth: ym, source: 'salary', createdAt: 1 });
  const run = (txs: Transaction[], s: Settings, today = '2027-01-06', months = ['2027-01']) => {
    const d: AppData = { ...emptyData(), accounts: [{ id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' }] };
    d.recurrences = [REC];
    d.transactions = [...months.map(forecast), ...txs];
    return reconcileSalary(d, s, today);
  };
  const jan = (p: Partial<Transaction> = {}) => credit({ id: 'jan', date: '2027-01-05', paidDate: '2027-01-05', ...p });
  it('sem variação: a mesma descrição só pergunta', () => {
    const r = run([jan()], withSalary({ rulesFrom: '2026-12-04' }));
    expect(r.link).toEqual([]);
    expect(r.questions).toMatchObject([{ kind: 'parecido', month: '2027-01' }]);
  });
  it('com a variação: associa sozinho e registra qual variação foi usada', () => {
    const r = run([jan()], withSalary({ rulesFrom: '2026-12-04' }, { variants: [VAR] }));
    expect(r.questions).toEqual([]);
    expect(r.link).toMatchObject([{ month: '2027-01', tx: { id: 'jan' }, via: 'v1' }]);
    // reconhecido pela regra normal: não depende da variação
    const r2 = run([jan({ description: 'Salário ALFA ALIMENTOS S.A.' })], withSalary({ rulesFrom: '2026-12-04' }, { variants: [VAR] }));
    expect(r2.link[0].via).toBeUndefined();
  });
  it('crédito com data anterior ao aprendizado continua perguntando (a dúvida antiga não muda sozinha)', () => {
    const dec = credit({ id: 'dez2', date: '2026-12-05' });
    expect(variantFor({ ...SRC, variants: [VAR] }, dec)).toBeUndefined();
    const r = run([dec], withSalary({ rulesFrom: '2026-12-04' }, { variants: [VAR] }), '2026-12-08', ['2026-12']);
    expect(r.link).toEqual([]);
    expect(r.questions).toMatchObject([{ kind: 'parecido', month: '2026-12' }]);
  });
  it('a variação não libera CNPJ diferente, valor fora da margem, dois créditos nem 13º', () => {
    const s = withSalary({ rulesFrom: '2026-12-04' }, { variants: [VAR], doc: '12345678000190' });
    expect(run([jan({ description: 'PIX ALFA ALIMENT 99.999.999/0001-99' })], s).link).toEqual([]);
    expect(run([jan({ amountCents: 600000 })], s).questions.map((q) => q.kind)).toEqual(['valor']);
    expect(run([jan(), jan({ id: 'jan2', date: '2027-01-06' })], s).questions.map((q) => q.kind)).toEqual(['dois']);
    const r = run([jan({ description: '13 SALARIO ALFA ALIMENT' })], s);
    expect(salaryKey('13 SALARIO ALFA ALIMENT')).toBe(VAR.key);
    expect(r.link).toEqual([]);
    expect(r.questions.map((q) => q.kind)).toEqual(['parecido']);
  });
  it('"Precisa revisar" vira pergunta só para associação ativa, não revisada', () => {
    const link = (p: Partial<SalaryLink>): SalaryLink => ({ month: '2027-01', txId: 'jan', amountCents: 390000, date: '2027-01-05', forecastCents: 390000, how: 'auto', at: 'x', viaVariant: 'v1', reviewAt: '2027-01-10T00:00:00.000Z', ...p });
    expect(run([jan()], withSalary({ links: [link({})] })).questions).toMatchObject([{ kind: 'revisar', month: '2027-01', tx: { id: 'jan' } }]);
    expect(run([jan()], withSalary({ links: [link({ keptAt: '2027-01-11T00:00:00.000Z' })] })).questions.filter((q) => q.kind === 'revisar')).toEqual([]);
    expect(run([jan()], withSalary({ links: [link({ undoneAt: '2027-01-11T00:00:00.000Z' })] })).questions.filter((q) => q.kind === 'revisar')).toEqual([]);
  });
});

describe('compatibilidade (backups e configurações)', () => {
  it('variações e marcas de revisão inválidas são descartadas; backups antigos continuam aceitos', () => {
    const m = mergeSettings({ salary: { ...DEFAULT_SETTINGS.salary, bank: { ...SRC, variants: [VAR, { id: 'x' }, null, { ...VAR, id: 'v2', from: 'ontem' }] }, links: [{ month: '2027-01', txId: 't', amountCents: 1, forecastCents: 1, how: 'auto', at: 'x', viaVariant: 'v1', reviewAt: 5, keptAt: '' }] } } as unknown as Partial<Settings>);
    expect(m.salary.bank?.variants).toEqual([VAR]);
    expect(m.salary.links![0]).toMatchObject({ viaVariant: 'v1' });
    expect(m.salary.links![0].reviewAt).toBeUndefined();
    expect(m.salary.links![0].keptAt).toBeUndefined();
    expect(mergeSettings({ salary: { ...DEFAULT_SETTINGS.salary, bank: SRC } }).salary.bank?.variants).toBeUndefined();
    const { settings } = validateImported({ schema: 6, data: { transactions: [] }, settings: { salary: { amountCents: 100, payDay: 3, savePct: 0, investPct: 0, bank: { ...SRC, variants: [VAR] } } } });
    expect(mergeSettings(settings as Partial<Settings>).salary.bank?.variants).toEqual([VAR]);
  });
});

describe('no aparelho: aprender, usar, desfazer, revisar (dezembro → março, com a data controlada)', () => {
  const at = (d: string) => vi.setSystemTime(new Date(d + 'T12:00:00Z'));
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-12-07');
    await closeDB();
    await deleteDB('grefinacia');
    await init();
    await upsert('accounts', { id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' });
    await updateSettings({ salary: { ...getState().settings.salary, amountCents: 390000, payDay: 5, accountId: 'a', bank: SRC } });
    await upsert('recurrences', { id: 'salary', type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', paymentMethod: 'transferencia', accountId: 'a', dayOfMonth: 5, startMonth: '2026-12', active: true, source: 'salary' });
    await rollDay();
  });
  afterEach(() => vi.useRealTimers());
  const S = () => getState().settings.salary;
  const link = (m: string) => (S().links ?? []).find((l) => l.month === m && !l.undoneAt);
  const occ = (m: string) => getState().data.transactions.filter((t) => t.recurrenceId === 'salary' && t.recurrenceMonth === m);
  const snapshot = (id: string) => JSON.stringify(getState().data.transactions.find((t) => t.id === id));
  const questions = () => reconcileSalary(getState().data, getState().settings, getState().today).questions;
  // o app guarda só as cópias mais recentes: confere que surgiu uma cópia nova "salario" (relógio avança 1 minuto antes)
  const newestCopy = async () => (await listSafetyCopies())[0];
  const tick = () => vi.setSystemTime(new Date(Date.now() + 60_000));
  const expectNewCopy = async (before: Awaited<ReturnType<typeof newestCopy>>) => {
    const now = await newestCopy();
    expect(now?.id).not.toBe(before?.id);
    expect(now?.reason).toBe('salario');
  };
  const arrive = async (day: string, id: string, description = 'PIX ALFA ALIMENT') => {
    at(day);
    await rollDay();
    await upsert('transactions', credit({ id, description, date: makeDate(day.slice(0, 7), 5), paidDate: makeDate(day.slice(0, 7), 5) }));
    await reconcileSalaryNow();
  };

  it('fluxo completo da decisão D2', async () => {
    // dezembro: descrição cortada pelo banco → só pergunta
    await upsert('transactions', credit({ id: 'dez' }));
    await reconcileSalaryNow();
    expect(S().rulesFrom).toBe('2026-12-07');
    expect(link('2026-12')).toBeUndefined();
    const q = questions();
    expect(q).toMatchObject([{ kind: 'parecido', month: '2026-12' }]);
    const copy0 = await newestCopy();
    tick();
    await answerSalaryQuestion(q[0], 'dez'); // você confirma: "é o salário"
    expect(link('2026-12')).toMatchObject({ how: 'voce', txId: 'dez', learnedVariant: expect.any(String) });
    expect(S().bank?.variants).toMatchObject([{ key: 'alfa aliment', month: '2026-12', txId: 'dez', from: '2026-12-07' }]);
    const vid = S().bank!.variants![0].id;
    expect(link('2026-12')!.learnedVariant).toBe(vid);
    await expectNewCopy(copy0);

    // janeiro e fevereiro: a mesma descrição associa sozinha (dependem da variação)
    await arrive('2027-01-06', 'jan');
    await arrive('2027-02-06', 'fev');
    expect(link('2027-01')).toMatchObject({ how: 'auto', viaVariant: vid });
    expect(link('2027-02')).toMatchObject({ how: 'auto', viaVariant: vid });
    expect(occ('2027-01')).toEqual([]);
    expect(occ('2027-02')).toEqual([]);
    const before = { dez: snapshot('dez'), jan: snapshot('jan'), fev: snapshot('fev') };
    const amount = S().amountCents;

    // você desfaz dezembro (a associação que ensinou): a variação some; janeiro e fevereiro ficam, marcados
    const copy1 = await newestCopy();
    tick();
    expect(await undoSalaryLink('2026-12')).toBeNull();
    expect(S().bank?.variants).toEqual([]);
    expect(occ('2026-12')).toHaveLength(1); // a previsão de dezembro voltou (uma só)
    expect(link('2027-01')).toMatchObject({ reviewAt: expect.any(String) });
    expect(link('2027-02')).toMatchObject({ reviewAt: expect.any(String) });
    expect(occ('2027-01')).toEqual([]); // nada foi desfeito sozinho
    expect(occ('2027-02')).toEqual([]);
    await expectNewCopy(copy1);
    expect(questions().filter((x) => x.kind === 'revisar').map((x) => x.month)).toEqual(['2027-01', '2027-02']);

    // janeiro: "Manter" — a associação e o histórico ficam; a variação não volta
    const copy2 = await newestCopy();
    tick();
    expect(await keepSalaryLink('2027-01')).toBeNull();
    expect(link('2027-01')).toMatchObject({ keptAt: expect.any(String), viaVariant: vid });
    expect(S().bank?.variants).toEqual([]);
    await expectNewCopy(copy2);
    expect(await keepSalaryLink('2027-01')).toBe('Nada para revisar neste mês.');

    // fevereiro: "Desfazer" — só este mês; a previsão volta
    const rev = questions().find((x) => x.kind === 'revisar');
    expect(rev).toMatchObject({ month: '2027-02' });
    await answerSalaryQuestion(rev!, 'desfazer');
    expect(link('2027-02')).toBeUndefined();
    expect(occ('2027-02')).toHaveLength(1);
    expect(link('2027-01')).toBeDefined(); // janeiro continua associado
    expect(questions().filter((x) => x.kind === 'revisar')).toEqual([]);

    // março: a mesma descrição volta a perguntar (a variação não foi recriada pelo "Manter")
    await arrive('2027-03-06', 'mar');
    expect(link('2027-03')).toBeUndefined();
    expect(questions()).toMatchObject([{ kind: 'parecido', month: '2027-03' }]);

    // nada do banco foi alterado; o salário cadastrado não mudou; histórico preservado
    expect({ dez: snapshot('dez'), jan: snapshot('jan'), fev: snapshot('fev') }).toEqual(before);
    expect(S().amountCents).toBe(amount);
    expect((S().links ?? []).map((l) => [l.month, l.undoneAt ? 'desfeita' : 'ativa'])).toEqual([['2026-12', 'desfeita'], ['2027-01', 'ativa'], ['2027-02', 'desfeita']]);
    expect(monthSummary(getState().data, '2027-01').incomeCents).toBe(390000); // janeiro conta uma vez só
  });

  it('confirmar um crédito de outro pagador associa o mês (escolha sua), mas não ensina nada', async () => {
    await upsert('transactions', credit({ id: 'beta', description: 'PIX BETA ALIMENTOS' }));
    await reconcileSalaryNow();
    const q = questions();
    expect(q).toMatchObject([{ kind: 'parecido', month: '2026-12' }]);
    await answerSalaryQuestion(q[0], 'beta');
    expect(link('2026-12')).toMatchObject({ how: 'voce', txId: 'beta' });
    expect(link('2026-12')!.learnedVariant).toBeUndefined();
    expect(S().bank?.variants).toBeUndefined();
  });

  it('"não é o salário" e associação desfeita sem ter ensinado nada não mexem em variações nem marcam revisão', async () => {
    await upsert('transactions', credit({ id: 'dez' }));
    await reconcileSalaryNow();
    await answerSalaryQuestion(questions()[0], 'nenhum');
    expect(S().bank?.variants).toBeUndefined();
    expect(link('2026-12')).toBeUndefined();
    // associação à mão de um crédito com a descrição igual à confirmada: nada a aprender; desfazer não marca nada
    await upsert('transactions', credit({ id: 'igual', description: 'Salário ALFA ALIMENTOS S.A.', date: '2026-12-06' }));
    expect(await linkSalaryManually('2026-12', 'igual')).toBeNull();
    expect(link('2026-12')!.learnedVariant).toBeUndefined();
    await undoSalaryLink('2026-12');
    expect((S().links ?? []).some((l) => l.reviewAt)).toBe(false);
  });

  it('associar à mão um crédito do mesmo pagador com descrição diferente também ensina (é confirmação sua)', async () => {
    await upsert('transactions', credit({ id: 'dez' }));
    expect(await linkSalaryManually('2026-12', 'dez')).toBeNull();
    expect(S().bank?.variants).toMatchObject([{ key: 'alfa aliment', txId: 'dez' }]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteDB } from 'idb';
import { bankCreditsForPick, creditsFor13, mentions13, reconcileSalary, salaryCandidates, salaryKey, spendableView, thirteenthBlock, thirteenthByTx, thirteenthIds } from '../src/domain/salary';
import { monthSummary } from '../src/domain/ledger';
import { closeDB, listSafetyCopies, mergeSettings } from '../src/db/db';
import { validateImported } from '../src/services/validate';
import { DEFAULT_SETTINGS, emptyData } from '../src/lib/defaults';
import { makeDate } from '../src/lib/dates';
import type { AppData, Recurrence, SalaryLink, Settings, ThirteenthMark, Transaction } from '../src/lib/types';
import { getState, init, linkSalaryManually, markThirteenth, reconcileSalaryNow, remove, rollDay, setThirteenthInFree, unmarkThirteenth, updateSettings, upsert } from '../src/state/store';

// Versão 1.29.3 — Parte 3 (decisão D3): você marca à mão um crédito do banco como 13º (1ª ou 2ª parcela). A marcação
// fica nas configurações; o lançamento do banco não muda; crédito marcado nunca vira salário e não conta duas vezes;
// o 13º fica fora do "Livre para gastar" por padrão, com opção para incluir. O app não classifica pelo valor nem pela
// data. Pagador fictício "ALFA ALIMENTOS S.A.", conta "a", salário previsto de R$ 3.900 no dia 5. Nenhum dado real.
let n = 0;
const credit = (p: Partial<Transaction>): Transaction => ({ id: 'c' + n++, type: 'income', kind: 'outro_rendimento', description: 'Salário ALFA ALIMENTOS S.A.', amountCents: 390000, categoryId: 'outros_rec', date: '2026-12-05', paymentMethod: 'pix', status: 'paid', paidDate: '2026-12-05', accountId: 'a', source: 'import', fitId: 'f' + n, createdAt: n, ...p });
const SRC = { key: salaryKey('Salário ALFA ALIMENTOS S.A.'), label: 'Salário ALFA ALIMENTOS S.A.', accountId: 'a', confirmedAt: '2026-11-01T00:00:00.000Z' };
const mark = (p: Partial<ThirteenthMark>): ThirteenthMark => ({ id: 'm' + n++, txId: 't13', year: 2026, parcel: 2, amountCents: 160000, date: '2026-12-18', label: '13 SALARIO ALFA ALIMENTOS', at: '2026-12-19T10:00:00.000Z', ...p });
const withSalary = (s: Partial<Settings['salary']> = {}): Settings => ({ ...DEFAULT_SETTINGS, salary: { ...DEFAULT_SETTINGS.salary, amountCents: 390000, payDay: 5, savePct: 0, investPct: 0, bank: SRC, ...s } });
const REC: Recurrence = { id: 'salary', type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', paymentMethod: 'transferencia', accountId: 'a', dayOfMonth: 5, startMonth: '2026-12', active: true, source: 'salary' };
const forecast = (ym: string): Transaction => ({ id: 'prev-' + ym, type: 'income', kind: 'salario', description: 'Salário', amountCents: 390000, categoryId: 'salario', date: makeDate(ym, 5), paymentMethod: 'transferencia', status: 'pending', accountId: 'a', recurrenceId: 'salary', recurrenceMonth: ym, source: 'salary', createdAt: 1 });
const appData = (txs: Transaction[], months: string[] = ['2026-12']): AppData => ({ ...emptyData(), accounts: [{ id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' }], recurrences: [REC], transactions: [...months.map(forecast), ...txs] });

describe('qual crédito está marcado (só leitura; nada é gravado)', () => {
  it('pelo id; desmarcado não conta', () => {
    const d = appData([credit({ id: 't13' })]);
    expect([...thirteenthIds(d, withSalary({ thirteenth: [mark({})] }))]).toEqual(['t13']);
    expect([...thirteenthIds(d, withSalary({ thirteenth: [mark({ undoneAt: '2026-12-20T00:00:00.000Z' })] }))]).toEqual([]);
    expect([...thirteenthIds(d, withSalary())]).toEqual([]);
  });
  it('crédito que saiu e voltou com a mesma identificação do banco continua marcado; se houver dúvida, não', () => {
    const m = mark({ fitId: 'FIT-13', payerKey: salaryKey('13 SALARIO ALFA ALIMENTOS') });
    const back = credit({ id: 'novo', fitId: 'FIT-13', description: '13 SALARIO ALFA ALIMENTOS', amountCents: 160000, date: '2026-12-18' });
    expect(thirteenthByTx(appData([back]), withSalary({ thirteenth: [m] })).get('novo')?.id).toBe(m.id);
    // outro valor ou outra identificação: não é o mesmo crédito
    expect([...thirteenthIds(appData([{ ...back, amountCents: 160001 }]), withSalary({ thirteenth: [m] }))]).toEqual([]);
    expect([...thirteenthIds(appData([{ ...back, fitId: 'OUTRO' }]), withSalary({ thirteenth: [m] }))]).toEqual([]);
    // sem identificação do banco e dois créditos iguais: o app não escolhe
    const m2 = mark({ payerKey: salaryKey('13 SALARIO ALFA ALIMENTOS') });
    const twin = (id: string) => credit({ id, fitId: undefined, description: '13 SALARIO ALFA ALIMENTOS', amountCents: 160000, date: '2026-12-18' });
    expect([...thirteenthIds(appData([twin('x')]), withSalary({ thirteenth: [m2] }))]).toEqual(['x']);
    expect([...thirteenthIds(appData([twin('x'), twin('y')]), withSalary({ thirteenth: [m2] }))]).toEqual([]);
  });
});

describe('13º marcado nunca vira salário nem pergunta', () => {
  it('a dúvida do mês some quando o crédito é marcado como 13º; a previsão do salário continua (não conta duas vezes)', () => {
    const t = credit({ id: 't13', description: 'PIX ALFA ALIMENT' }); // descrição parecida → dúvida
    const d = appData([t]);
    expect(reconcileSalary(d, withSalary(), '2026-12-08').questions).toMatchObject([{ kind: 'parecido', month: '2026-12' }]);
    const r = reconcileSalary(d, withSalary({ thirteenth: [mark({ amountCents: 390000, date: '2026-12-05' })] }), '2026-12-08');
    expect(r.questions).toEqual([]);
    expect(r.link).toEqual([]);
  });
  it('dois créditos do pagador: com um marcado como 13º, o outro segue a regra normal do salário', () => {
    const d = appData([credit({ id: 't13', amountCents: 200000, date: '2026-12-03' }), credit({ id: 'sal' })]);
    expect(reconcileSalary(d, withSalary(), '2026-12-08').questions.map((q) => q.kind)).toEqual(['dois']);
    const r = reconcileSalary(d, withSalary({ thirteenth: [mark({ amountCents: 200000, date: '2026-12-03' })] }), '2026-12-08');
    expect(r.questions).toEqual([]);
    expect(r.link).toMatchObject([{ month: '2026-12', tx: { id: 'sal' } }]);
  });
  it('não aparece como sugestão de salário nem na escolha à mão do salário', () => {
    const list = [credit({ id: 't13', date: '2026-11-28' }), credit({ id: 'x1', date: '2026-10-05' }), credit({ id: 'x2', date: '2026-11-05' })];
    const d = appData(list, []);
    const s = { ...DEFAULT_SETTINGS, salary: { ...DEFAULT_SETTINGS.salary, thirteenth: [mark({ date: '2026-11-28', amountCents: 390000 })] } };
    expect(salaryCandidates(d, s, '2026-12-01')[0].txIds.sort()).toEqual(['x1', 'x2']);
    expect(bankCreditsForPick(d, s, '2026-12-01').map((t) => t.id)).not.toContain('t13');
    expect(creditsFor13(d, s, '2026-12-01').map((t) => t.id)).toEqual(['x2', 'x1']); // marcado não aparece de novo
  });
  it('a sugestão do salário tira nome, valor e dia dos créditos que não falam em 13º (o 13º continua no grupo)', () => {
    const list = [credit({ id: 'x1', date: '2026-10-05' }), credit({ id: 'x2', date: '2026-11-05' }), credit({ id: 'x3', date: '2026-12-05' }), credit({ id: 'd13', description: 'Pix recebido - 13 SALARIO ALFA ALIMENTOS', amountCents: 160000, date: '2026-12-18' })];
    const c = salaryCandidates(appData(list, []), DEFAULT_SETTINGS, '2026-12-19')[0];
    expect(c).toMatchObject({ label: 'Salário ALFA ALIMENTOS S.A.', amountCents: 390000, payDay: 5 });
    expect(c.txIds).toContain('d13'); // nada é marcado nem descartado sozinho
    // só créditos com 13º: usa o que tem
    const only = salaryCandidates(appData([credit({ id: 'a', description: '13 SALARIO ALFA', date: '2026-11-28', amountCents: 195000 }), credit({ id: 'b', description: '13 SALARIO ALFA', date: '2026-12-18', amountCents: 160000 })], []), DEFAULT_SETTINGS, '2026-12-19');
    expect(only[0]?.label).toBe('13 SALARIO ALFA');
  });
  it('sem classificação automática: a descrição com 13º só gera dica; nada é marcado sozinho', () => {
    const t = credit({ id: 't13', description: '13 SALARIO ALFA ALIMENTOS', date: '2026-12-05' });
    expect(mentions13(t)).toBe(true);
    expect(mentions13(credit({ description: 'PIX ALFA 13/11' }))).toBe(false);
    const d = appData([t]);
    expect([...thirteenthIds(d, withSalary())]).toEqual([]);
    // continua só perguntando, como na parte 1 (nunca associa sozinho)
    const r = reconcileSalary(d, withSalary({ rulesFrom: '2026-12-01' }), '2026-12-08');
    expect(r.link).toEqual([]);
    expect(r.questions.map((q) => q.kind)).toEqual(['parecido']);
  });
});

describe('o que pode ser marcado', () => {
  const sal = credit({ id: 'sal' });
  const t13 = credit({ id: 't13', description: '13 SALARIO ALFA ALIMENTOS', amountCents: 160000, date: '2026-12-18' });
  const manual = credit({ id: 'man', source: 'manual' });
  const d = appData([sal, t13, manual, credit({ id: 'ano-que-vem', date: '2027-11-28', amountCents: 195000 })]);
  const link: SalaryLink = { month: '2026-12', txId: 'sal', amountCents: 390000, date: '2026-12-05', forecastCents: 390000, how: 'auto', at: 'x' };
  it('só crédito do banco, não associado ao salário, não marcado, uma parcela de cada por ano', () => {
    const s = withSalary({ links: [link] });
    expect(thirteenthBlock(d, s, 't13', 2)).toBeNull();
    expect(thirteenthBlock(d, s, 'sumiu', 2)).toMatch(/não está mais no app/);
    expect(thirteenthBlock(d, s, 'man', 2)).toMatch(/Só créditos que vieram do banco/);
    expect(thirteenthBlock(d, s, 'sal', 2)).toMatch(/associado ao salário de dezembro.*Desfaça/);
    const s2 = withSalary({ links: [link], thirteenth: [mark({})] });
    expect(thirteenthBlock(d, s2, 't13', 1)).toMatch(/já está marcado/);
    const other = credit({ id: 'outro', amountCents: 150000, date: '2026-12-19' });
    const d2 = { ...d, transactions: [...d.transactions, other] };
    expect(thirteenthBlock(d2, s2, 'outro', 2)).toMatch(/2ª parcela do 13º de 2026 já está marcada.*Desmarque/);
    expect(thirteenthBlock(d2, s2, 'outro', 1)).toBeNull();
    expect(thirteenthBlock(d2, s2, 'ano-que-vem', 2)).toBeNull(); // outro ano
    // desmarcada não bloqueia
    expect(thirteenthBlock(d2, withSalary({ thirteenth: [mark({ undoneAt: 'x' })] }), 'outro', 2)).toBeNull();
  });
});

describe('"Livre para gastar" (D3: fora por padrão; você pode incluir)', () => {
  // o banco classificou o 13º como salário: sem a marcação ele contava como salário recebido
  const t13 = credit({ id: 't13', kind: 'salario', categoryId: 'salario', description: '13 SALARIO ALFA ALIMENTOS', amountCents: 160000, date: '2026-12-18', paidDate: '2026-12-18' });
  const m = mark({});
  it('sem marcação (como era): o 13º classificado pelo banco conta como salário recebido', () => {
    const v = spendableView(appData([t13]), withSalary(), '2026-12', '2026-12-20');
    expect(v).toMatchObject({ incomeSource: 'recebido', thirteenthCents: 0, thirteenthIncluded: false });
    expect(v.plan.incomeCents).toBe(160000);
  });
  it('marcado: fica fora por padrão, a receita do plano é o salário', () => {
    const v = spendableView(appData([t13]), withSalary({ thirteenth: [m] }), '2026-12', '2026-12-20');
    expect(v).toMatchObject({ incomeSource: 'previsto', thirteenthCents: 160000, thirteenthIncluded: false });
    expect(v.plan.incomeCents).toBe(390000);
  });
  it('com a opção ligada: entra uma vez, somado ao salário', () => {
    const v = spendableView(appData([t13]), withSalary({ thirteenth: [m], thirteenthInFree: true }), '2026-12', '2026-12-20');
    expect(v).toMatchObject({ thirteenthCents: 160000, thirteenthIncluded: true });
    expect(v.plan.incomeCents).toBe(390000 + 160000);
  });
  it('com o salário do banco associado: salário + 13º só se você incluir (nunca duas vezes)', () => {
    const sal = credit({ id: 'sal' });
    const link: SalaryLink = { month: '2026-12', txId: 'sal', amountCents: 390000, date: '2026-12-05', forecastCents: 390000, how: 'auto', at: 'x' };
    const d = { ...appData([sal, t13]), transactions: [sal, t13] }; // previsão já saiu
    expect(spendableView(d, withSalary({ links: [link], thirteenth: [m] }), '2026-12', '2026-12-20').plan.incomeCents).toBe(390000);
    expect(spendableView(d, withSalary({ links: [link], thirteenth: [m], thirteenthInFree: true }), '2026-12', '2026-12-20').plan.incomeCents).toBe(550000);
  });
  it('sem salário cadastrado: as outras receitas contam, o 13º só com a opção', () => {
    const other = credit({ id: 'o', description: 'PIX JOAO', amountCents: 50000, date: '2026-12-10' });
    const s = (x: Partial<Settings['salary']>) => ({ ...DEFAULT_SETTINGS, salary: { ...DEFAULT_SETTINGS.salary, savePct: 0, investPct: 0, ...x } });
    const d = { ...appData([]), transactions: [t13, other] };
    expect(spendableView(d, s({ thirteenth: [m] }), '2026-12', '2026-12-20').plan.incomeCents).toBe(50000);
    expect(spendableView(d, s({ thirteenth: [m], thirteenthInFree: true }), '2026-12', '2026-12-20').plan.incomeCents).toBe(210000);
  });
  it('o 13º continua nas receitas do mês e no saldo (é dinheiro recebido)', () => {
    const d = appData([t13], []);
    expect(monthSummary(d, '2026-12').incomeCents).toBe(160000);
  });
});

describe('compatibilidade (backups e configurações)', () => {
  it('marcações inválidas são descartadas; a opção só liga com true; backups antigos continuam aceitos', () => {
    const ok = mark({ fitId: 'F', payerKey: 'alfa alimentos' });
    const raw = [ok, null, { id: 'x' }, mark({ parcel: 3 as 1 }), mark({ date: 'ontem' }), mark({ year: 2026.5 }), mark({ fitId: '' as string, undoneAt: 7 as unknown as string })];
    const m = mergeSettings({ salary: { ...DEFAULT_SETTINGS.salary, thirteenth: raw, thirteenthInFree: 'sim' } } as unknown as Partial<Settings>);
    expect(m.salary.thirteenth).toHaveLength(2);
    expect(m.salary.thirteenth![0]).toEqual(ok);
    expect(m.salary.thirteenth![1].fitId).toBeUndefined();
    expect(m.salary.thirteenth![1].undoneAt).toBeUndefined();
    expect(m.salary.thirteenthInFree).toBeUndefined();
    expect(mergeSettings({ salary: { ...DEFAULT_SETTINGS.salary, thirteenthInFree: true } }).salary.thirteenthInFree).toBe(true);
    // backup antigo (sem os campos novos)
    const old = mergeSettings({ salary: { ...DEFAULT_SETTINGS.salary, bank: SRC } });
    expect(old.salary.thirteenth).toBeUndefined();
    expect(old.salary.thirteenthInFree).toBeUndefined();
    const { settings } = validateImported({ schema: 6, data: { transactions: [] }, settings: { salary: { amountCents: 100, payDay: 3, savePct: 0, investPct: 0, thirteenth: [ok], thirteenthInFree: true } } });
    const back = mergeSettings(settings as Partial<Settings>);
    expect(back.salary.thirteenth).toEqual([ok]);
    expect(back.salary.thirteenthInFree).toBe(true);
  });
});

describe('no aparelho: marcar, recusar, incluir, desmarcar (dezembro, com a data controlada)', () => {
  const at = (d: string) => vi.setSystemTime(new Date(d + 'T12:00:00Z'));
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-12-19');
    await closeDB();
    await deleteDB('grefinacia');
    await init();
    await upsert('accounts', { id: 'a', name: 'Conta', kind: 'corrente', initialCents: 0, initialDate: '2026-01-01' });
    await updateSettings({ salary: { ...getState().settings.salary, amountCents: 390000, payDay: 5, accountId: 'a', savePct: 0, investPct: 0, bank: SRC } });
    await upsert('recurrences', REC);
    await rollDay();
  });
  afterEach(() => vi.useRealTimers());
  const S = () => getState().settings.salary;
  const snapshot = () => JSON.stringify([...getState().data.transactions].sort((a, b) => a.id.localeCompare(b.id)));
  const newestCopy = async () => (await listSafetyCopies())[0];
  const tick = () => vi.setSystemTime(new Date(Date.now() + 60_000));
  const expectNewCopy = async (before: Awaited<ReturnType<typeof newestCopy>>) => {
    const now = await newestCopy();
    expect(now?.id).not.toBe(before?.id);
    expect(now?.reason).toBe('salario');
  };
  const view = () => spendableView(getState().data, getState().settings, '2026-12', getState().today);

  it('fluxo completo da decisão D3', async () => {
    // salário de dezembro associado sozinho; 13º (2ª parcela) chega no dia 18, classificado pelo banco como salário
    await upsert('transactions', credit({ id: 'sal' }));
    await upsert('transactions', credit({ id: 't13', kind: 'salario', categoryId: 'salario', description: '13 SALARIO ALFA ALIMENTOS', amountCents: 160000, date: '2026-12-18', paidDate: '2026-12-18', fitId: 'FIT-13' }));
    await reconcileSalaryNow();
    expect((S().links ?? []).filter((l) => !l.undoneAt).map((l) => l.txId)).toEqual(['sal']);
    expect(view().plan.incomeCents).toBe(550000); // sem a marcação, o 13º contava como salário (em dobro no plano)
    const before = snapshot();
    const recBefore = JSON.stringify(getState().data.recurrences);

    // recusas: o salário associado não pode ser 13º; nada muda e nenhuma cópia é feita
    const c0 = await newestCopy();
    tick();
    expect(await markThirteenth('sal', 1)).toMatch(/associado ao salário/);
    expect(await newestCopy()).toEqual(c0);

    // marcar o 13º: cópia antes; o lançamento e a previsão não mudam
    expect(await markThirteenth('t13', 2)).toBeNull();
    await expectNewCopy(c0);
    expect(S().thirteenth).toMatchObject([{ txId: 't13', parcel: 2, year: 2026, amountCents: 160000, date: '2026-12-18', fitId: 'FIT-13', label: '13 SALARIO ALFA ALIMENTOS' }]);
    expect(snapshot()).toBe(before);
    expect(JSON.stringify(getState().data.recurrences)).toBe(recBefore);
    expect(view()).toMatchObject({ thirteenthCents: 160000, thirteenthIncluded: false });
    expect(view().plan.incomeCents).toBe(390000);

    // não vira salário: associar à mão é recusado; marcar de novo também
    expect(await linkSalaryManually('2027-01', 't13')).toMatch(/marcado como 13º/);
    expect(await markThirteenth('t13', 1)).toMatch(/já está marcado/);
    await upsert('transactions', credit({ id: 'outro', description: 'PIX ALFA ALIMENT', amountCents: 150000, date: '2026-12-19', paidDate: '2026-12-19' }));
    expect(await markThirteenth('outro', 2)).toMatch(/2ª parcela do 13º de 2026 já está marcada/);
    await reconcileSalaryNow();
    expect((S().links ?? []).filter((l) => !l.undoneAt).map((l) => l.txId)).toEqual(['sal']);

    // incluir no "Livre para gastar" e voltar (só preferência; nenhum lançamento muda)
    const snap2 = snapshot();
    await setThirteenthInFree(true);
    expect(S().thirteenthInFree).toBe(true);
    expect(view().plan.incomeCents).toBe(550000);
    await setThirteenthInFree(false);
    expect(S().thirteenthInFree).toBeUndefined();
    expect(view().plan.incomeCents).toBe(390000);
    expect(snapshot()).toBe(snap2);

    // o crédito sai do app e volta com a mesma identificação do banco: continua marcado
    const t13 = getState().data.transactions.find((t) => t.id === 't13')!;
    await remove('transactions', 't13');
    await upsert('transactions', { ...t13, id: 't13-de-novo' });
    expect([...thirteenthIds(getState().data, getState().settings)]).toEqual(['t13-de-novo']);
    expect(view().thirteenthCents).toBe(160000);

    // desmarcar: cópia antes; fica no histórico; o crédito volta a ser receita comum
    const c1 = await newestCopy();
    tick();
    const id = S().thirteenth![0].id;
    expect(await unmarkThirteenth(id)).toBeNull();
    await expectNewCopy(c1);
    expect(S().thirteenth![0]).toMatchObject({ id, undoneAt: expect.any(String) });
    expect([...thirteenthIds(getState().data, getState().settings)]).toEqual([]);
    expect(await unmarkThirteenth(id)).toMatch(/não encontrada/);
    // depois de desmarcar, dá para marcar a mesma parcela de novo
    expect(await markThirteenth('t13-de-novo', 2)).toBeNull();
    expect(S().thirteenth!.filter((m) => !m.undoneAt)).toHaveLength(1);
  });
});

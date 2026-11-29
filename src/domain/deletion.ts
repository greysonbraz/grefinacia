import { addMonthsYM } from '../lib/dates';
import type { AppData, Cents, IgnoredBankItem, Recurrence, Transaction } from '../lib/types';

/**
 * Exclusão com escopo (Etapa 1a, F4). Parcela: só esta, esta e as próximas, ou todas. Recorrente: só este mês
 * (pula o mês) ou encerrar daqui em diante. Lançamento que veio do banco não é só apagado: vai para a lista de
 * ignorados, para a sincronização não trazer de volta.
 */
export type DeleteScope = 'one' | 'next' | 'all' | 'end';

export interface DeletionPlan {
  scope: DeleteScope;
  remove: Transaction[]; // lançamentos que saem
  ignore: IgnoredBankItem[]; // dos que saem, os que vieram do banco (não voltam na sincronização)
  recurrence?: Recurrence; // recorrência atualizada (pular mês ou encerrar)
  count: number;
  totalCents: Cents;
  needsBackup: boolean; // mais de um lançamento ou mexe na recorrência
}

export const fromBank = (t: Transaction) => t.source === 'import' && !!t.fitId;
export const ignoredEntry = (fitId: string, description: string, amountCents: Cents, date: string, at: string): IgnoredBankItem => ({ fitId, description: description.slice(0, 120), amountCents, date, at });

/** Quais escopos fazem sentido para o lançamento. */
export function deleteScopes(t: Transaction, data: AppData): DeleteScope[] {
  if (t.installment && t.installment.total > 1) {
    const group = data.transactions.filter((x) => x.installment?.groupId === t.installment!.groupId);
    if (group.length > 1) return group.some((x) => x.installment!.number > t.installment!.number) ? ['one', 'next', 'all'] : ['one', 'all'];
  }
  if (t.recurrenceId && t.recurrenceMonth && data.recurrences.some((r) => r.id === t.recurrenceId && r.active)) return ['one', 'end'];
  return ['one'];
}

export function deletionPlan(t: Transaction, scope: DeleteScope, data: AppData, now: string): DeletionPlan {
  let remove: Transaction[] = [t];
  let recurrence: Recurrence | undefined;
  if (t.installment && (scope === 'next' || scope === 'all')) {
    remove = data.transactions.filter((x) => x.installment?.groupId === t.installment!.groupId && (scope === 'all' || x.installment!.number >= t.installment!.number));
  }
  const rec = t.recurrenceId ? data.recurrences.find((r) => r.id === t.recurrenceId) : undefined;
  if (rec && t.recurrenceMonth) {
    if (scope === 'end') {
      // encerra a partir do mês deste lançamento; os já pagos ficam (são histórico)
      const endMonth = addMonthsYM(t.recurrenceMonth, -1);
      recurrence = endMonth < rec.startMonth ? { ...rec, active: false } : { ...rec, endMonth };
      remove = data.transactions.filter((x) => x.recurrenceId === rec.id && x.recurrenceMonth && x.recurrenceMonth >= t.recurrenceMonth! && (x.id === t.id || x.status === 'pending'));
    } else if (scope === 'one') {
      recurrence = { ...rec, skipMonths: [...new Set([...(rec.skipMonths ?? []), t.recurrenceMonth])] };
    }
  }
  const ignore = remove.filter(fromBank).map((x) => ignoredEntry(x.fitId!, x.description, x.amountCents, x.date, now));
  return { scope, remove, ignore, recurrence, count: remove.length, totalCents: remove.reduce((s, x) => s + x.amountCents, 0), needsBackup: remove.length > 1 || scope === 'end' };
}

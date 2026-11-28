import {
  BalanceCheckpoint,
  BudgetCategory,
  FixedExpense,
  IncomeType,
  Salary,
  Transaction,
} from '@prisma/client';
import { toCents } from '../money/to-cents.util';
import { distributeIncomeByCategory } from '../periods/income-distribution.util';
import { resolveOccurrenceDate } from '../fixed-expenses/occurrence.util';
import { SalaryDistributionStrategy } from '../salary/strategies/salary-distribution.strategy';
import { BolsaCategory, BolsaKey } from './domain/reconciliation.types';

export const BOLSA_CATEGORY: Record<BolsaKey, BolsaCategory> = {
  necesidad: BudgetCategory.Necesidad,
  deseo: BudgetCategory.Deseo,
};

export const BOLSA_KEYS = Object.keys(BOLSA_CATEGORY) as BolsaKey[];

type Base = Pick<BalanceCheckpoint, 'balanceCents' | 'countedThrough'>;
type Income = Pick<
  Salary,
  'amount' | 'date' | 'type' | 'budgetCategory' | 'distributeAutomatically'
>;
type Movement = Pick<Transaction, 'amount' | 'date' | 'category'>;

export interface CentsSummary {
  count: number;
  totalCents: number;
}

/** The window after a checkpoint: (from, to]. A row dated exactly at the cut
 * was already in the real balance the user typed. */
export const isInWindow = (date: Date, from: Date, to: Date): boolean =>
  date.getTime() > from.getTime() && date.getTime() <= to.getTime();

const summarize = (cents: number[]): CentsSummary => ({
  count: cents.length,
  totalCents: cents.reduce((sum, value) => sum + value, 0),
});

/** One income's share of a bolsa, rounded per payment like the real
 * transfer (40 % of 1234.57 is sent as 493.83). Earmarked Extra: 100 %. */
export const budgetedCentsForIncome = (
  income: Income,
  strategy: SalaryDistributionStrategy,
  key: BolsaKey,
): number => toCents(distributeIncomeByCategory([income], strategy)[key]);

/** Design §6.1: base + budgeted since the base − that category's spending
 * since the base. periodOverride is ignored (by real date); uncategorized
 * rows don't belong to any bolsa. */
export function expectedForBolsa(
  base: Base,
  now: Date,
  incomes: Income[],
  transactions: Movement[],
  strategy: SalaryDistributionStrategy,
  key: BolsaKey,
): { budgetedCents: number; spentCents: number; expectedCents: number } {
  const from = base.countedThrough;
  const budgetedCents = incomes
    .filter(({ date }) => isInWindow(date, from, now))
    .reduce(
      (sum, income) => sum + budgetedCentsForIncome(income, strategy, key),
      0,
    );
  const spentCents = transactions
    .filter(
      ({ date, category }) =>
        category === BOLSA_CATEGORY[key] && isInWindow(date, from, now),
    )
    .reduce((sum, { amount }) => sum + toCents(amount), 0);

  return {
    budgetedCents,
    spentCents,
    expectedCents: base.balanceCents + budgetedCents - spentCents,
  };
}

/** Transactions still waiting for a category, in (from, now]. */
export const pendingInWindow = (
  transactions: Movement[],
  from: Date,
  now: Date,
): CentsSummary =>
  summarize(
    transactions
      .filter(
        ({ date, category }) =>
          category === null && isInWindow(date, from, now),
      )
      .map(({ amount }) => toCents(amount)),
  );

/** Extra incomes in the window with some share in this bolsa (the part
 * that was added to its expected balance). */
export const extraIncomeForBolsa = (
  incomes: Income[],
  from: Date,
  now: Date,
  strategy: SalaryDistributionStrategy,
  key: BolsaKey,
): CentsSummary =>
  summarize(
    incomes
      .filter(
        (income) =>
          income.type === IncomeType.Extra &&
          isInWindow(income.date, from, now),
      )
      .map((income) => budgetedCentsForIncome(income, strategy, key))
      .filter((cents) => cents > 0),
  );

/** Rows of this bolsa dated on the base's day, at or before its cut, but
 * created after it: the base's window already passed them (risk R2). */
export const sameDayAfterBase = (
  transactions: (Movement & Pick<Transaction, 'createdAt'>)[],
  base: Pick<BalanceCheckpoint, 'countedThrough' | 'createdAt'>,
  key: BolsaKey,
): CentsSummary => {
  const day = base.countedThrough.toISOString().slice(0, 10);
  return summarize(
    transactions
      .filter(
        ({ date, category, createdAt }) =>
          category === BOLSA_CATEGORY[key] &&
          date.toISOString().slice(0, 10) === day &&
          date.getTime() <= base.countedThrough.getTime() &&
          createdAt.getTime() > base.createdAt.getTime(),
      )
      .map(({ amount }) => toCents(amount)),
  );
};

/** Fixed expenses of this bolsa unpaid this cycle whose day of the month
 * already came (`today`, UTC midnight) and falls after the base's cut. */
export function unpaidFixedExpensesForBolsa(
  fixedExpenses: (Pick<
    FixedExpense,
    'id' | 'name' | 'amount' | 'budgetCategory' | 'dueDate'
  > & { paidThisCycle: boolean })[],
  baseCountedThrough: Date,
  today: Date,
  key: BolsaKey,
) {
  return fixedExpenses
    .filter(
      ({ paidThisCycle, budgetCategory }) =>
        !paidThisCycle && budgetCategory === BOLSA_CATEGORY[key],
    )
    .map((fixedExpense) => ({
      fixedExpense,
      occurrenceDate: resolveOccurrenceDate(fixedExpense.dueDate, today),
    }))
    .filter(
      ({ occurrenceDate }) =>
        occurrenceDate.getTime() <= today.getTime() &&
        occurrenceDate.getTime() > baseCountedThrough.getTime(),
    )
    .map(({ fixedExpense, occurrenceDate }) => ({
      id: fixedExpense.id,
      name: fixedExpense.name,
      amountCents: toCents(fixedExpense.amount),
      occurrenceDate,
    }));
}

export const fromCents = (cents: number): number => cents / 100;

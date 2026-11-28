import { BudgetCategory, IncomeType, PeriodOverride } from '@prisma/client';
import { CustomStrategy } from '../salary/strategies/custom.strategy';
import {
  expectedForBolsa,
  extraIncomeForBolsa,
  pendingInWindow,
  sameDayAfterBase,
  unpaidFixedExpensesForBolsa,
} from './reconciliation.util';

const strategy = new CustomStrategy(0.4, 0.3, 0.3);
const at = (iso: string) => new Date(iso);
const base = {
  balanceCents: 10_000,
  countedThrough: at('2026-11-15T10:00:00Z'),
  createdAt: at('2026-11-15T16:00:00Z'),
};
const now = at('2026-11-28T12:00:00Z');

const payroll = (amount: number, date: string) => ({
  amount,
  date: at(date),
  type: IncomeType.Payroll,
  budgetCategory: null,
  distributeAutomatically: false,
});
const extra = (
  amount: number,
  date: string,
  budgetCategory: BudgetCategory | null,
) => ({ ...payroll(amount, date), type: IncomeType.Extra, budgetCategory });
const expense = (
  amount: number,
  date: string,
  category: BudgetCategory | null,
  extraFields: { periodOverride?: PeriodOverride; createdAt?: Date } = {},
) => ({
  amount,
  date: at(date),
  category,
  createdAt: extraFields.createdAt ?? at(date),
  periodOverride: extraFields.periodOverride ?? null,
});

describe('expectedForBolsa', () => {
  it('rounds each payment like the real transfer (40 % of 1234.57)', () => {
    const result = expectedForBolsa(
      base,
      now,
      [payroll(1234.57, '2026-11-27T00:00:00Z')],
      [],
      strategy,
      'necesidad',
    );
    expect(result).toEqual({
      budgetedCents: 49_383,
      spentCents: 0,
      expectedCents: 59_383,
    });
  });

  it('adds every payment in the window, rounded one by one', () => {
    const { budgetedCents } = expectedForBolsa(
      base,
      now,
      [
        payroll(1234.57, '2026-11-20T00:00:00Z'),
        payroll(1234.57, '2026-11-27T00:00:00Z'),
      ],
      [],
      strategy,
      'necesidad',
    );
    expect(budgetedCents).toBe(2 * 49_383);
  });

  it('sends an earmarked Extra 100 % to its bolsa and nothing to the other', () => {
    const incomes = [
      extra(50, '2026-11-20T00:00:00Z', BudgetCategory.Necesidad),
    ];
    expect(
      expectedForBolsa(base, now, incomes, [], strategy, 'necesidad')
        .budgetedCents,
    ).toBe(5_000);
    expect(
      expectedForBolsa(base, now, incomes, [], strategy, 'deseo').budgetedCents,
    ).toBe(0);
  });

  it('adds nothing to either bolsa for an Extra earmarked to Ahorro', () => {
    const incomes = [extra(100, '2026-11-20T00:00:00Z', BudgetCategory.Ahorro)];
    for (const key of ['necesidad', 'deseo'] as const) {
      expect(
        expectedForBolsa(base, now, incomes, [], strategy, key).budgetedCents,
      ).toBe(0);
    }
  });

  it('splits an Extra without destination', () => {
    const incomes = [extra(100, '2026-11-20T00:00:00Z', null)];
    expect(
      expectedForBolsa(base, now, incomes, [], strategy, 'deseo').budgetedCents,
    ).toBe(3_000);
  });

  it('subtracts only this category; pending and other bolsas do not count', () => {
    const { spentCents } = expectedForBolsa(
      base,
      now,
      [],
      [
        expense(10, '2026-11-20T00:00:00Z', BudgetCategory.Necesidad),
        expense(20, '2026-11-20T00:00:00Z', BudgetCategory.Deseo),
        expense(30, '2026-11-20T00:00:00Z', null),
      ],
      strategy,
      'necesidad',
    );
    expect(spentCents).toBe(1_000);
  });

  it('ignores periodOverride', () => {
    const rows = [expense(10, '2026-11-20T00:00:00Z', BudgetCategory.Deseo)];
    const overridden = [
      expense(10, '2026-11-20T00:00:00Z', BudgetCategory.Deseo, {
        periodOverride: PeriodOverride.Previous,
      }),
    ];
    expect(
      expectedForBolsa(base, now, [], overridden, strategy, 'deseo'),
    ).toEqual(expectedForBolsa(base, now, [], rows, strategy, 'deseo'));
  });

  it('leaves a row dated exactly at the cut out of the new window', () => {
    const result = expectedForBolsa(
      base,
      now,
      [payroll(1000, '2026-11-15T10:00:00Z')],
      [expense(10, '2026-11-15T10:00:00Z', BudgetCategory.Necesidad)],
      strategy,
      'necesidad',
    );
    expect(result.expectedCents).toBe(base.balanceCents);
  });

  it('excludes rows dated in the future', () => {
    const result = expectedForBolsa(
      base,
      now,
      [payroll(1000, '2026-11-30T00:00:00Z')],
      [expense(10, '2026-11-29T00:00:00Z', BudgetCategory.Necesidad)],
      strategy,
      'necesidad',
    );
    expect(result.expectedCents).toBe(base.balanceCents);
  });

  it('excludes rows created after the base but dated before it', () => {
    const result = expectedForBolsa(
      base,
      now,
      [],
      [
        expense(10, '2026-11-14T00:00:00Z', BudgetCategory.Necesidad, {
          createdAt: at('2026-11-20T00:00:00Z'),
        }),
      ],
      strategy,
      'necesidad',
    );
    expect(result.spentCents).toBe(0);
  });

  it('sums in cents (0.1 + 0.2)', () => {
    const { spentCents } = expectedForBolsa(
      base,
      now,
      [],
      [
        expense(0.1, '2026-11-20T00:00:00Z', BudgetCategory.Deseo),
        expense(0.2, '2026-11-20T00:00:00Z', BudgetCategory.Deseo),
      ],
      strategy,
      'deseo',
    );
    expect(spentCents).toBe(30);
  });
});

describe('hint filters', () => {
  it('pendingInWindow counts uncategorized rows in the window only', () => {
    expect(
      pendingInWindow(
        [
          expense(5, '2026-11-20T00:00:00Z', null),
          expense(5, '2026-11-10T00:00:00Z', null),
          expense(5, '2026-11-20T00:00:00Z', BudgetCategory.Deseo),
        ],
        base.countedThrough,
        now,
      ),
    ).toEqual({ count: 1, totalCents: 500 });
  });

  it('extraIncomeForBolsa reports the part that landed in the bolsa', () => {
    const incomes = [
      extra(100, '2026-11-20T00:00:00Z', BudgetCategory.Ahorro),
      extra(100, '2026-11-20T00:00:00Z', null),
      payroll(1000, '2026-11-20T00:00:00Z'),
    ];
    expect(
      extraIncomeForBolsa(
        incomes,
        base.countedThrough,
        now,
        strategy,
        'necesidad',
      ),
    ).toEqual({ count: 1, totalCents: 4_000 });
  });

  it('sameDayAfterBase finds rows of the base day created after it', () => {
    const rows = [
      // manual, midnight of the base day, registered after the cuadre
      expense(7, '2026-11-15T00:00:00Z', BudgetCategory.Necesidad, {
        createdAt: at('2026-11-15T20:00:00Z'),
      }),
      // registered before the cuadre: already in the real balance
      expense(7, '2026-11-15T00:00:00Z', BudgetCategory.Necesidad, {
        createdAt: at('2026-11-15T09:00:00Z'),
      }),
      // other bolsa
      expense(7, '2026-11-15T00:00:00Z', BudgetCategory.Deseo, {
        createdAt: at('2026-11-15T20:00:00Z'),
      }),
      // after the cut: it is inside the window already
      expense(7, '2026-11-15T11:00:00Z', BudgetCategory.Necesidad, {
        createdAt: at('2026-11-15T20:00:00Z'),
      }),
    ];
    expect(sameDayAfterBase(rows, base, 'necesidad')).toEqual({
      count: 1,
      totalCents: 700,
    });
  });

  it('unpaidFixedExpensesForBolsa keeps unpaid ones of the bolsa due after the base', () => {
    const today = at('2026-11-28T00:00:00Z');
    const fixed = (
      id: number,
      day: number,
      paidThisCycle: boolean,
      budgetCategory: BudgetCategory = BudgetCategory.Necesidad,
    ) => ({
      id,
      name: `F${id}`,
      amount: 12.5,
      budgetCategory,
      dueDate: at(`2026-01-${String(day).padStart(2, '0')}T00:00:00Z`),
      paidThisCycle,
    });
    const result = unpaidFixedExpensesForBolsa(
      [
        fixed(1, 20, false),
        fixed(2, 20, true),
        fixed(3, 29, false), // not due yet
        fixed(4, 10, false), // due before the base
        fixed(5, 20, false, BudgetCategory.Deseo),
      ],
      base.countedThrough,
      today,
      'necesidad',
    );
    expect(result).toEqual([
      {
        id: 1,
        name: 'F1',
        amountCents: 1_250,
        occurrenceDate: at('2026-11-20T00:00:00Z'),
      },
    ]);
  });
});

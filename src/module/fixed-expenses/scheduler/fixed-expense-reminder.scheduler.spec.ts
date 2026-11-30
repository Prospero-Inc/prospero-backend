import { BudgetCategory } from '@prisma/client';
import { FixedExpenseReminderScheduler } from './fixed-expense-reminder.scheduler';
import { FixedExpensesService } from '../services/fixed-expenses.service';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

const fixedExpense = (
  id: number,
  userId: number,
  dueDate: string,
  createdAt = new Date('2024-01-01T12:00:00.000Z'),
) => ({
  id,
  userId,
  amount: 15,
  name: `Gasto ${id}`,
  budgetCategory: BudgetCategory.Deseo,
  dueDate: d(dueDate),
  reminder: true,
  description: null,
  createdAt,
});

const none = { dueToday: [], dueTomorrow: [], overdue: [] };

describe('FixedExpenseReminderScheduler', () => {
  let repository: { findManyWithReminder: jest.Mock };
  let transactionsService: { findFixedExpensePayments: jest.Mock };
  let notificationsService: { notifyFixedExpensesDue: jest.Mock };
  let schedulerLock: { runExclusive: jest.Mock };
  let scheduler: FixedExpenseReminderScheduler;
  let payments: { fixedExpenseId: number; date: Date }[];

  // 6:00 a. m. in El Salvador (UTC-6).
  const setToday = (date: string) =>
    jest.setSystemTime(new Date(`${date}T12:00:00.000Z`));

  const runOn = async (date: string) => {
    notificationsService.notifyFixedExpensesDue.mockClear();
    setToday(date);
    await scheduler.handleDailyReminders();
  };

  const expectReminded = (
    userId: number,
    today: string,
    reminders: Partial<typeof none> & Record<string, unknown>,
  ) =>
    expect(notificationsService.notifyFixedExpensesDue).toHaveBeenCalledWith(
      userId,
      d(today),
      { ...none, ...reminders },
    );

  beforeEach(() => {
    jest.useFakeTimers();
    payments = [];
    repository = { findManyWithReminder: jest.fn().mockResolvedValue([]) };
    // Like the real query: only the payments inside the requested range.
    transactionsService = {
      findFixedExpensePayments: jest.fn(
        async (_userId: number, from: Date, to: Date) =>
          payments.filter(({ date }) => date >= from && date <= to),
      ),
    };
    notificationsService = {
      notifyFixedExpensesDue: jest.fn().mockResolvedValue(undefined),
    };
    schedulerLock = {
      runExclusive: jest.fn((_name, _ttl, job) => job()),
    };
    scheduler = new FixedExpenseReminderScheduler(
      new FixedExpensesService(repository as any, transactionsService as any),
      notificationsService as any,
      schedulerLock as any,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('reminds on the eve and on the day, not before', async () => {
    const due = fixedExpense(1, 5, '2024-01-30');
    repository.findManyWithReminder.mockResolvedValue([due]);

    await runOn('2026-11-28');
    expect(notificationsService.notifyFixedExpensesDue).not.toHaveBeenCalled();

    await runOn('2026-11-29');
    expectReminded(5, '2026-11-29', { dueTomorrow: [due] });

    await runOn('2026-11-30');
    expectReminded(5, '2026-11-30', { dueToday: [due] });
  });

  it("reminds the eve of a bill due the 1st on the previous month's last day, checking next month's payments", async () => {
    const due = fixedExpense(1, 5, '2024-01-01');
    repository.findManyWithReminder.mockResolvedValue([due]);
    // November's occurrence is unpaid; December's is what tomorrow is about.
    await runOn('2026-11-30');
    expectReminded(5, '2026-11-30', { dueTomorrow: [due] });

    payments = [{ fixedExpenseId: 1, date: d('2026-12-01') }];
    await runOn('2026-11-30');
    expect(notificationsService.notifyFixedExpensesDue).not.toHaveBeenCalled();
  });

  it.each([
    ['February', '2027-02-27', '2027-02-28'],
    ['November', '2026-11-29', '2026-11-30'],
  ])(
    'clamps a bill due the 31st to the last day of %s',
    async (_month, eve, day) => {
      const due = fixedExpense(1, 5, '2024-01-31');
      repository.findManyWithReminder.mockResolvedValue([due]);

      await runOn(eve);
      expectReminded(5, eve, { dueTomorrow: [due] });

      await runOn(day);
      expectReminded(5, day, { dueToday: [due] });
    },
  );

  it('keeps reminding an overdue bill every morning until it is paid', async () => {
    const due = fixedExpense(1, 5, '2024-01-10');
    repository.findManyWithReminder.mockResolvedValue([due]);

    await runOn('2026-11-11');
    expectReminded(5, '2026-11-11', { overdue: [due] });
    await runOn('2026-11-25');
    expectReminded(5, '2026-11-25', { overdue: [due] });

    payments = [{ fixedExpenseId: 1, date: d('2026-11-10') }];
    await runOn('2026-11-26');
    expect(notificationsService.notifyFixedExpensesDue).not.toHaveBeenCalled();
  });

  it('is not overdue for an occurrence before it existed, and is reminded normally next month', async () => {
    // Created Nov 20 at 7 p. m. in El Salvador (already Nov 21 in UTC).
    const due = fixedExpense(
      1,
      5,
      '2024-01-05',
      new Date('2026-11-21T01:00:00.000Z'),
    );
    repository.findManyWithReminder.mockResolvedValue([due]);

    await runOn('2026-11-21');
    expect(notificationsService.notifyFixedExpensesDue).not.toHaveBeenCalled();
    await runOn('2026-11-30');
    expect(notificationsService.notifyFixedExpensesDue).not.toHaveBeenCalled();

    await runOn('2026-12-04');
    expectReminded(5, '2026-12-04', { dueTomorrow: [due] });
    await runOn('2026-12-05');
    expectReminded(5, '2026-12-05', { dueToday: [due] });
    await runOn('2026-12-06');
    expectReminded(5, '2026-12-06', { overdue: [due] });
  });

  it('counts the occurrence on its creation day as overdue the next morning', async () => {
    const due = fixedExpense(
      1,
      5,
      '2024-01-05',
      new Date('2026-11-05T20:00:00.000Z'),
    );
    repository.findManyWithReminder.mockResolvedValue([due]);

    await runOn('2026-11-06');

    expectReminded(5, '2026-11-06', { overdue: [due] });
  });

  it("stops calling last month's bill overdue once the month rolls over", async () => {
    repository.findManyWithReminder.mockResolvedValue([
      fixedExpense(1, 5, '2024-01-10'),
    ]);

    await runOn('2026-12-01');

    expect(notificationsService.notifyFixedExpensesDue).not.toHaveBeenCalled();
  });

  it("skips what is already paid this month, but not by last month's payment", async () => {
    const paid = fixedExpense(1, 5, '2024-01-30');
    const unpaid = fixedExpense(2, 5, '2024-01-30');
    repository.findManyWithReminder.mockResolvedValue([paid, unpaid]);
    payments = [
      { fixedExpenseId: 1, date: d('2026-11-30') },
      { fixedExpenseId: 2, date: d('2026-10-30') },
    ];

    await runOn('2026-11-30');

    expectReminded(5, '2026-11-30', { dueToday: [unpaid] });
  });

  it('sends nothing when everything is paid', async () => {
    repository.findManyWithReminder.mockResolvedValue([
      fixedExpense(1, 5, '2024-01-30'),
      fixedExpense(2, 5, '2024-01-05'),
    ]);
    payments = [
      { fixedExpenseId: 1, date: d('2026-11-30') },
      { fixedExpenseId: 2, date: d('2026-11-05') },
    ];

    await runOn('2026-11-30');

    expect(notificationsService.notifyFixedExpensesDue).not.toHaveBeenCalled();
  });

  it("groups by user, and one user's failure doesn't stop the others", async () => {
    const first = fixedExpense(1, 5, '2024-01-30');
    const second = fixedExpense(2, 5, '2024-01-01');
    const third = fixedExpense(3, 5, '2024-01-12');
    const other = fixedExpense(4, 6, '2024-01-30');
    repository.findManyWithReminder.mockResolvedValue([
      first,
      second,
      third,
      other,
    ]);
    notificationsService.notifyFixedExpensesDue.mockRejectedValueOnce(
      new Error('boom'),
    );
    setToday('2026-11-30');

    await expect(scheduler.handleDailyReminders()).resolves.toBeUndefined();

    expectReminded(5, '2026-11-30', {
      dueToday: [first],
      dueTomorrow: [second],
      overdue: [third],
    });
    expectReminded(6, '2026-11-30', { dueToday: [other] });
  });

  it("uses El Salvador's date, not the server's UTC one", async () => {
    const due = fixedExpense(1, 5, '2024-01-30');
    repository.findManyWithReminder.mockResolvedValue([due]);
    // Evening of Nov 28 in UTC-6 is already Nov 29 in UTC.
    jest.setSystemTime(new Date('2026-11-29T02:00:00.000Z'));

    await scheduler.handleDailyReminders();

    expect(notificationsService.notifyFixedExpensesDue).not.toHaveBeenCalled();
  });

  it('runs under the scheduler lock', async () => {
    schedulerLock.runExclusive.mockResolvedValue(false);

    await scheduler.handleDailyReminders();

    expect(repository.findManyWithReminder).not.toHaveBeenCalled();
  });
});

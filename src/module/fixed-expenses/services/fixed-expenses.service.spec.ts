import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { BudgetCategory, Prisma } from '@prisma/client';
import { FixedExpensesService } from './fixed-expenses.service';
import { FixedExpensesRepository } from '../repositories/fixed-expenses.repository';
import { TransactionsService } from '../../transactions/services/transactions.service';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe('FixedExpensesService', () => {
  let service: FixedExpensesService;
  let repository: {
    create: jest.Mock;
    findManyByUser: jest.Mock;
    findOneOwned: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    findManyWithReminder: jest.Mock;
  };
  let transactionsService: {
    findAllForUser: jest.Mock;
    findFixedExpensePayments: jest.Mock;
    create: jest.Mock;
  };

  beforeEach(async () => {
    repository = {
      create: jest.fn(),
      findManyByUser: jest.fn(),
      findOneOwned: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      findManyWithReminder: jest.fn(),
    };
    transactionsService = {
      findAllForUser: jest.fn().mockResolvedValue([]),
      findFixedExpensePayments: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FixedExpensesService,
        { provide: FixedExpensesRepository, useValue: repository },
        { provide: TransactionsService, useValue: transactionsService },
      ],
    }).compile();

    service = module.get<FixedExpensesService>(FixedExpensesService);

    jest.useFakeTimers().setSystemTime(d('2026-09-20'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('creates a fixed expense scoped to the given user', async () => {
    const dto = { amount: 10, name: 'Renta' } as any;
    repository.create.mockResolvedValue({ id: 1, userId: 5, ...dto });

    const result = await service.create(5, dto);

    expect(repository.create).toHaveBeenCalledWith(5, dto);
    expect(result).toEqual({ id: 1, userId: 5, ...dto });
  });

  it('throws NotFoundException when updating a fixed expense not owned by the user', async () => {
    repository.findOneOwned.mockResolvedValue(null);

    await expect(
      service.update(1, 5, { amount: 20 } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when removing a fixed expense not owned by the user', async () => {
    repository.findOneOwned.mockResolvedValue(null);

    await expect(service.remove(1, 5)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(repository.delete).not.toHaveBeenCalled();
  });

  describe('findAllForUser', () => {
    it('distinguishes paidThisCycle across fixed expenses due on different days', async () => {
      const appleMusic = {
        id: 1,
        userId: 5,
        amount: 15,
        name: 'Apple Music',
        budgetCategory: BudgetCategory.Deseo,
        dueDate: d('2024-01-09'),
        reminder: true,
        description: null,
      };
      const claudeCode = {
        id: 2,
        userId: 5,
        amount: 20,
        name: 'Claude Code',
        budgetCategory: BudgetCategory.Necesidad,
        dueDate: d('2024-01-18'),
        reminder: true,
        description: null,
      };
      repository.findManyByUser.mockResolvedValue([appleMusic, claudeCode]);
      // Apple Music's Sep-9 occurrence was already paid; Claude Code's
      // Sep-18 occurrence was not.
      transactionsService.findFixedExpensePayments.mockResolvedValue([
        {
          id: 99,
          userId: 5,
          amount: 15,
          date: d('2026-09-09'),
          category: BudgetCategory.Deseo,
          periodOverride: null,
          fixedExpenseId: 1,
        },
      ]);

      const result = await service.findAllForUser(5);

      // Only this month's fixed-expense payments are read.
      expect(transactionsService.findFixedExpensePayments).toHaveBeenCalledWith(
        5,
        d('2026-09-01'),
        new Date('2026-09-30T23:59:59.999Z'),
      );
      expect(result.find((fe) => fe.id === 1)?.paidThisCycle).toBe(true);
      expect(result.find((fe) => fe.id === 2)?.paidThisCycle).toBe(false);
    });

    it("keeps last month's bills paid on an evening that is already next month in UTC", async () => {
      // Evening of Sep 30 in UTC-6 = Oct 1 in UTC. The Sep-9 occurrence was
      // paid; with the server date it would look up October's instead.
      jest.setSystemTime(new Date('2026-10-01T01:00:00.000Z'));
      repository.findManyByUser.mockResolvedValue([
        {
          id: 1,
          userId: 5,
          amount: 15,
          name: 'Apple Music',
          budgetCategory: BudgetCategory.Deseo,
          dueDate: d('2024-01-09'),
          reminder: true,
          description: null,
        },
      ]);
      transactionsService.findFixedExpensePayments.mockResolvedValue([
        {
          id: 99,
          userId: 5,
          amount: 15,
          date: d('2026-09-09'),
          category: BudgetCategory.Deseo,
          periodOverride: null,
          fixedExpenseId: 1,
        },
      ]);

      const [local] = await service.findAllForUser(5, '2026-09-30');
      expect(local.paidThisCycle).toBe(true);
    });

    // The real case: with the last payroll on Oct 29, comparing payroll periods
    // put the Oct 30 payment and the Nov 30 occurrence in the same open period.
    describe('on Nov 2, with a bill due the 30th', () => {
      const energia = {
        id: 1,
        userId: 5,
        amount: 40,
        name: 'Energía',
        budgetCategory: BudgetCategory.Necesidad,
        dueDate: d('2024-01-30'),
        reminder: true,
        description: null,
      };
      const payment = (date: string) => ({
        id: 99,
        userId: 5,
        amount: 40,
        date: d(date),
        category: BudgetCategory.Necesidad,
        periodOverride: null,
        fixedExpenseId: 1,
      });

      beforeEach(() => {
        jest.setSystemTime(d('2026-11-02'));
        repository.findManyByUser.mockResolvedValue([energia]);
      });

      it("doesn't count October's payment for November's occurrence", async () => {
        transactionsService.findFixedExpensePayments.mockResolvedValue([
          payment('2026-10-30'),
        ]);

        const [result] = await service.findAllForUser(5);

        expect(result.paidThisCycle).toBe(false);
      });

      it("counts a payment dated in November's occurrence month", async () => {
        transactionsService.findFixedExpensePayments.mockResolvedValue([
          payment('2026-11-30'),
        ]);

        const [result] = await service.findAllForUser(5);

        expect(result.paidThisCycle).toBe(true);
      });
    });
  });

  describe('findRemindersDue', () => {
    const withDay = (id: number, userId: number, dueDate: string) => ({
      id,
      userId,
      dueDate: d(dueDate),
      createdAt: d('2024-01-01'),
    });

    it('groups by user into due today, due tomorrow and overdue', async () => {
      const today = withDay(1, 5, '2024-01-30');
      const tomorrow = withDay(2, 5, '2024-01-01');
      const overdue = withDay(3, 5, '2024-01-12');
      const later = withDay(4, 6, '2024-01-31');
      repository.findManyWithReminder.mockResolvedValue([
        today,
        tomorrow,
        overdue,
        later,
      ]);

      // Nov 30: the 31st clamps to today; the 1st is December's, tomorrow.
      const reminders = await service.findRemindersDue(
        d('2026-11-30'),
        d('2026-12-01'),
      );

      expect(reminders.get(5)).toEqual({
        dueToday: [today],
        dueTomorrow: [tomorrow],
        overdue: [overdue],
      });
      expect(reminders.get(6)).toEqual({
        dueToday: [later],
        dueTomorrow: [],
        overdue: [],
      });
    });

    it.each([
      [
        'non-leap Feb 27, bill due the 29th is tomorrow',
        '2027-02-27',
        '2027-02-28',
        '29',
        'dueTomorrow',
      ],
      [
        'non-leap Feb 28, bill due the 31st is today',
        '2027-02-28',
        '2027-03-01',
        '31',
        'dueToday',
      ],
      [
        'leap Feb 28, bill due the 29th is tomorrow',
        '2028-02-28',
        '2028-02-29',
        '29',
        'dueTomorrow',
      ],
      [
        'leap Feb 29, bill due the 30th is today',
        '2028-02-29',
        '2028-03-01',
        '30',
        'dueToday',
      ],
      [
        'non-leap Mar 1, bill due the 29th is still ahead',
        '2027-03-01',
        '2027-03-02',
        '29',
        null,
      ],
      [
        'Dec 31, bill due the 1st is tomorrow (year boundary)',
        '2026-12-31',
        '2027-01-01',
        '01',
        'dueTomorrow',
      ],
      [
        'Apr 29, bill due the 31st is tomorrow (clamped to 30)',
        '2026-04-29',
        '2026-04-30',
        '31',
        'dueTomorrow',
      ],
    ])('%s', async (_name, today, tomorrow, day, group) => {
      const fe = withDay(1, 5, `2024-01-${day}`);
      repository.findManyWithReminder.mockResolvedValue([fe]);

      const reminders = await service.findRemindersDue(d(today), d(tomorrow));

      if (group === null) expect(reminders.size).toBe(0);
      else expect(reminders.get(5)?.[group as 'dueToday']).toEqual([fe]);
    });

    it('puts a bill in exactly one group when it is both overdue and due tomorrow', async () => {
      // Dec 31: a bill due the 1st has Dec 1 overdue AND Jan 1 tomorrow.
      const fe = withDay(1, 5, '2024-01-01');
      repository.findManyWithReminder.mockResolvedValue([fe]);

      const reminders = await service.findRemindersDue(
        d('2026-12-31'),
        d('2027-01-01'),
      );

      expect(reminders.get(5)).toEqual({
        dueToday: [],
        dueTomorrow: [fe],
        overdue: [],
      });
    });

    it('uses the El Salvador creation day: created 20:00 local the 9th (02:00Z the 10th) is not overdue for the 9th', async () => {
      const fe = {
        ...withDay(1, 5, '2024-01-09'),
        createdAt: new Date('2026-11-10T02:00:00.000Z'),
      };
      repository.findManyWithReminder.mockResolvedValue([fe]);

      const reminders = await service.findRemindersDue(
        d('2026-11-10'),
        d('2026-11-11'),
      );

      expect(reminders.get(5)?.overdue).toEqual([fe]);
    });

    it('does not call overdue an occurrence before the local creation day', async () => {
      const fe = {
        ...withDay(1, 5, '2024-01-08'),
        createdAt: new Date('2026-11-10T02:00:00.000Z'), // local Nov 9
      };
      repository.findManyWithReminder.mockResolvedValue([fe]);

      const reminders = await service.findRemindersDue(
        d('2026-11-10'),
        d('2026-11-11'),
      );

      expect(reminders.size).toBe(0);
    });

    it('leaves out bills whose occurrence is still ahead', async () => {
      repository.findManyWithReminder.mockResolvedValue([
        withDay(1, 5, '2024-01-20'),
      ]);

      const reminders = await service.findRemindersDue(
        d('2026-11-10'),
        d('2026-11-11'),
      );

      expect(reminders.size).toBe(0);
    });
  });

  describe('pay', () => {
    const fixedExpense = {
      id: 1,
      userId: 5,
      amount: 15,
      name: 'Apple Music',
      budgetCategory: BudgetCategory.Deseo,
      dueDate: d('2024-01-09'),
      reminder: true,
      description: null,
    };

    it('throws NotFoundException when the fixed expense is not owned by the user', async () => {
      repository.findOneOwned.mockResolvedValue(null);

      await expect(service.pay(1, 5)).rejects.toBeInstanceOf(NotFoundException);
      expect(transactionsService.create).not.toHaveBeenCalled();
    });

    it('creates a transaction dated at the day-of-month occurrence, not at the pay-click date', async () => {
      repository.findOneOwned.mockResolvedValue(fixedExpense);
      transactionsService.create.mockResolvedValue({ id: 100 });

      // "today" is faked to 2026-09-20, but the due day is the 9th.
      await service.pay(1, 5);

      expect(transactionsService.findAllForUser).toHaveBeenCalledWith(5, {
        from: d('2026-09-01'),
        to: new Date('2026-09-30T23:59:59.999Z'),
      });
      expect(transactionsService.create).toHaveBeenCalledWith(5, {
        amount: 15,
        date: d('2026-09-09'),
        category: BudgetCategory.Deseo,
        description: 'Apple Music',
        fixedExpenseId: 1,
      });
    });

    it("dates the payment in the user's month, not the server's UTC one", async () => {
      jest.setSystemTime(new Date('2026-10-01T01:00:00.000Z'));
      repository.findOneOwned.mockResolvedValue(fixedExpense);
      transactionsService.create.mockResolvedValue({ id: 100 });

      await service.pay(1, 5, '2026-09-30');

      expect(transactionsService.create).toHaveBeenCalledWith(
        5,
        expect.objectContaining({ date: d('2026-09-09') }),
      );
    });

    it('throws ConflictException and does not create a transaction when this cycle was already paid', async () => {
      repository.findOneOwned.mockResolvedValue(fixedExpense);
      const existing = {
        id: 99,
        userId: 5,
        amount: 15,
        date: d('2026-09-09'),
        category: BudgetCategory.Deseo,
        periodOverride: null,
        fixedExpenseId: 1,
      };
      transactionsService.findAllForUser.mockResolvedValue([existing]);

      await expect(service.pay(1, 5)).rejects.toBeInstanceOf(ConflictException);
      expect(transactionsService.create).not.toHaveBeenCalled();
    });

    it('answers the same 409 when a concurrent pay wins the unique index', async () => {
      repository.findOneOwned.mockResolvedValue(fixedExpense);
      const existing = { id: 99, fixedExpenseId: 1, date: d('2026-09-09') };
      // Empty on the first check; the concurrent payment exists afterwards.
      transactionsService.findAllForUser
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([existing]);
      transactionsService.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );

      const error = await service.pay(1, 5).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual({
        message: 'This fixed expense was already paid for the current cycle',
        transaction: existing,
      });
    });

    it("isn't blocked by last month's payment and dates the new one this month", async () => {
      jest.setSystemTime(d('2026-11-02'));
      repository.findOneOwned.mockResolvedValue({
        ...fixedExpense,
        dueDate: d('2024-01-30'),
      });
      transactionsService.findAllForUser.mockResolvedValue([
        {
          id: 99,
          userId: 5,
          amount: 15,
          date: d('2026-10-30'),
          category: BudgetCategory.Deseo,
          periodOverride: null,
          fixedExpenseId: 1,
        },
      ]);
      transactionsService.create.mockResolvedValue({ id: 100 });

      await service.pay(1, 5);

      expect(transactionsService.create).toHaveBeenCalledWith(
        5,
        expect.objectContaining({ date: d('2026-11-30'), fixedExpenseId: 1 }),
      );
    });

    it('resolves a bill due the 31st to the last day of a 30-day month', async () => {
      jest.setSystemTime(d('2026-11-02'));
      repository.findOneOwned.mockResolvedValue({
        ...fixedExpense,
        dueDate: d('2024-01-31'),
      });
      transactionsService.create.mockResolvedValue({ id: 100 });

      await service.pay(1, 5);

      expect(transactionsService.create).toHaveBeenCalledWith(
        5,
        expect.objectContaining({ date: d('2026-11-30') }),
      );
    });
  });
});

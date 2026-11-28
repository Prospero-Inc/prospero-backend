import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  BalanceCheckpoint,
  BudgetCategory,
  GmailConnectionStatus,
  IncomeType,
} from '@prisma/client';
import { ReconciliationService } from './reconciliation.service';

const at = (iso: string) => new Date(iso);
// 12:00 in San Salvador.
const REAL_NOW = at('2026-11-28T18:00:00Z');
const WALL_NOW = at('2026-11-28T12:00:00Z');

const checkpoint = (
  overrides: Partial<BalanceCheckpoint> = {},
): BalanceCheckpoint => ({
  id: 1,
  userId: 7,
  category: BudgetCategory.Necesidad,
  balanceCents: 10_000,
  expectedCents: null,
  countedThrough: at('2026-11-15T10:00:00Z'),
  createdAt: at('2026-11-15T16:00:00Z'),
  ...overrides,
});

const remaining = (necesidad: number, deseo: number) => ({
  budget: {
    necesidad: { budgeted: 0, spent: 0, remaining: necesidad },
    deseo: { budgeted: 0, spent: 0, remaining: deseo },
    ahorro: { budgeted: 0, spent: 0, remaining: 0 },
  },
});

describe('ReconciliationService', () => {
  let repository: {
    findLatest: jest.Mock;
    findRecent: jest.Mock;
    createMany: jest.Mock;
    deleteOwned: jest.Mock;
  };
  let periodsService: { getCurrentPeriodSummary: jest.Mock };
  let salaryService: { findAllForUser: jest.Mock };
  let transactionsService: { findAllForUser: jest.Mock };
  let fixedExpensesService: { findAllForUser: jest.Mock };
  let gmailOAuthService: { getConnectionStatus: jest.Mock };
  let processedEmailsService: { summarizeUnconverted: jest.Mock };
  let service: ReconciliationService;

  const withBases = (
    bases: Partial<Record<BudgetCategory, BalanceCheckpoint>>,
  ) =>
    repository.findLatest.mockImplementation(
      (_userId: number, category: BudgetCategory) =>
        Promise.resolve(bases[category] ?? null),
    );

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(REAL_NOW);
    repository = {
      findLatest: jest.fn().mockResolvedValue(null),
      findRecent: jest.fn().mockResolvedValue([]),
      createMany: jest.fn((rows: Partial<BalanceCheckpoint>[]) =>
        Promise.resolve(
          rows.map((row, index) =>
            checkpoint({ ...row, id: 100 + index, createdAt: REAL_NOW }),
          ),
        ),
      ),
      deleteOwned: jest.fn(),
    };
    periodsService = {
      getCurrentPeriodSummary: jest.fn().mockResolvedValue(remaining(0, 0)),
    };
    salaryService = { findAllForUser: jest.fn().mockResolvedValue([]) };
    transactionsService = { findAllForUser: jest.fn().mockResolvedValue([]) };
    fixedExpensesService = { findAllForUser: jest.fn().mockResolvedValue([]) };
    gmailOAuthService = {
      getConnectionStatus: jest.fn().mockResolvedValue({
        status: GmailConnectionStatus.Connected,
        lastSyncAt: at('2026-11-28T17:00:00Z'),
      }),
    };
    processedEmailsService = {
      summarizeUnconverted: jest.fn().mockResolvedValue({
        unconverted: { count: 0, totalCents: null },
        possibleDuplicates: { count: 0, totalCents: 0 },
      }),
    };
    const userService = {
      findById: jest.fn().mockResolvedValue({
        needsPercent: 0.4,
        wantsPercent: 0.3,
        savingsPercent: 0.3,
      }),
    };

    service = new ReconciliationService(
      repository as never,
      userService as never,
      periodsService as never,
      salaryService as never,
      transactionsService as never,
      fixedExpensesService as never,
      gmailOAuthService as never,
      processedEmailsService as never,
    );
  });

  afterEach(() => jest.useRealTimers());

  describe('getView', () => {
    it('without any base: both bolsas null, no hints, no row reads', async () => {
      periodsService.getCurrentPeriodSummary.mockResolvedValue(
        remaining(120.456, 30),
      );

      const view = await service.getView(7);

      expect(view.now).toEqual(WALL_NOW);
      expect(view.bolsas.necesidad).toEqual({
        category: BudgetCategory.Necesidad,
        base: null,
        sinceBase: null,
        currentPeriodRemaining: 120.46,
      });
      expect(view.bolsas.deseo.currentPeriodRemaining).toBe(30);
      expect(view.hints).toEqual([]);
      expect(transactionsService.findAllForUser).not.toHaveBeenCalled();
      expect(gmailOAuthService.getConnectionStatus).not.toHaveBeenCalled();
    });

    it('computes the expected balance of a bolsa with base, from its day', async () => {
      withBases({ [BudgetCategory.Necesidad]: checkpoint() });
      salaryService.findAllForUser.mockResolvedValue([
        {
          amount: 1000,
          date: at('2026-11-27T00:00:00Z'),
          type: IncomeType.Payroll,
          budgetCategory: null,
          distributeAutomatically: false,
        },
      ]);
      transactionsService.findAllForUser.mockResolvedValue([
        {
          amount: 25.5,
          date: at('2026-11-20T00:00:00Z'),
          category: BudgetCategory.Necesidad,
          createdAt: at('2026-11-20T00:00:00Z'),
        },
      ]);

      const view = await service.getView(7);

      expect(transactionsService.findAllForUser).toHaveBeenCalledWith(7, {
        from: at('2026-11-15T00:00:00Z'),
        to: WALL_NOW,
      });
      expect(view.bolsas.necesidad.sinceBase).toEqual({
        budgeted: 400,
        spent: 25.5,
        expectedBalance: 474.5,
      });
      expect(view.bolsas.deseo.base).toBeNull();
      expect(view.bolsas.deseo.sinceBase).toBeNull();
    });

    it('emits each hint only when it applies, gmailDisconnected first', async () => {
      withBases({
        [BudgetCategory.Necesidad]: checkpoint(),
        [BudgetCategory.Deseo]: checkpoint({
          id: 2,
          category: BudgetCategory.Deseo,
          countedThrough: at('2026-11-25T10:00:00Z'),
          createdAt: at('2026-11-25T16:00:00Z'),
        }),
      });
      gmailOAuthService.getConnectionStatus.mockResolvedValue({
        status: GmailConnectionStatus.Revoked,
        lastSyncAt: at('2026-11-20T00:00:00Z'),
      });
      transactionsService.findAllForUser.mockResolvedValue([
        {
          amount: 9,
          date: at('2026-11-21T00:00:00Z'),
          category: null,
          createdAt: at('2026-11-21T00:00:00Z'),
        },
      ]);
      salaryService.findAllForUser.mockResolvedValue([
        {
          amount: 50,
          date: at('2026-11-20T00:00:00Z'),
          type: IncomeType.Extra,
          budgetCategory: BudgetCategory.Necesidad,
          distributeAutomatically: false,
        },
      ]);
      fixedExpensesService.findAllForUser.mockResolvedValue([
        {
          id: 3,
          name: 'Renta',
          amount: 300,
          budgetCategory: BudgetCategory.Deseo,
          // day 26: after Deseo's base (25th), before today (28th)
          dueDate: at('2026-01-26T00:00:00Z'),
          paidThisCycle: false,
        },
      ]);
      processedEmailsService.summarizeUnconverted.mockResolvedValue({
        unconverted: { count: 2, totalCents: null },
        possibleDuplicates: { count: 1, totalCents: 450 },
      });

      const { hints } = await service.getView(7);

      expect(fixedExpensesService.findAllForUser).toHaveBeenCalledWith(
        7,
        '2026-11-28',
      );
      // Real instant of the oldest base, not its wall-clock cut.
      expect(processedEmailsService.summarizeUnconverted).toHaveBeenCalledWith(
        7,
        at('2026-11-15T16:00:00Z'),
      );
      expect(hints).toEqual([
        {
          kind: 'gmailDisconnected',
          status: GmailConnectionStatus.Revoked,
          lastSyncAt: at('2026-11-20T00:00:00Z'),
        },
        { kind: 'pendingReview', count: 1, total: 9 },
        {
          kind: 'extraIncome',
          category: BudgetCategory.Necesidad,
          count: 1,
          total: 50,
        },
        {
          kind: 'unpaidFixedExpenses',
          category: BudgetCategory.Deseo,
          count: 1,
          total: 300,
          items: [
            {
              id: 3,
              name: 'Renta',
              amount: 300,
              occurrenceDate: at('2026-11-26T00:00:00Z'),
            },
          ],
        },
        { kind: 'unconvertedBankEmails', count: 2, total: null },
        { kind: 'possibleDuplicatesUnresolved', count: 1, total: 4.5 },
      ]);
    });

    it('does not flag Gmail when the user never connected it', async () => {
      withBases({ [BudgetCategory.Necesidad]: checkpoint() });
      gmailOAuthService.getConnectionStatus.mockResolvedValue({
        status: GmailConnectionStatus.Disconnected,
        lastSyncAt: null,
      });

      expect((await service.getView(7)).hints).toEqual([]);
    });

    it('maps history with its difference', async () => {
      repository.findRecent.mockResolvedValue([
        checkpoint({ balanceCents: 9_000, expectedCents: 10_050 }),
        checkpoint({ id: 2 }),
      ]);

      const { history } = await service.getView(7);

      expect(repository.findRecent).toHaveBeenCalledWith(7, 10);
      expect(history.map(({ difference }) => difference)).toEqual([
        -10.5,
        null,
      ]);
    });
  });

  describe('createCheckpoints', () => {
    it('rejects an empty body with 400', async () => {
      await expect(service.createCheckpoints(7, {})).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(repository.createMany).not.toHaveBeenCalled();
    });

    it('creates one row for one bolsa; first checkpoint has no expected', async () => {
      const [view] = await service.createCheckpoints(7, { necesidad: 812.4 });

      expect(repository.createMany).toHaveBeenCalledWith([
        {
          userId: 7,
          category: BudgetCategory.Necesidad,
          balanceCents: 81_240,
          expectedCents: null,
          countedThrough: WALL_NOW,
        },
      ]);
      expect(view).toMatchObject({ balance: 812.4, difference: null });
    });

    it('saves both bolsas with one shared cut and the recomputed expected', async () => {
      withBases({
        [BudgetCategory.Deseo]: checkpoint({
          id: 2,
          category: BudgetCategory.Deseo,
        }),
      });

      const views = await service.createCheckpoints(7, {
        necesidad: 10,
        deseo: 90,
      });

      const rows = repository.createMany.mock.calls[0][0];
      expect(rows).toHaveLength(2);
      expect(rows[0].countedThrough).toEqual(rows[1].countedThrough);
      expect(rows[1]).toMatchObject({
        category: BudgetCategory.Deseo,
        balanceCents: 9_000,
        expectedCents: 10_000,
      });
      expect(views[1].difference).toBe(-10);
    });
  });

  describe('removeCheckpoint', () => {
    it('answers 404 when nothing of the caller was deleted', async () => {
      repository.deleteOwned.mockResolvedValue(0);
      await expect(service.removeCheckpoint(7, 99)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(repository.deleteOwned).toHaveBeenCalledWith(99, 7);
    });

    it('resolves when the row was the caller’s', async () => {
      repository.deleteOwned.mockResolvedValue(1);
      await expect(service.removeCheckpoint(7, 1)).resolves.toBeUndefined();
    });
  });
});

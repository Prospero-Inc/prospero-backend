import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BalanceCheckpoint, GmailConnectionStatus } from '@prisma/client';
import {
  APP_TIME_ZONE,
  resolveLocalDate,
  toElSalvadorWallClock,
} from 'src/lib/dates/local-date';
import { translate } from 'src/lib/i18n/translate';
import { toCents } from '../../money/to-cents.util';
import { UserService } from '../../user/user.service';
import { PeriodsService } from '../../periods/periods.service';
import { SalaryService } from '../../salary/services/salary.service';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { FixedExpensesService } from '../../fixed-expenses/services/fixed-expenses.service';
import { GmailOAuthService } from '../../gmail/services/gmail-oauth.service';
import { ProcessedEmailsService } from '../../gmail-sync/services/processed-emails.service';
import { CustomStrategy } from '../../salary/strategies/custom.strategy';
import { BalanceCheckpointRepository } from '../repositories/balance-checkpoint.repository';
import { CreateBalanceCheckpointsDto } from '../domain/dto/create-balance-checkpoints.dto';
import {
  BolsaCategory,
  BolsaKey,
  CheckpointView,
  ReconciliationHint,
  ReconciliationView,
} from '../domain/reconciliation.types';
import {
  BOLSA_CATEGORY,
  BOLSA_KEYS,
  expectedForBolsa,
  extraIncomeForBolsa,
  fromCents,
  pendingInWindow,
  sameDayAfterBase,
  unpaidFixedExpensesForBolsa,
} from '../reconciliation.util';

const HISTORY_SIZE = 10;

type Expected = ReturnType<typeof expectedForBolsa>;

const startOfUTCDay = (date: Date): Date =>
  new Date(`${date.toISOString().slice(0, 10)}T00:00:00.000Z`);

function toCheckpointView(row: BalanceCheckpoint): CheckpointView {
  return {
    id: row.id,
    // Only Necesidad/Deseo are ever written (the DTO has no other field).
    category: row.category as BolsaCategory,
    balance: fromCents(row.balanceCents),
    expectedBalance:
      row.expectedCents === null ? null : fromCents(row.expectedCents),
    difference:
      row.expectedCents === null
        ? null
        : fromCents(row.balanceCents - row.expectedCents),
    countedThrough: row.countedThrough,
    createdAt: row.createdAt,
  };
}

/** Bank balances are sensitive: nothing in this service logs them. */
@Injectable()
export class ReconciliationService {
  constructor(
    private readonly checkpointRepository: BalanceCheckpointRepository,
    private readonly userService: UserService,
    private readonly periodsService: PeriodsService,
    private readonly salaryService: SalaryService,
    private readonly transactionsService: TransactionsService,
    private readonly fixedExpensesService: FixedExpensesService,
    private readonly gmailOAuthService: GmailOAuthService,
    private readonly processedEmailsService: ProcessedEmailsService,
  ) {}

  /** Each bolsa's base and expected balance at `now`, plus the rows read to
   * compute it (from the oldest base's day, for the same-day hint). */
  private async computeBolsas(userId: number, now: Date) {
    const [necesidad, deseo, user] = await Promise.all([
      this.checkpointRepository.findLatest(userId, BOLSA_CATEGORY.necesidad),
      this.checkpointRepository.findLatest(userId, BOLSA_CATEGORY.deseo),
      this.userService.findById(userId),
    ]);
    const bases: Record<BolsaKey, BalanceCheckpoint | null> = {
      necesidad,
      deseo,
    };
    const strategy = new CustomStrategy(
      user.needsPercent,
      user.wantsPercent,
      user.savingsPercent,
    );
    const oldest = [necesidad, deseo]
      .filter((base): base is BalanceCheckpoint => base !== null)
      .sort((a, b) => a.countedThrough.getTime() - b.countedThrough.getTime())
      .at(0);

    if (!oldest) {
      return {
        bases,
        oldest,
        strategy,
        salaries: [],
        transactions: [],
        expected: { necesidad: null, deseo: null },
      };
    }

    const range = { from: startOfUTCDay(oldest.countedThrough), to: now };
    const [salaries, transactions] = await Promise.all([
      this.salaryService.findAllForUser(userId, range),
      this.transactionsService.findAllForUser(userId, range),
    ]);
    const expectedFor = (key: BolsaKey): Expected | null => {
      const base = bases[key];
      return base
        ? expectedForBolsa(base, now, salaries, transactions, strategy, key)
        : null;
    };

    return {
      bases,
      oldest,
      strategy,
      salaries,
      transactions,
      expected: {
        necesidad: expectedFor('necesidad'),
        deseo: expectedFor('deseo'),
      },
    };
  }

  async getView(userId: number): Promise<ReconciliationView> {
    const realNow = new Date();
    const now = toElSalvadorWallClock(realNow);
    const [context, summary, history] = await Promise.all([
      this.computeBolsas(userId, now),
      this.periodsService.getCurrentPeriodSummary(userId),
      this.checkpointRepository.findRecent(userId, HISTORY_SIZE),
    ]);

    const bolsa = (key: BolsaKey) => {
      const base = context.bases[key];
      const expected = context.expected[key];
      return {
        category: BOLSA_CATEGORY[key],
        base: base ? toCheckpointView(base) : null,
        sinceBase: expected && {
          budgeted: fromCents(expected.budgetedCents),
          spent: fromCents(expected.spentCents),
          expectedBalance: fromCents(expected.expectedCents),
        },
        currentPeriodRemaining: fromCents(
          toCents(summary.budget[key].remaining),
        ),
      };
    };

    return {
      now,
      bolsas: { necesidad: bolsa('necesidad'), deseo: bolsa('deseo') },
      hints: await this.buildHints(userId, now, realNow, context),
      history: history.map(toCheckpointView),
    };
  }

  /** Design §7.4. Per-bolsa hints use that bolsa's window; global ones the
   * oldest base's. No base at all → no hints. */
  private async buildHints(
    userId: number,
    now: Date,
    realNow: Date,
    context: Awaited<ReturnType<ReconciliationService['computeBolsas']>>,
  ): Promise<ReconciliationHint[]> {
    const { bases, oldest, strategy, salaries, transactions } = context;
    if (!oldest) return [];

    const today = resolveLocalDate(realNow, APP_TIME_ZONE);
    const [gmail, emails, fixedExpenses] = await Promise.all([
      this.gmailOAuthService.getConnectionStatus(userId),
      // processedAt is a real instant, so compare it with the base's real
      // creation time, not with the wall-clock cut.
      this.processedEmailsService.summarizeUnconverted(
        userId,
        oldest.createdAt,
      ),
      this.fixedExpensesService.findAllForUser(
        userId,
        today.toISOString().slice(0, 10),
      ),
    ]);

    const hints: ReconciliationHint[] = [];

    // getConnectionStatus answers Disconnected with no lastSyncAt when the
    // user never connected Gmail: that is not a broken connection.
    const neverConnected =
      gmail.status === GmailConnectionStatus.Disconnected &&
      gmail.lastSyncAt === null;
    if (gmail.status !== GmailConnectionStatus.Connected && !neverConnected) {
      hints.push({
        kind: 'gmailDisconnected',
        status: gmail.status,
        lastSyncAt: gmail.lastSyncAt,
      });
    }

    const pending = pendingInWindow(transactions, oldest.countedThrough, now);
    if (pending.count > 0) {
      hints.push({
        kind: 'pendingReview',
        count: pending.count,
        total: fromCents(pending.totalCents),
      });
    }

    for (const key of BOLSA_KEYS) {
      const base = bases[key];
      if (!base) continue;
      const category = BOLSA_CATEGORY[key];

      const unpaid = unpaidFixedExpensesForBolsa(
        fixedExpenses,
        base.countedThrough,
        today,
        key,
      );
      if (unpaid.length > 0) {
        hints.push({
          kind: 'unpaidFixedExpenses',
          category,
          count: unpaid.length,
          total: fromCents(
            unpaid.reduce((sum, { amountCents }) => sum + amountCents, 0),
          ),
          items: unpaid.map(({ id, name, amountCents, occurrenceDate }) => ({
            id,
            name,
            amount: fromCents(amountCents),
            occurrenceDate,
          })),
        });
      }

      const extra = extraIncomeForBolsa(
        salaries,
        base.countedThrough,
        now,
        strategy,
        key,
      );
      if (extra.count > 0) {
        hints.push({
          kind: 'extraIncome',
          category,
          count: extra.count,
          total: fromCents(extra.totalCents),
        });
      }

      const sameDay = sameDayAfterBase(transactions, base, key);
      if (sameDay.count > 0) {
        hints.push({
          kind: 'sameDayAfterBase',
          category,
          count: sameDay.count,
          total: fromCents(sameDay.totalCents),
        });
      }
    }

    if (emails.unconverted.count > 0) {
      hints.push({
        kind: 'unconvertedBankEmails',
        count: emails.unconverted.count,
        total:
          emails.unconverted.totalCents === null
            ? null
            : fromCents(emails.unconverted.totalCents),
      });
    }
    if (emails.possibleDuplicates.count > 0) {
      hints.push({
        kind: 'possibleDuplicatesUnresolved',
        count: emails.possibleDuplicates.count,
        total: fromCents(emails.possibleDuplicates.totalCents),
      });
    }

    return hints;
  }

  /** "Ajustar y guardar": the real balance becomes each bolsa's new base.
   * The expected balance and the cut are computed here, never sent. */
  async createCheckpoints(
    userId: number,
    dto: CreateBalanceCheckpointsDto,
  ): Promise<CheckpointView[]> {
    const keys = BOLSA_KEYS.filter((key) => dto[key] != null);
    if (keys.length === 0) {
      throw new BadRequestException(
        translate('exception.balanceCheckpointRequired'),
      );
    }

    const now = toElSalvadorWallClock(new Date());
    const { expected } = await this.computeBolsas(userId, now);
    const created = await this.checkpointRepository.createMany(
      keys.map((key) => ({
        userId,
        category: BOLSA_CATEGORY[key],
        balanceCents: toCents(dto[key] ?? 0),
        expectedCents: expected[key]?.expectedCents ?? null,
        countedThrough: now,
      })),
    );
    return created.map(toCheckpointView);
  }

  async removeCheckpoint(userId: number, id: number): Promise<void> {
    const deleted = await this.checkpointRepository.deleteOwned(id, userId);
    if (deleted === 0) {
      throw new NotFoundException(
        translate('exception.balanceCheckpointNotFound'),
      );
    }
  }
}

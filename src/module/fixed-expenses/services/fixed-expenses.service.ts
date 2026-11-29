import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { FixedExpense, Prisma, Transaction } from '@prisma/client';
import { FixedExpensesRepository } from '../repositories/fixed-expenses.repository';
import { CreateFixedExpenseDto } from '../dto/create-fixed-expense.dto';
import { UpdateFixedExpenseDto } from '../dto/update-fixed-expense.dto';
import { TransactionsService } from '../../transactions/services/transactions.service';
import {
  resolveOccurrenceDate,
  resolveReferenceDate,
} from '../occurrence.util';
import {
  APP_TIME_ZONE,
  resolveLocalDate,
  utcMonthRange,
} from 'src/lib/dates/local-date';

/** Prisma's unique-constraint-violation error code. */
const UNIQUE_CONSTRAINT_VIOLATION = 'P2002';

const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === UNIQUE_CONSTRAINT_VIOLATION;

/** Occurrences are always in `date`'s UTC month (see resolveOccurrenceDate),
 * so that month's payments are all a cycle check needs. */
function occurrenceMonth(date: Date) {
  return utcMonthRange(date.getUTCFullYear(), date.getUTCMonth());
}

export interface FixedExpenseReminders {
  dueToday: FixedExpense[];
  dueTomorrow: FixedExpense[];
  overdue: FixedExpense[];
}

/** Tomorrow wins over overdue: on the last day of the month a bill due the
 * 1st is next month's "mañana", not this month's "vencido". An occurrence
 * before the expense existed (its local creation day) is never overdue. */
function reminderGroup(
  { dueDate, createdAt }: Pick<FixedExpense, 'dueDate' | 'createdAt'>,
  today: Date,
  tomorrow: Date,
): keyof FixedExpenseReminders | null {
  if (resolveOccurrenceDate(dueDate, tomorrow).getTime() === tomorrow.getTime())
    return 'dueTomorrow';
  const occurrence = resolveOccurrenceDate(dueDate, today).getTime();
  if (occurrence === today.getTime()) return 'dueToday';
  const createdOn = resolveLocalDate(createdAt, APP_TIME_ZONE).getTime();
  return occurrence < today.getTime() && occurrence >= createdOn
    ? 'overdue'
    : null;
}

@Injectable()
export class FixedExpensesService {
  constructor(
    private readonly fixedExpensesRepository: FixedExpensesRepository,
    private readonly transactionsService: TransactionsService,
  ) {}

  create(userId: number, createFixedExpenseDto: CreateFixedExpenseDto) {
    return this.fixedExpensesRepository.create(userId, createFixedExpenseDto);
  }

  private async findOwnedOrThrow(id: number, userId: number) {
    const fixedExpense = await this.fixedExpensesRepository.findOneOwned(
      id,
      userId,
    );

    if (!fixedExpense) {
      throw new NotFoundException('Fixed expense not found');
    }

    return fixedExpense;
  }

  /** A fixed expense's cycle is the calendar month of its occurrence, not a
   * payroll period: the last period is open-ended, so every future occurrence
   * falls in it, next to the payments already made in it. */
  private findPaymentForOccurrence<
    T extends Pick<Transaction, 'fixedExpenseId' | 'date'>,
  >(transactions: T[], fixedExpenseId: number, occurrenceDate: Date) {
    return transactions.find(
      (transaction) =>
        transaction.fixedExpenseId === fixedExpenseId &&
        transaction.date.getUTCFullYear() === occurrenceDate.getUTCFullYear() &&
        transaction.date.getUTCMonth() === occurrenceDate.getUTCMonth(),
    );
  }

  /** `localToday`: the user's date (YYYY-MM-DD), see resolveReferenceDate. */
  async findAllForUser(userId: number, localToday?: string) {
    const today = resolveReferenceDate(localToday, new Date());
    const { from, to } = occurrenceMonth(today);
    const [fixedExpenses, transactions] = await Promise.all([
      this.fixedExpensesRepository.findManyByUser(userId),
      this.transactionsService.findFixedExpensePayments(userId, from, to),
    ]);

    return fixedExpenses.map((fixedExpense) => {
      const paidThisCycle = Boolean(
        this.findPaymentForOccurrence(
          transactions,
          fixedExpense.id,
          resolveOccurrenceDate(fixedExpense.dueDate, today),
        ),
      );

      return { ...fixedExpense, paidThisCycle };
    });
  }

  /**
   * Fixed expenses with a reminder, by user, grouped by where `today` falls
   * against their occurrence: due tomorrow (that occurrence may be next
   * month's), due today, or overdue (this month's occurrence already passed).
   * Paid ones are still in here; see filterUnpaid.
   */
  async findRemindersDue(today: Date, tomorrow: Date) {
    const fixedExpenses =
      await this.fixedExpensesRepository.findManyWithReminder();
    const remindersByUser = new Map<number, FixedExpenseReminders>();

    for (const fixedExpense of fixedExpenses) {
      const group = reminderGroup(fixedExpense, today, tomorrow);
      if (!group) continue;
      const reminders = remindersByUser.get(fixedExpense.userId) ?? {
        dueToday: [],
        dueTomorrow: [],
        overdue: [],
      };
      reminders[group].push(fixedExpense);
      remindersByUser.set(fixedExpense.userId, reminders);
    }

    return remindersByUser;
  }

  /** Of a user's `fixedExpenses`, those not paid in `date`'s month. */
  async filterUnpaid(
    userId: number,
    fixedExpenses: FixedExpense[],
    date: Date,
  ) {
    const { from, to } = occurrenceMonth(date);
    const transactions =
      await this.transactionsService.findFixedExpensePayments(userId, from, to);
    return fixedExpenses.filter(
      ({ id }) => !this.findPaymentForOccurrence(transactions, id, date),
    );
  }

  async update(
    id: number,
    userId: number,
    updateFixedExpenseDto: UpdateFixedExpenseDto,
  ) {
    await this.findOwnedOrThrow(id, userId);
    return this.fixedExpensesRepository.update(id, updateFixedExpenseDto);
  }

  async remove(id: number, userId: number) {
    await this.findOwnedOrThrow(id, userId);
    return this.fixedExpensesRepository.delete(id);
  }

  /** Throws the 409 (with the existing payment as-is) if this cycle is
   * already paid. Full rows, not findFixedExpensePayments, for that body. */
  private async assertUnpaid(
    userId: number,
    fixedExpenseId: number,
    occurrenceDate: Date,
  ) {
    const transactions = await this.transactionsService.findAllForUser(
      userId,
      occurrenceMonth(occurrenceDate),
    );
    const existing = this.findPaymentForOccurrence(
      transactions,
      fixedExpenseId,
      occurrenceDate,
    );

    if (existing) {
      throw new ConflictException({
        message: 'This fixed expense was already paid for the current cycle',
        transaction: existing,
      });
    }
  }

  async pay(id: number, userId: number, localToday?: string) {
    const fixedExpense = await this.findOwnedOrThrow(id, userId);
    const occurrenceDate = resolveOccurrenceDate(
      fixedExpense.dueDate,
      resolveReferenceDate(localToday, new Date()),
    );
    await this.assertUnpaid(userId, fixedExpense.id, occurrenceDate);

    try {
      return await this.transactionsService.create(userId, {
        amount: fixedExpense.amount,
        date: occurrenceDate,
        category: fixedExpense.budgetCategory,
        description: fixedExpense.name,
        fixedExpenseId: fixedExpense.id,
      });
    } catch (error) {
      // A concurrent pay of the same occurrence won the unique
      // (fixed_expense_id, date) index: answer the same 409 as above.
      if (isUniqueViolation(error)) {
        await this.assertUnpaid(userId, fixedExpense.id, occurrenceDate);
      }
      throw error;
    }
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { FixedExpense } from '@prisma/client';
import { mapWithConcurrency } from 'src/lib/concurrency/map-with-concurrency';
import { APP_TIME_ZONE, resolveLocalDate } from 'src/lib/dates/local-date';
import { NotificationsService } from 'src/module/notifications/services/notifications.service';
import { SchedulerLockService } from 'src/module/scheduler-lock/scheduler-lock.service';
import { FixedExpensesService } from '../services/fixed-expenses.service';

const REMINDER_CONCURRENCY = 5;
const REMINDER_LOCK_TTL_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Every morning tells each user which fixed expenses are still unpaid: due
 * tomorrow, due today, or overdue this month (repeated daily until paid or
 * the month rolls over). It only reminds: marking it as paid stays the
 * user's call, since the charge may not have happened.
 */
@Injectable()
export class FixedExpenseReminderScheduler {
  private readonly logger = new Logger(FixedExpenseReminderScheduler.name);

  constructor(
    private readonly fixedExpensesService: FixedExpensesService,
    private readonly notificationsService: NotificationsService,
    private readonly schedulerLock: SchedulerLockService,
  ) {}

  @Cron('0 6 * * *', { timeZone: APP_TIME_ZONE })
  async handleDailyReminders(): Promise<void> {
    await this.schedulerLock.runExclusive(
      'fixed-expense-reminders',
      REMINDER_LOCK_TTL_MS,
      () => this.remindAll(),
    );
  }

  private async remindAll(): Promise<void> {
    const today = resolveLocalDate(new Date(), APP_TIME_ZONE);
    const tomorrow = new Date(today.getTime() + DAY_MS);
    const remindersByUser = await this.fixedExpensesService.findRemindersDue(
      today,
      tomorrow,
    );

    await mapWithConcurrency(
      [...remindersByUser],
      REMINDER_CONCURRENCY,
      async ([userId, reminders]) => {
        try {
          const unpaid = (fixedExpenses: FixedExpense[], date: Date) =>
            fixedExpenses.length === 0
              ? Promise.resolve([])
              : this.fixedExpensesService.filterUnpaid(
                  userId,
                  fixedExpenses,
                  date,
                );
          // Tomorrow's occurrence may be next month's, so it's checked
          // against tomorrow's month; overdue ones against this month's.
          const [dueToday, dueTomorrow, overdue] = await Promise.all([
            unpaid(reminders.dueToday, today),
            unpaid(reminders.dueTomorrow, tomorrow),
            unpaid(reminders.overdue, today),
          ]);
          if (dueToday.length + dueTomorrow.length + overdue.length > 0) {
            await this.notificationsService.notifyFixedExpensesDue(
              userId,
              today,
              { dueToday, dueTomorrow, overdue },
            );
          }
        } catch (error) {
          // One user's failure must never abort the rest of the batch.
          const message =
            error instanceof Error ? error.message : 'unknown error';
          this.logger.error(
            `Fixed expense reminder failed for userId=${userId}: ${message}`,
          );
        }
      },
    );
  }
}

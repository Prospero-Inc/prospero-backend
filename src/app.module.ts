import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';

import { AuthModule } from './module/auth/auth.module';
import { UserModule } from './module/user/user.module';
import { SalaryModule } from './module/salary/salary.module';
import { MailModule } from './module/mail/mail.module';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { envValidationSchema } from './config/env.schema';
import { TransactionsModule } from './module/transactions/transactions.module';
import { PeriodsModule } from './module/periods/periods.module';
import { FixedExpensesModule } from './module/fixed-expenses/fixed-expenses.module';
import { FinancialInstitutionsModule } from './module/financial-institutions/financial-institutions.module';
import { GmailModule } from './module/gmail/gmail.module';
import { GmailSyncModule } from './module/gmail-sync/gmail-sync.module';
import { ReviewQueueModule } from './module/review-queue/review-queue.module';
import { HealthModule } from './module/health/health.module';
import { MoneyModule } from './module/money/money.module';
import { NotificationsModule } from './module/notifications/notifications.module';
import { MerchantRulesModule } from './module/merchant-rules/merchant-rules.module';
import { WalletCardsModule } from './module/wallet-cards/wallet-cards.module';
import { ShortcutsModule } from './module/shortcuts/shortcuts.module';
import { ReconciliationModule } from './module/reconciliation/reconciliation.module';

@Module({
  imports: [
    ConfigModule.forRoot({ validationSchema: envValidationSchema }),
    // Cron jobs: Gmail sync, refresh-token cleanup, money integrity.
    ScheduleModule.forRoot(),
    // Default rate limit for every endpoint (per client IP); auth's
    // sensitive routes (signup, login, password reset — each either
    // triggers a real SMTP send or is a brute-force target) override this
    // with tighter limits via @Throttle() in their own controller.
    ThrottlerModule.forRoot([
      {
        name: 'default',
        ttl: 60_000,
        limit: 60,
      },
    ]),
    AuthModule,
    UserModule,
    SalaryModule,
    MailModule,
    TransactionsModule,
    PeriodsModule,
    FixedExpensesModule,
    FinancialInstitutionsModule,
    GmailModule,
    GmailSyncModule,
    ReviewQueueModule,
    NotificationsModule,
    MerchantRulesModule,
    WalletCardsModule,
    ShortcutsModule,
    ReconciliationModule,
    HealthModule,
    MoneyModule,
  ],
  controllers: [],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}

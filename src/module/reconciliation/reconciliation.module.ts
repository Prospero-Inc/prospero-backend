import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { UserModule } from '../user/user.module';
import { PeriodsModule } from '../periods/periods.module';
import { SalaryModule } from '../salary/salary.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { FixedExpensesModule } from '../fixed-expenses/fixed-expenses.module';
import { GmailModule } from '../gmail/gmail.module';
import { GmailSyncModule } from '../gmail-sync/gmail-sync.module';
import { ReconciliationController } from './controllers/reconciliation.controller';
import { ReconciliationService } from './services/reconciliation.service';
import { BalanceCheckpointRepository } from './repositories/balance-checkpoint.repository';

/** "Cuadrar con el banco" (docs/architecture/cuadrar-con-banco.md). Only
 * reads the other modules; never changes period math or creates movements. */
@Module({
  imports: [
    UserModule,
    PeriodsModule,
    SalaryModule,
    TransactionsModule,
    FixedExpensesModule,
    GmailModule,
    GmailSyncModule,
  ],
  controllers: [ReconciliationController],
  providers: [
    ReconciliationService,
    BalanceCheckpointRepository,
    PrismaService,
  ],
})
export class ReconciliationModule {}

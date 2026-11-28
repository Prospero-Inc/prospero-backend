import { BudgetCategory, GmailConnectionStatus } from '@prisma/client';

/** Bolsas the v1 cuadre accepts: Necesidad = BAC, Deseo = Agrícola. Ahorro
 * stays out (design §8). */
export type BolsaKey = 'necesidad' | 'deseo';
export type BolsaCategory =
  | typeof BudgetCategory.Necesidad
  | typeof BudgetCategory.Deseo;

export interface CheckpointView {
  id: number;
  category: BolsaCategory;
  balance: number;
  expectedBalance: number | null;
  /** balance − expectedBalance; null on a bolsa's first checkpoint. */
  difference: number | null;
  countedThrough: Date;
  createdAt: Date;
}

export interface BolsaView {
  category: BolsaCategory;
  base: CheckpointView | null;
  sinceBase: {
    budgeted: number;
    spent: number;
    expectedBalance: number;
  } | null;
  currentPeriodRemaining: number;
}

export type ReconciliationHint =
  | {
      kind: 'gmailDisconnected';
      status: Exclude<GmailConnectionStatus, 'Connected'>;
      lastSyncAt: Date | null;
    }
  | { kind: 'pendingReview'; count: number; total: number }
  | {
      kind: 'unpaidFixedExpenses';
      category: BolsaCategory;
      count: number;
      total: number;
      items: {
        id: number;
        name: string;
        amount: number;
        occurrenceDate: Date;
      }[];
    }
  | {
      kind: 'extraIncome';
      category: BolsaCategory;
      count: number;
      total: number;
    }
  | { kind: 'unconvertedBankEmails'; count: number; total: number | null }
  | { kind: 'possibleDuplicatesUnresolved'; count: number; total: number }
  | {
      kind: 'sameDayAfterBase';
      category: BolsaCategory;
      count: number;
      total: number;
    };

export interface ReconciliationView {
  /** El Salvador wall clock in UTC fields. */
  now: Date;
  bolsas: Record<BolsaKey, BolsaView>;
  /** gmailDisconnected first. */
  hints: ReconciliationHint[];
  /** Last 10 of both bolsas, newest first. */
  history: CheckpointView[];
}

import { Injectable } from '@nestjs/common';
import { BalanceCheckpoint, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { BolsaCategory } from '../domain/reconciliation.types';

/** Newest first; same cut → the later insert wins. */
const NEWEST_FIRST: Prisma.BalanceCheckpointOrderByWithRelationInput[] = [
  { countedThrough: 'desc' },
  { id: 'desc' },
];

@Injectable()
export class BalanceCheckpointRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** A bolsa's base: its latest checkpoint by cut. */
  findLatest(
    userId: number,
    category: BolsaCategory,
  ): Promise<BalanceCheckpoint | null> {
    return this.prisma.balanceCheckpoint.findFirst({
      where: { userId, category },
      orderBy: NEWEST_FIRST,
    });
  }

  findRecent(userId: number, take: number): Promise<BalanceCheckpoint[]> {
    return this.prisma.balanceCheckpoint.findMany({
      where: { userId },
      orderBy: NEWEST_FIRST,
      take,
    });
  }

  /** 1–2 rows (one per bolsa) in a single transaction. */
  createMany(
    rows: Prisma.BalanceCheckpointUncheckedCreateInput[],
  ): Promise<BalanceCheckpoint[]> {
    return this.prisma.$transaction(
      rows.map((data) => this.prisma.balanceCheckpoint.create({ data })),
    );
  }

  /** Deletes only the caller's row; 0 means not found or not theirs. */
  async deleteOwned(id: number, userId: number): Promise<number> {
    const { count } = await this.prisma.balanceCheckpoint.deleteMany({
      where: { id, userId },
    });
    return count;
  }
}

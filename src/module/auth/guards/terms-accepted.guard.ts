import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Request } from 'express';
import { translate } from 'src/lib/i18n';
import { PrismaService } from 'src/module/prisma.service';
import { LEGAL_VERSION } from '../legal.constants';

/**
 * 403 until the user accepts the current LEGAL_VERSION (ADR 0003). Only on
 * the routes that start processing Gmail data (connect, sync-now); the
 * hourly cron filters the same way in GmailConnectionRepository. Must run
 * after JwtAuthGuard (needs req.user).
 */
@Injectable()
export class TermsAcceptedGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context
      .switchToHttp()
      .getRequest<Request & { user?: { userId?: unknown } }>();
    const userId = user?.userId;
    if (typeof userId !== 'number') return false;

    const row = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { termsVersion: true },
    });
    if (row?.termsVersion !== LEGAL_VERSION) {
      throw new ForbiddenException(translate('exception.termsNotAccepted'));
    }
    return true;
  }
}

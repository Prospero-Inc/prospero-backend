import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import {
  InjectThrottlerStorage,
  ThrottlerException,
  ThrottlerStorage,
} from '@nestjs/throttler';
import { createHash } from 'crypto';
import { Request } from 'express';
import { translate } from 'src/lib/i18n';
import {
  DELETE_ACCOUNT_USER_LIMIT,
  DELETE_ACCOUNT_USER_WINDOW_MS,
} from '../auth.constants';

const THROTTLER_NAME = 'delete-account';

/**
 * Limits delete-account attempts per user, so a stolen access token can't
 * brute-force the password from many IPs. Same storage and approach as
 * `LoginEmailThrottleGuard`; must run after `JwtAuthGuard` (needs req.user).
 */
@Injectable()
export class DeleteAccountUserThrottleGuard implements CanActivate {
  constructor(
    @InjectThrottlerStorage() private readonly storage: ThrottlerStorage,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context
      .switchToHttp()
      .getRequest<Request & { user?: { userId?: unknown } }>();
    const userId = user?.userId;
    // No session: JwtAuthGuard already answered 401.
    if (typeof userId !== 'number') return true;

    const key = createHash('sha256')
      .update(`${THROTTLER_NAME}:${userId}`)
      .digest('hex');
    const { isBlocked } = await this.storage.increment(
      key,
      DELETE_ACCOUNT_USER_WINDOW_MS,
      DELETE_ACCOUNT_USER_LIMIT,
      DELETE_ACCOUNT_USER_WINDOW_MS,
      THROTTLER_NAME,
    );

    if (isBlocked) {
      throw new ThrottlerException(`${translate('exception.tooManyRequests')}`);
    }
    return true;
  }
}

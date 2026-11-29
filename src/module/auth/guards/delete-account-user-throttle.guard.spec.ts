import { ExecutionContext } from '@nestjs/common';
import { ThrottlerException, ThrottlerStorageService } from '@nestjs/throttler';
import { DeleteAccountUserThrottleGuard } from './delete-account-user-throttle.guard';
import { DELETE_ACCOUNT_USER_LIMIT } from '../auth.constants';

describe('DeleteAccountUserThrottleGuard', () => {
  let storage: ThrottlerStorageService;
  let guard: DeleteAccountUserThrottleGuard;

  const attempt = (user: unknown) =>
    guard.canActivate({
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    } as unknown as ExecutionContext);

  beforeEach(() => {
    storage = new ThrottlerStorageService();
    guard = new DeleteAccountUserThrottleGuard(storage);
  });

  afterEach(() => storage.onApplicationShutdown());

  it(`allows ${DELETE_ACCOUNT_USER_LIMIT} attempts per user and blocks the next one`, async () => {
    for (let i = 0; i < DELETE_ACCOUNT_USER_LIMIT; i++) {
      await expect(attempt({ userId: 7 })).resolves.toBe(true);
    }

    await expect(attempt({ userId: 7 })).rejects.toBeInstanceOf(
      ThrottlerException,
    );
  });

  it('does not let one user exhaust the limit of another', async () => {
    for (let i = 0; i < DELETE_ACCOUNT_USER_LIMIT + 1; i++) {
      await attempt({ userId: 7 }).catch(() => undefined);
    }

    await expect(attempt({ userId: 8 })).resolves.toBe(true);
  });

  it('leaves a request without a session to JwtAuthGuard', async () => {
    await expect(attempt(undefined)).resolves.toBe(true);
  });
});

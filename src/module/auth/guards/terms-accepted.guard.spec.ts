import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { TermsAcceptedGuard } from './terms-accepted.guard';
import { PrismaService } from 'src/module/prisma.service';
import { LEGAL_VERSION } from '../legal.constants';

describe('TermsAcceptedGuard', () => {
  const findUnique = jest.fn();
  const guard = new TermsAcceptedGuard({
    user: { findUnique },
  } as unknown as PrismaService);

  const check = (user: unknown) =>
    guard.canActivate({
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    } as unknown as ExecutionContext);

  beforeEach(() => findUnique.mockReset());

  it('lets through a user on the current version', async () => {
    findUnique.mockResolvedValue({ termsVersion: LEGAL_VERSION });

    await expect(check({ userId: 3 })).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: 3 },
      select: { termsVersion: true },
    });
  });

  it.each([[null], ['2020-01-01']])(
    'answers 403 with termsVersion %p',
    async (termsVersion) => {
      findUnique.mockResolvedValue({ termsVersion });

      await expect(check({ userId: 3 })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    },
  );

  it('answers 403 for a user that no longer exists', async () => {
    findUnique.mockResolvedValue(null);

    await expect(check({ userId: 3 })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('denies a request without a session', async () => {
    await expect(check(undefined)).resolves.toBe(false);
    expect(findUnique).not.toHaveBeenCalled();
  });
});

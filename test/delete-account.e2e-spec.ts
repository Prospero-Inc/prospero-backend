import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { JwtService } from '@nestjs/jwt';
import { BudgetCategory, PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import * as speakeasy from 'speakeasy';
import * as request from 'supertest';
import { of, throwError } from 'rxjs';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MailService } from '../src/module/mail/mail.service';
import { TOKEN_TYPE } from '../src/module/auth/types';
import { SchedulerLockService } from '../src/module/scheduler-lock/scheduler-lock.service';
import { encryptToken } from '../src/module/gmail/utils/token-encryption.util';

/**
 * Delete account (docs/architecture/legal-y-eliminar-cuenta.md §7, §14)
 * against the throwaway Postgres the other suites use (see auth-flows).
 * Only Google's revoke endpoint (HttpService) and email are mocked.
 */

const LOCAL_DB_HOSTS = ['localhost', '127.0.0.1', 'postgres'];
const PASSWORD = 'Sup3r-secret!';

const sha256 = (raw: string) =>
  crypto.createHash('sha256').update(raw).digest('hex');

describe('Delete account (e2e, Postgres)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let jwt: JwtService;
  let passwordHash: string;
  const userIds: number[] = [];
  const revokePost = jest.fn();

  let ipCounter = 0;
  let clientIp: string;

  const http = () => request(app.getHttpServer());
  const post = (url: string, token?: string) => {
    const req = http().post(url).set('X-Forwarded-For', clientIp);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };
  const deleteAccount = (token: string, body: Record<string, unknown>) =>
    post('/api/auth/delete-account', token).send(body);

  const createUser = async (
    label: string,
    extra: { password?: string | null; twoFASecret?: string } = {},
  ) => {
    const stamp = `${label}-${Date.now()}-${ipCounter}`;
    const user = await prisma.user.create({
      data: {
        email: `${stamp}@example.com`,
        username: stamp,
        isActive: true,
        password: extra.password === undefined ? passwordHash : extra.password,
        enable2FA: Boolean(extra.twoFASecret),
        twoFASecret: extra.twoFASecret ?? null,
      },
    });
    userIds.push(user.id);
    const accessToken = jwt.sign({
      email: user.email,
      userId: user.id,
      typ: TOKEN_TYPE.Access,
    });
    return { userId: user.id, accessToken };
  };

  /** One row in every table that hangs off users, child links included. */
  const seedEverything = async (userId: number, accessToken: string) => {
    const { body: shortcut } = await post('/api/shortcuts/tokens', accessToken)
      .send({ name: 'iPhone' })
      .expect(201);
    const refreshToken = crypto.randomBytes(32).toString('hex');
    await prisma.refreshToken.create({
      data: {
        userId,
        tokenHash: sha256(refreshToken),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const institution = await prisma.financialInstitution.create({
      data: {
        userId,
        name: 'BAC',
        senders: { create: { emailAddress: `bac-${userId}@example.com` } },
      },
    });
    const fixedExpense = await prisma.fixedExpense.create({
      data: {
        userId,
        name: 'Renta',
        amount: 300,
        budgetCategory: BudgetCategory.Necesidad,
        dueDate: new Date('2026-11-09T00:00:00Z'),
        reminder: false,
      },
    });
    const walletCard = await prisma.walletCard.create({
      data: {
        userId,
        name: 'BAC Visa',
        financialInstitutionId: institution.id,
      },
    });
    const transaction = await prisma.transaction.create({
      data: {
        userId,
        amount: 10,
        date: new Date(),
        category: BudgetCategory.Necesidad,
        fixedExpenseId: fixedExpense.id,
        institutionId: institution.id,
        walletCardId: walletCard.id,
      },
    });
    const salary = await prisma.salary.create({
      data: { userId, amount: 1000, date: new Date() },
    });
    await prisma.processedEmail.create({
      data: {
        userId,
        gmailMessageId: `msg-${userId}`,
        result: 'Created',
        relatedTransactionId: transaction.id,
        relatedSalaryId: salary.id,
      },
    });
    await prisma.balanceCheckpoint.create({
      data: {
        userId,
        category: BudgetCategory.Necesidad,
        balanceCents: 1000,
        countedThrough: new Date(),
      },
    });
    await prisma.pushSubscription.create({
      data: {
        userId,
        endpoint: `https://push.example.com/${userId}`,
        p256dh: 'p',
        auth: 'a',
      },
    });
    await prisma.notificationLog.create({
      data: {
        userId,
        type: 'GmailReviewPending',
        channel: 'Push',
        subject: 'x',
      },
    });
    await prisma.notificationPreference.create({ data: { userId } });
    await prisma.merchantRule.create({
      data: {
        userId,
        merchantKey: 'puma',
        category: BudgetCategory.Deseo,
      },
    });
    await prisma.gmailConnection.create({
      data: {
        userId,
        encryptedAccessToken: encryptToken('access'),
        encryptedRefreshToken: encryptToken(`refresh-${userId}`),
      },
    });
    return { refreshToken, shortcutToken: shortcut.token as string };
  };

  const countRows = async (userId: number) => {
    const where = { userId };
    return {
      users: await prisma.user.count({ where: { id: userId } }),
      transactions: await prisma.transaction.count({ where }),
      fixedExpenses: await prisma.fixedExpense.count({ where }),
      salaries: await prisma.salary.count({ where }),
      refreshTokens: await prisma.refreshToken.count({ where }),
      institutions: await prisma.financialInstitution.count({ where }),
      senders: await prisma.institutionSender.count({
        where: { institution: { userId } },
      }),
      gmailConnections: await prisma.gmailConnection.count({ where }),
      processedEmails: await prisma.processedEmail.count({ where }),
      preferences: await prisma.notificationPreference.count({ where }),
      notificationLogs: await prisma.notificationLog.count({ where }),
      pushSubscriptions: await prisma.pushSubscription.count({ where }),
      shortcutTokens: await prisma.shortcutToken.count({ where }),
      walletCards: await prisma.walletCard.count({ where }),
      merchantRules: await prisma.merchantRule.count({ where }),
      balanceCheckpoints: await prisma.balanceCheckpoint.count({ where }),
    };
  };

  beforeAll(async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('delete-account e2e needs DATABASE_URL');
    const { hostname } = new URL(url);
    if (!LOCAL_DB_HOSTS.includes(hostname)) {
      throw new Error(
        `delete-account e2e refuses to run against "${hostname}"`,
      );
    }
    if (!process.env.SECRET) throw new Error('delete-account e2e needs SECRET');
    process.env.GMAIL_TOKEN_ENCRYPTION_KEY ??= crypto
      .randomBytes(32)
      .toString('base64');

    prisma = new PrismaClient();
    jwt = new JwtService({
      secret: process.env.SECRET,
      signOptions: { expiresIn: '15m' },
    });
    passwordHash = await bcrypt.hash(PASSWORD, 10);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue({
        sendVerificationUsers: jest.fn().mockResolvedValue(undefined),
        sendResetPassword: jest.fn().mockResolvedValue(undefined),
        sendNotificationEmail: jest.fn().mockResolvedValue(undefined),
      })
      .overrideProvider(HttpService)
      .useValue({ post: revokePost })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { id: { in: userIds } } });
    await app?.close();
    await prisma?.$disconnect();
  });

  beforeEach(() => {
    ipCounter += 1;
    clientIp = `198.51.102.${ipCounter}`;
    revokePost.mockReset();
    revokePost.mockReturnValue(of({ status: 200, data: {} }));
  });

  it('revokes Gmail and deletes every row of the user, and only theirs', async () => {
    const target = await createUser('del-target');
    const other = await createUser('del-other');
    const { refreshToken, shortcutToken } = await seedEverything(
      target.userId,
      target.accessToken,
    );
    await seedEverything(other.userId, other.accessToken);
    const otherBefore = await countRows(other.userId);

    await deleteAccount(target.accessToken, { password: PASSWORD }).expect(204);

    expect(revokePost).toHaveBeenCalledTimes(1);
    expect(String(revokePost.mock.calls[0][1])).toContain(
      `refresh-${target.userId}`,
    );
    const left = await countRows(target.userId);
    expect(Object.values(left).every((count) => count === 0)).toBe(true);
    expect(await countRows(other.userId)).toEqual(otherBefore);

    await post('/api/auth/refresh').send({ refreshToken }).expect(401);
    await post('/api/shortcuts/transactions', shortcutToken)
      .send({ amount: '1.00', merchant: 'Puma', card: 'BAC' })
      .expect(401);
    // The access token is still valid for up to 15 min: a write is a 401,
    // not a 500 (PrismaExceptionFilter maps the user_id FK violation).
    await post('/api/transactions', target.accessToken)
      .send({ amount: 5, date: new Date().toISOString(), category: 'Deseo' })
      .expect(401);
  });

  it('deletes a user with no Gmail connected without calling Google', async () => {
    const { userId, accessToken } = await createUser('del-nogmail');

    await deleteAccount(accessToken, { password: PASSWORD }).expect(204);

    expect(revokePost).not.toHaveBeenCalled();
    expect(await prisma.user.count({ where: { id: userId } })).toBe(0);
  });

  it('with 2FA, rejects the password alone and accepts a valid code', async () => {
    const secret = speakeasy.generateSecret().base32;
    const { userId, accessToken } = await createUser('del-2fa', {
      twoFASecret: secret,
    });

    await deleteAccount(accessToken, { password: PASSWORD }).expect(401);
    await deleteAccount(accessToken, { token: '000000' }).expect(401);
    const code = speakeasy.totp({ secret, encoding: 'base32' });
    await deleteAccount(accessToken, { token: code }).expect(204);

    expect(await prisma.user.count({ where: { id: userId } })).toBe(0);
  });

  it('answers 401 on a wrong or missing password and deletes nothing', async () => {
    const { userId, accessToken } = await createUser('del-wrong');

    const wrong = await deleteAccount(accessToken, {
      password: 'Wr0ng-pass!',
    }).expect(401);
    await deleteAccount(accessToken, {}).expect(401);

    expect(wrong.body.message).toEqual(expect.any(String));
    expect(await prisma.user.count({ where: { id: userId } })).toBe(1);
  });

  it('answers 400 for an account with neither password nor 2FA', async () => {
    const { userId, accessToken } = await createUser('del-nopass', {
      password: null,
    });

    await deleteAccount(accessToken, { password: 'whatever' }).expect(400);

    expect(await prisma.user.count({ where: { id: userId } })).toBe(1);
  });

  it('rejects unknown body fields (whitelist)', async () => {
    const { accessToken } = await createUser('del-extra');

    await deleteAccount(accessToken, {
      password: PASSWORD,
      userId: 1,
    }).expect(400);
  });

  it('answers 409 while a Gmail sync holds the lease and deletes nothing', async () => {
    const { userId, accessToken } = await createUser('del-lock');
    const lock = app.get(SchedulerLockService);
    const name = `gmail-sync:user:${userId}`;
    const owner = await lock.tryAcquire(name, 60_000);
    if (!owner) throw new Error('lease should be free');

    try {
      await deleteAccount(accessToken, { password: PASSWORD }).expect(409);
    } finally {
      await lock.release(name, owner);
    }
    expect(await prisma.user.count({ where: { id: userId } })).toBe(1);
  });

  it('a 409 does not burn the TOTP code: the same code works once the lease is free', async () => {
    const secret = speakeasy.generateSecret().base32;
    const { userId, accessToken } = await createUser('del-2fa-lock', {
      twoFASecret: secret,
    });
    const lock = app.get(SchedulerLockService);
    const name = `gmail-sync:user:${userId}`;
    const owner = await lock.tryAcquire(name, 60_000);
    if (!owner) throw new Error('lease should be free');
    const code = speakeasy.totp({ secret, encoding: 'base32' });

    try {
      await deleteAccount(accessToken, { token: code }).expect(409);
    } finally {
      await lock.release(name, owner);
    }
    await deleteAccount(accessToken, { token: code }).expect(204);

    expect(await prisma.user.count({ where: { id: userId } })).toBe(0);
  });

  it('answers 503 and deletes nothing when Google does not confirm the revoke', async () => {
    const { userId, accessToken } = await createUser('del-503');
    await prisma.gmailConnection.create({
      data: {
        userId,
        encryptedAccessToken: encryptToken('access'),
        encryptedRefreshToken: encryptToken('refresh'),
      },
    });
    revokePost.mockReturnValue(throwError(() => new Error('Google is down')));

    await deleteAccount(accessToken, { password: PASSWORD }).expect(503);

    expect(await prisma.user.count({ where: { id: userId } })).toBe(1);
    expect(await prisma.gmailConnection.count({ where: { userId } })).toBe(1);
    // The lease was released: a retry once Google answers goes through.
    revokePost.mockReturnValue(of({ status: 200, data: {} }));
    await deleteAccount(accessToken, { password: PASSWORD }).expect(204);
  });

  it('answers 401 without a session and with a Shortcuts token', async () => {
    const { accessToken } = await createUser('del-noauth');
    const { body } = await post('/api/shortcuts/tokens', accessToken)
      .send({ name: 'iPhone' })
      .expect(201);

    await post('/api/auth/delete-account')
      .send({ password: PASSWORD })
      .expect(401);
    await deleteAccount(body.token as string, { password: PASSWORD }).expect(
      401,
    );
  });

  it('is limited to 5 requests per minute', async () => {
    for (let i = 0; i < 5; i += 1) {
      await post('/api/auth/delete-account').send({}).expect(401);
    }
    await post('/api/auth/delete-account').send({}).expect(429);
  });

  it('is limited to 5 attempts per user, whatever the IP', async () => {
    const { userId, accessToken } = await createUser('del-user-limit');

    for (let i = 0; i < 5; i += 1) {
      clientIp = `198.51.103.${i + 1}`;
      await deleteAccount(accessToken, { password: 'Wr0ng-pass!' }).expect(401);
    }
    clientIp = '198.51.103.99';
    await deleteAccount(accessToken, { password: PASSWORD }).expect(429);

    expect(await prisma.user.count({ where: { id: userId } })).toBe(1);
  });
});

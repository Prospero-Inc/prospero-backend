import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { BudgetCategory, IncomeType, PrismaClient } from '@prisma/client';
import * as request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MailService } from '../src/module/mail/mail.service';
import { TOKEN_TYPE } from '../src/module/auth/types';
import { toElSalvadorWallClock } from '../src/lib/dates/local-date';

/**
 * "Cuadrar con el banco" end to end (design §13) against the throwaway
 * Postgres the other suites use (see auth-flows for the local setup).
 */

const LOCAL_DB_HOSTS = ['localhost', '127.0.0.1', 'postgres'];
const HOUR_MS = 60 * 60 * 1000;

describe('Reconciliation (e2e, Postgres)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let jwt: JwtService;
  const userIds: number[] = [];

  let ipCounter = 0;
  let clientIp: string;

  const http = () => request(app.getHttpServer());
  const withAuth = (req: request.Test, token: string) =>
    req
      .set('X-Forwarded-For', clientIp)
      .set('Authorization', `Bearer ${token}`);

  const createUser = async (label: string) => {
    const stamp = `${label}-${Date.now()}-${ipCounter}`;
    const user = await prisma.user.create({
      data: {
        email: `${stamp}@example.com`,
        username: stamp,
        isActive: true,
        needsPercent: 0.4,
        wantsPercent: 0.3,
        savingsPercent: 0.3,
      },
    });
    userIds.push(user.id);
    const token = jwt.sign({
      email: user.email,
      userId: user.id,
      typ: TOKEN_TYPE.Access,
    });
    return { userId: user.id, token };
  };

  const postCheckpoints = (token: string, body: Record<string, unknown>) =>
    withAuth(http().post('/api/reconciliation/checkpoints'), token).send(body);

  beforeAll(async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('reconciliation e2e needs DATABASE_URL');
    const { hostname } = new URL(url);
    if (!LOCAL_DB_HOSTS.includes(hostname)) {
      throw new Error(
        `reconciliation e2e refuses to run against "${hostname}"`,
      );
    }
    if (!process.env.SECRET) throw new Error('reconciliation e2e needs SECRET');

    prisma = new PrismaClient();
    jwt = new JwtService({
      secret: process.env.SECRET,
      signOptions: { expiresIn: '15m' },
    });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue({
        sendVerificationUsers: jest.fn(),
        sendResetPassword: jest.fn(),
        sendNotificationEmail: jest.fn(),
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    if (prisma && userIds.length > 0) {
      const where = { userId: { in: userIds } };
      // Transaction.user and Salary.user have no cascade; checkpoints do.
      await prisma.transaction.deleteMany({ where });
      await prisma.salary.deleteMany({ where });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await app?.close();
    await prisma?.$disconnect();
  });

  beforeEach(() => {
    ipCounter += 1;
    clientIp = `203.0.113.${ipCounter}`;
  });

  it('without a base answers both bolsas empty and no hints', async () => {
    const { token } = await createUser('empty');

    const { body } = await withAuth(
      http().get('/api/reconciliation'),
      token,
    ).expect(200);

    expect(body.bolsas.necesidad).toMatchObject({
      category: 'Necesidad',
      base: null,
      sinceBase: null,
      currentPeriodRemaining: 0,
    });
    expect(body.bolsas.deseo.base).toBeNull();
    expect(body.hints).toEqual([]);
    expect(body.history).toEqual([]);
  });

  it('base → payroll → Necesidad expense → second BAC cuadre with the right difference, Agrícola untouched', async () => {
    const { userId, token } = await createUser('flow');

    const { body: first } = await postCheckpoints(token, {
      necesidad: 100,
      deseo: 50,
    }).expect(201);
    expect(first).toHaveLength(2);
    expect(first[0].countedThrough).toBe(first[1].countedThrough);
    expect(
      first.map(
        (row: { expectedBalance: number | null }) => row.expectedBalance,
      ),
    ).toEqual([null, null]);

    // Move the bases an hour back so the rows below land inside the window.
    const wallNow = toElSalvadorWallClock(new Date());
    await prisma.balanceCheckpoint.updateMany({
      where: { userId },
      data: {
        countedThrough: new Date(wallNow.getTime() - HOUR_MS),
        createdAt: new Date(Date.now() - HOUR_MS),
      },
    });
    const inWindow = new Date(wallNow.getTime() - HOUR_MS / 2);
    await prisma.salary.create({
      data: { userId, amount: 1000, date: inWindow, type: IncomeType.Payroll },
    });
    await prisma.transaction.create({
      data: {
        userId,
        amount: 25.5,
        date: inWindow,
        category: BudgetCategory.Necesidad,
      },
    });

    const { body: view } = await withAuth(
      http().get('/api/reconciliation'),
      token,
    ).expect(200);
    expect(view.bolsas.necesidad.sinceBase).toEqual({
      budgeted: 400,
      spent: 25.5,
      expectedBalance: 474.5,
    });
    expect(view.bolsas.deseo.sinceBase).toEqual({
      budgeted: 300,
      spent: 0,
      expectedBalance: 350,
    });

    const { body: second } = await postCheckpoints(token, {
      necesidad: 470,
    }).expect(201);
    expect(second).toEqual([
      expect.objectContaining({
        category: 'Necesidad',
        balance: 470,
        expectedBalance: 474.5,
        difference: -4.5,
      }),
    ]);

    const { body: after } = await withAuth(
      http().get('/api/reconciliation'),
      token,
    ).expect(200);
    expect(after.bolsas.necesidad.base.id).toBe(second[0].id);
    expect(after.bolsas.necesidad.sinceBase.expectedBalance).toBe(470);
    expect(after.bolsas.deseo.base.id).toBe(first[1].id);
    expect(after.bolsas.deseo.sinceBase.expectedBalance).toBe(350);
    expect(after.history).toHaveLength(3);
    expect(after.history[0].id).toBe(second[0].id);

    // Deleting the newest BAC cuadre brings the previous base back.
    await withAuth(
      http().delete(`/api/reconciliation/checkpoints/${second[0].id}`),
      token,
    ).expect(204);
    const { body: reverted } = await withAuth(
      http().get('/api/reconciliation'),
      token,
    ).expect(200);
    expect(reverted.bolsas.necesidad.base.id).toBe(first[0].id);
  });

  it("answers 404 when deleting another user's checkpoint and keeps it", async () => {
    const owner = await createUser('owner');
    const intruder = await createUser('intruder');
    const { body } = await postCheckpoints(owner.token, {
      deseo: 10,
    }).expect(201);

    await withAuth(
      http().delete(`/api/reconciliation/checkpoints/${body[0].id}`),
      intruder.token,
    ).expect(404);
    await withAuth(
      http().delete('/api/reconciliation/checkpoints/999999999'),
      intruder.token,
    ).expect(404);
    expect(
      await prisma.balanceCheckpoint.count({ where: { id: body[0].id } }),
    ).toBe(1);
  });

  it('rejects requests without a JWT or with a prs_ token', async () => {
    const { token } = await createUser('auth');
    await http()
      .get('/api/reconciliation')
      .set('X-Forwarded-For', clientIp)
      .expect(401);

    const { body } = await withAuth(http().post('/api/shortcuts/tokens'), token)
      .send({ name: 'iPhone' })
      .expect(201);
    await withAuth(http().get('/api/reconciliation'), body.token).expect(401);
    await postCheckpoints(body.token, { necesidad: 1 }).expect(401);
  });

  it('explains an empty body with the i18n message', async () => {
    const { token } = await createUser('i18n');
    const { body } = await postCheckpoints(token, {})
      .set('Accept-Language', 'es')
      .expect(400);
    expect(body.message).toBe(
      'Escribí al menos un saldo: necesidad (BAC) o deseo (Agrícola).',
    );
  });

  it.each([
    ['empty body', {}],
    ['negative', { necesidad: -1 }],
    ['3 decimals', { necesidad: 1.234 }],
    ['over $10 M', { deseo: 10_000_000.01 }],
    ['string', { necesidad: '100' }],
    ['ahorro', { ahorro: 10 }],
  ])('rejects an invalid body (%s) with 400', async (_label, body) => {
    const { userId, token } = await createUser('invalid');
    await postCheckpoints(token, body).expect(400);
    expect(await prisma.balanceCheckpoint.count({ where: { userId } })).toBe(0);
  });
});

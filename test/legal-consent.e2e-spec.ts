import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import * as request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MailService } from '../src/module/mail/mail.service';
import { TOKEN_TYPE } from '../src/module/auth/types';
import { LEGAL_VERSION } from '../src/module/auth/legal.constants';
import { GmailOAuthService } from '../src/module/gmail/services/gmail-oauth.service';

/**
 * Legal consent (docs/architecture/legal-y-eliminar-cuenta.md §6) against
 * the throwaway Postgres the other suites use (see auth-flows).
 */

const LOCAL_DB_HOSTS = ['localhost', '127.0.0.1', 'postgres'];
const PASSWORD = 'Sup3r-secret!';

describe('Legal consent (e2e, Postgres)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let jwt: JwtService;
  const userIds: number[] = [];

  let ipCounter = 0;
  let clientIp: string;

  const http = () => request(app.getHttpServer());
  const post = (url: string) =>
    http().post(url).set('X-Forwarded-For', clientIp);
  const get = (url: string) => http().get(url).set('X-Forwarded-For', clientIp);

  const stamp = (label: string) => `${label}-${Date.now()}-${ipCounter}`;

  const signupBody = (label: string, extra: Record<string, unknown>) => {
    const id = stamp(label);
    return {
      firstName: 'Ana',
      lastName: 'Martínez',
      email: `${id}@example.com`,
      usernName: id,
      password: PASSWORD,
      ...extra,
    };
  };

  const createUser = async (label: string, termsVersion: string | null) => {
    const id = stamp(label);
    const user = await prisma.user.create({
      data: {
        email: `${id}@example.com`,
        username: id,
        isActive: true,
        termsVersion,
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

  beforeAll(async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('legal-consent e2e needs DATABASE_URL');
    const { hostname } = new URL(url);
    if (!LOCAL_DB_HOSTS.includes(hostname)) {
      throw new Error(`legal-consent e2e refuses to run against "${hostname}"`);
    }
    if (!process.env.SECRET) throw new Error('legal-consent e2e needs SECRET');

    prisma = new PrismaClient();
    jwt = new JwtService({
      secret: process.env.SECRET,
      signOptions: { expiresIn: '15m' },
    });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue({
        sendVerificationUsers: jest.fn().mockResolvedValue(undefined),
        sendResetPassword: jest.fn().mockResolvedValue(undefined),
        sendNotificationEmail: jest.fn().mockResolvedValue(undefined),
      })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma?.user.deleteMany({
      where: { email: { startsWith: 'signup-legal-' } },
    });
    await app?.close();
    await prisma?.$disconnect();
  });

  beforeEach(() => {
    ipCounter += 1;
    clientIp = `198.51.101.${ipCounter}`;
  });

  describe('POST /auth/signup', () => {
    it.each([
      ['without acceptTerms', {}],
      ['with acceptTerms false', { acceptTerms: false }],
      ['with acceptTerms "true"', { acceptTerms: 'true' }],
    ])('answers 400 %s and creates nothing', async (_label, extra) => {
      const body = signupBody('signup-legal-no', extra);

      await post('/api/auth/signup').send(body).expect(400);

      expect(
        await prisma.user.findUnique({ where: { email: body.email } }),
      ).toBeNull();
    });

    it('stores the current version and date with acceptTerms true', async () => {
      const body = signupBody('signup-legal-yes', { acceptTerms: true });

      await post('/api/auth/signup').send(body).expect(201);

      const user = await prisma.user.findUniqueOrThrow({
        where: { email: body.email },
      });
      expect(user.termsVersion).toBe(LEGAL_VERSION);
      expect(user.termsAcceptedAt).toBeInstanceOf(Date);
    });
  });

  describe('POST /auth/accept-terms', () => {
    it('clears needsTermsAcceptance for a user on an old version', async () => {
      const { userId, token } = await createUser('legal-old', '2020-01-01');
      const auth = `Bearer ${token}`;

      const before = await get('/api/auth/profile')
        .set('Authorization', auth)
        .expect(200);
      expect(before.body.user.needsTermsAcceptance).toBe(true);
      expect(before.body.user).not.toHaveProperty('termsVersion');

      await post('/api/auth/accept-terms')
        .set('Authorization', auth)
        .expect(204);
      // Idempotent.
      await post('/api/auth/accept-terms')
        .set('Authorization', auth)
        .expect(204);

      const after = await get('/api/auth/profile')
        .set('Authorization', auth)
        .expect(200);
      expect(after.body.user.needsTermsAcceptance).toBe(false);
      const row = await prisma.user.findUniqueOrThrow({
        where: { id: userId },
      });
      expect(row.termsVersion).toBe(LEGAL_VERSION);
      expect(row.termsAcceptedAt).toBeInstanceOf(Date);
    });

    it('ignores a version sent in the body', async () => {
      const { userId, token } = await createUser('legal-body', null);

      await post('/api/auth/accept-terms')
        .set('Authorization', `Bearer ${token}`)
        .send({ version: '1999-01-01' })
        .expect(204);

      const row = await prisma.user.findUniqueOrThrow({
        where: { id: userId },
      });
      expect(row.termsVersion).toBe(LEGAL_VERSION);
    });

    it('answers 401 without a session', async () => {
      await post('/api/auth/accept-terms').expect(401);
    });
  });

  describe('Gmail hourly sync', () => {
    it('skips connections of users who have not accepted the current version', async () => {
      const accepted = await createUser('legal-gmail-yes', LEGAL_VERSION);
      const old = await createUser('legal-gmail-old', '2020-01-01');
      const never = await createUser('legal-gmail-never', null);
      for (const { userId } of [accepted, old, never]) {
        await prisma.gmailConnection.create({
          data: {
            userId,
            encryptedAccessToken: 'x',
            encryptedRefreshToken: 'x',
          },
        });
      }

      const candidates = await app
        .get(GmailOAuthService)
        .listConnectionsForAutoSync();
      const ids = candidates.map((connection) => connection.userId);

      expect(ids).toContain(accepted.userId);
      expect(ids).not.toContain(old.userId);
      expect(ids).not.toContain(never.userId);
    });

    it('resumes a paused connection once the user accepts the current version', async () => {
      const { userId, token } = await createUser('legal-resume', '2020-01-01');
      await prisma.gmailConnection.create({
        data: {
          userId,
          encryptedAccessToken: 'x',
          encryptedRefreshToken: 'x',
        },
      });
      const candidates = () =>
        app
          .get(GmailOAuthService)
          .listConnectionsForAutoSync()
          .then((list) => list.map((connection) => connection.userId));
      expect(await candidates()).not.toContain(userId);

      await post('/api/auth/accept-terms')
        .set('Authorization', `Bearer ${token}`)
        .expect(204);

      expect(await candidates()).toContain(userId);
    });
  });

  describe('Gmail routes that start processing data', () => {
    const body = { code: 'google-code', state: 'not-a-real-state' };

    it.each([
      ['never accepted', null],
      ['on an old version', '2020-01-01'],
    ])('answer 403 for a user who %s', async (_label, termsVersion) => {
      const { token } = await createUser('legal-gmail-403', termsVersion);
      const auth = `Bearer ${token}`;

      const sync = await post('/api/gmail-sync/sync-now')
        .set('Authorization', auth)
        .expect(403);
      const complete = await post('/api/gmail/oauth/complete')
        .set('Authorization', auth)
        .send(body)
        .expect(403);

      expect(sync.body.message).toEqual(expect.any(String));
      expect(complete.body.message).toBe(sync.body.message);
    });

    it('let a user on the current version through', async () => {
      const { token } = await createUser('legal-gmail-ok', LEGAL_VERSION);

      // Past the guard: the bad state is rejected by completeOAuth itself.
      await post('/api/gmail/oauth/complete')
        .set('Authorization', `Bearer ${token}`)
        .send(body)
        .expect(200, { outcome: 'invalid_state' });
    });
  });
});

import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as speakeasy from 'speakeasy';
import * as crypto from 'crypto';

import { AuthService } from './auth.service';
import { UserService } from '../user/user.service';
import { MailService } from '../mail/mail.service';
import { JwtService } from '@nestjs/jwt';
import { RefreshTokenRepository } from './repositories/refresh-token.repository';
import { ACCESS_TOKEN_TTL_SECONDS } from './auth.constants';
import { SchedulerLockService } from '../scheduler-lock/scheduler-lock.service';
import { GmailOAuthService } from '../gmail/services/gmail-oauth.service';

jest.mock('bcrypt');
jest.mock('speakeasy');

describe('AuthService', () => {
  let service: AuthService;
  let userService: {
    findOne: jest.Mock;
    findById: jest.Mock;
    updateSecretKey: jest.Mock;
    confirm2FA: jest.Mock;
    disable2FA: jest.Mock;
    consumeTotpStep: jest.Mock;
    findOneByEmail: jest.Mock;
    updateResetPasswordToken: jest.Mock;
    resetPasswordWithToken: jest.Mock;
    updateActivationToken: jest.Mock;
    deleteById: jest.Mock;
  };
  let schedulerLock: { tryAcquire: jest.Mock; release: jest.Mock };
  let gmailOAuthService: { disconnect: jest.Mock };
  let mailService: {
    sendResetPassword: jest.Mock;
    sendVerificationUsers: jest.Mock;
  };
  let jwtService: { sign: jest.Mock; verify: jest.Mock };
  let refreshTokenRepository: {
    create: jest.Mock;
    findByTokenHash: jest.Mock;
    revoke: jest.Mock;
    revokeIfActive: jest.Mock;
    revokeAllForUser: jest.Mock;
  };

  const activeUser = {
    id: 1,
    email: 'user@example.com',
    password: 'hashed-password',
    isActive: true,
    enable2FA: false,
    twoFASecret: null,
    firstName: 'John',
    lastName: 'Doe',
    username: 'johnd',
  };

  const hash = (raw: string) =>
    crypto.createHash('sha256').update(raw).digest('hex');

  beforeEach(async () => {
    userService = {
      findOne: jest.fn(),
      findById: jest.fn(),
      updateSecretKey: jest.fn(),
      confirm2FA: jest.fn(),
      disable2FA: jest.fn(),
      consumeTotpStep: jest.fn(),
      findOneByEmail: jest.fn(),
      updateResetPasswordToken: jest.fn(),
      resetPasswordWithToken: jest.fn(),
      updateActivationToken: jest.fn(),
      deleteById: jest.fn(),
    };
    schedulerLock = { tryAcquire: jest.fn(), release: jest.fn() };
    gmailOAuthService = { disconnect: jest.fn() };
    mailService = {
      sendResetPassword: jest.fn(),
      sendVerificationUsers: jest.fn(),
    };
    jwtService = { sign: jest.fn(), verify: jest.fn() };
    refreshTokenRepository = {
      create: jest.fn(),
      findByTokenHash: jest.fn(),
      revoke: jest.fn(),
      revokeIfActive: jest.fn().mockResolvedValue({ count: 0 }),
      revokeAllForUser: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UserService, useValue: userService },
        { provide: JwtService, useValue: jwtService },
        { provide: MailService, useValue: mailService },
        {
          provide: RefreshTokenRepository,
          useValue: refreshTokenRepository,
        },
        { provide: SchedulerLockService, useValue: schedulerLock },
        { provide: GmailOAuthService, useValue: gmailOAuthService },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    jest.clearAllMocks();
    userService.consumeTotpStep.mockResolvedValue(true);
  });

  describe('requestResetPassword', () => {
    const uuidV4 =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    it('resolves silently and sends no mail for an unknown email', async () => {
      userService.findOneByEmail.mockResolvedValue(null);

      await expect(
        service.requestResetPassword({ email: 'nobody@example.com' }),
      ).resolves.toBeUndefined();

      expect(userService.updateResetPasswordToken).not.toHaveBeenCalled();
      expect(mailService.sendResetPassword).not.toHaveBeenCalled();
    });

    it('mails a uuid token but stores only its hash, valid for 60 minutes', async () => {
      userService.findOneByEmail.mockResolvedValue(activeUser);
      userService.updateResetPasswordToken.mockResolvedValue(activeUser);
      mailService.sendResetPassword.mockResolvedValue(undefined);
      const before = Date.now();

      await service.requestResetPassword({ email: activeUser.email });

      const [, mailedToken] = mailService.sendResetPassword.mock.calls[0];
      const [id, storedToken, expiresAt] =
        userService.updateResetPasswordToken.mock.calls[0];
      expect(mailedToken).toMatch(uuidV4);
      expect(id).toBe(activeUser.id);
      expect(storedToken).toBe(hash(mailedToken));
      expect(expiresAt.getTime() - before).toBeGreaterThanOrEqual(
        60 * 60 * 1000,
      );
      expect(expiresAt.getTime() - before).toBeLessThan(61 * 60 * 1000);
    });

    it('answers like an unknown email even when the mailer fails', async () => {
      userService.findOneByEmail.mockResolvedValue(activeUser);
      userService.updateResetPasswordToken.mockResolvedValue(activeUser);
      mailService.sendResetPassword.mockRejectedValue(new Error('smtp down'));

      await expect(
        service.requestResetPassword({ email: activeUser.email }),
      ).resolves.toBeUndefined();
    });
  });

  describe('resetPassword', () => {
    const token = '0b8a3f1e-6c2d-4f4a-9b1e-2d3c4b5a6f70';

    it('looks the link up by hash, sets the password and revokes sessions', async () => {
      (bcrypt.hash as jest.Mock).mockResolvedValue('new-hash');
      userService.resetPasswordWithToken.mockResolvedValue({ userId: 1 });

      await service.resetPassword({
        resetPasswordToken: token,
        password: 'N3w-password',
      });

      expect(userService.resetPasswordWithToken).toHaveBeenCalledWith(
        hash(token),
        'new-hash',
        expect.any(Date),
      );
      expect(refreshTokenRepository.revokeAllForUser).toHaveBeenCalledWith(1);
    });

    it('rejects an unknown, expired or already used link', async () => {
      (bcrypt.hash as jest.Mock).mockResolvedValue('new-hash');
      userService.resetPasswordWithToken.mockResolvedValue(null);

      await expect(
        service.resetPassword({
          resetPasswordToken: token,
          password: 'N3w-password',
        }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(refreshTokenRepository.revokeAllForUser).not.toHaveBeenCalled();
    });
  });

  describe('resendVerification', () => {
    const inactiveUser = { ...activeUser, isActive: false };

    it('returns a generic message and sends no mail for an unknown email', async () => {
      userService.findOneByEmail.mockResolvedValue(null);

      const result = await service.resendVerification({
        email: 'nobody@example.com',
      });

      expect(result).toEqual({ message: expect.any(String) });
      expect(userService.updateActivationToken).not.toHaveBeenCalled();
      expect(mailService.sendVerificationUsers).not.toHaveBeenCalled();
    });

    it('returns a generic message and sends no mail for an already active user', async () => {
      userService.findOneByEmail.mockResolvedValue(activeUser);

      const result = await service.resendVerification({
        email: activeUser.email,
      });

      expect(result).toEqual({ message: expect.any(String) });
      expect(userService.updateActivationToken).not.toHaveBeenCalled();
      expect(mailService.sendVerificationUsers).not.toHaveBeenCalled();
    });

    it('returns the same message for unknown, active and inactive users', async () => {
      userService.findOneByEmail.mockResolvedValueOnce(null);
      const unknown = await service.resendVerification({ email: 'a@b.com' });
      userService.findOneByEmail.mockResolvedValueOnce(activeUser);
      const active = await service.resendVerification({ email: 'a@b.com' });
      userService.findOneByEmail.mockResolvedValueOnce(inactiveUser);
      userService.updateActivationToken.mockResolvedValue(inactiveUser);
      const inactive = await service.resendVerification({ email: 'a@b.com' });

      expect(active).toEqual(unknown);
      expect(inactive).toEqual(unknown);
    });

    it('reuses the existing activation token so earlier links stay valid', async () => {
      const pending = { ...inactiveUser, activationToken: 'old-token' };
      userService.findOneByEmail.mockResolvedValue(pending);
      mailService.sendVerificationUsers.mockResolvedValue(undefined);

      await service.resendVerification({ email: inactiveUser.email });

      expect(userService.updateActivationToken).not.toHaveBeenCalled();
      expect(mailService.sendVerificationUsers).toHaveBeenCalledWith(pending);
    });

    it('issues a token only when the inactive user has none', async () => {
      const tokenless = { ...inactiveUser, activationToken: null };
      const updated = { ...inactiveUser, activationToken: 'new-token' };
      userService.findOneByEmail.mockResolvedValue(tokenless);
      userService.updateActivationToken.mockResolvedValue(updated);
      mailService.sendVerificationUsers.mockResolvedValue(undefined);

      await service.resendVerification({ email: inactiveUser.email });

      expect(userService.updateActivationToken).toHaveBeenCalledWith(
        inactiveUser.id,
        expect.any(String),
      );
      expect(mailService.sendVerificationUsers).toHaveBeenCalledWith(updated);
    });

    it('throws UnprocessableEntityException when the mailer fails', async () => {
      userService.findOneByEmail.mockResolvedValue(inactiveUser);
      userService.updateActivationToken.mockResolvedValue(inactiveUser);
      mailService.sendVerificationUsers.mockRejectedValue(new Error('smtp'));

      await expect(
        service.resendVerification({ email: inactiveUser.email }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    });
  });

  describe('login', () => {
    it('throws when the password does not match', async () => {
      userService.findOneByEmail.mockResolvedValue(activeUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(
        service.login({ email: activeUser.email, password: 'wrong' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('answers an unknown email exactly like a wrong password, after a bcrypt compare', async () => {
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);
      userService.findOneByEmail.mockResolvedValueOnce(activeUser);
      const wrongPassword = await service
        .login({ email: activeUser.email, password: 'wrong' })
        .catch((error) => error);
      userService.findOneByEmail.mockResolvedValueOnce(null);
      const unknownEmail = await service
        .login({ email: 'nobody@example.com', password: 'wrong' })
        .catch((error) => error);

      expect(unknownEmail).toBeInstanceOf(UnauthorizedException);
      expect(unknownEmail.getResponse()).toEqual(wrongPassword.getResponse());
      expect(bcrypt.compare).toHaveBeenCalledTimes(2);
    });

    it('rejects a password-less (Google) account even if bcrypt matched', async () => {
      userService.findOneByEmail.mockResolvedValue({
        ...activeUser,
        password: null,
      });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(
        service.login({ email: activeUser.email, password: 'anything' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('returns an access token and a refresh token directly when 2FA is disabled', async () => {
      userService.findOneByEmail.mockResolvedValue(activeUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      jwtService.sign.mockReturnValue('real-access-token');
      refreshTokenRepository.create.mockResolvedValue({});

      const result = await service.login({
        email: activeUser.email,
        password: 'correct',
      });

      expect(result).toEqual({
        accessToken: 'real-access-token',
        accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS,
        refreshToken: expect.any(String),
        user: {
          id: activeUser.id,
          name: 'John Doe',
          email: activeUser.email,
          username: activeUser.username,
        },
      });
      expect(jwtService.sign).toHaveBeenCalledWith({
        email: activeUser.email,
        userId: activeUser.id,
        typ: 'access',
      });
      expect(refreshTokenRepository.create).toHaveBeenCalledWith(
        activeUser.id,
        expect.any(String),
        expect.any(Date),
      );
    });

    it('returns a short-lived preAuthToken instead of a session when 2FA is enabled', async () => {
      const twoFaUser = {
        ...activeUser,
        enable2FA: true,
        twoFASecret: 'SECRET',
      };
      userService.findOneByEmail.mockResolvedValue(twoFaUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      jwtService.sign.mockReturnValue('pre-auth-token');

      const result = await service.login({
        email: twoFaUser.email,
        password: 'correct',
      });

      expect(result).toEqual({
        requires2FA: true,
        preAuthToken: 'pre-auth-token',
        message: '',
      });
      expect(jwtService.sign).toHaveBeenCalledWith(
        { email: twoFaUser.email, userId: twoFaUser.id, typ: 'pre_auth' },
        { expiresIn: '5m' },
      );
      expect(refreshTokenRepository.create).not.toHaveBeenCalled();
    });
  });

  describe('verifyLoginTwoFactor', () => {
    const twoFaUser = {
      ...activeUser,
      enable2FA: true,
      twoFASecret: 'SECRET',
    };

    it('rejects a preAuthToken that fails verification', async () => {
      jwtService.verify.mockImplementation(() => {
        throw new Error('invalid token');
      });

      await expect(
        service.verifyLoginTwoFactor('bad-token', '123456'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a token whose typ is not pre_auth', async () => {
      jwtService.verify.mockReturnValue({
        email: twoFaUser.email,
        userId: twoFaUser.id,
        typ: 'access',
      });

      await expect(
        service.verifyLoginTwoFactor('full-token', '123456'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a correct OTP that was already used (replay)', async () => {
      jwtService.verify.mockReturnValue({
        email: twoFaUser.email,
        userId: twoFaUser.id,
        typ: 'pre_auth',
      });
      userService.findById.mockResolvedValue(twoFaUser);
      (speakeasy.totp.verifyDelta as jest.Mock).mockReturnValue({ delta: 0 });
      userService.consumeTotpStep.mockResolvedValue(false);

      await expect(
        service.verifyLoginTwoFactor('pre-auth-token', '123456'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects an incorrect OTP', async () => {
      jwtService.verify.mockReturnValue({
        email: twoFaUser.email,
        userId: twoFaUser.id,
        typ: 'pre_auth',
      });
      userService.findById.mockResolvedValue(twoFaUser);
      (speakeasy.totp.verifyDelta as jest.Mock).mockReturnValue(undefined);

      await expect(
        service.verifyLoginTwoFactor('pre-auth-token', '000000'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('returns the real access token and a refresh token when the OTP is correct', async () => {
      jwtService.verify.mockReturnValue({
        email: twoFaUser.email,
        userId: twoFaUser.id,
        typ: 'pre_auth',
      });
      userService.findById.mockResolvedValue(twoFaUser);
      (speakeasy.totp.verifyDelta as jest.Mock).mockReturnValue({ delta: 0 });
      jwtService.sign.mockReturnValue('real-access-token');
      refreshTokenRepository.create.mockResolvedValue({});

      const result = await service.verifyLoginTwoFactor(
        'pre-auth-token',
        '123456',
      );

      expect(result).toEqual({
        accessToken: 'real-access-token',
        accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS,
        refreshToken: expect.any(String),
        user: {
          id: twoFaUser.id,
          name: 'John Doe',
          email: twoFaUser.email,
          username: twoFaUser.username,
        },
      });
    });
  });

  describe('2FA setup', () => {
    it('stores a pending secret without turning 2FA on', async () => {
      userService.findById.mockResolvedValue({
        ...activeUser,
        enable2FA: false,
      });
      (speakeasy.generateSecret as jest.Mock).mockReturnValue({
        base32: 'PENDINGSECRET',
        otpauth_url: 'otpauth://totp/x',
      });

      const result = await service.enable2FA(1);

      expect(userService.updateSecretKey).toHaveBeenCalledWith(
        1,
        'PENDINGSECRET',
        'otpauth://totp/x',
      );
      expect(userService.confirm2FA).not.toHaveBeenCalled();
      expect(result).toEqual({
        secret: 'PENDINGSECRET',
        qr: 'otpauth://totp/x',
      });
    });

    it('turns 2FA on only when the first code verifies', async () => {
      userService.findById.mockResolvedValue({
        ...activeUser,
        enable2FA: false,
        twoFASecret: 'PENDINGSECRET',
      });
      (speakeasy.totp.verifyDelta as jest.Mock).mockReturnValue({ delta: 0 });

      await expect(service.validate2FAToken(1, '123456')).resolves.toEqual({
        verified: true,
      });
      expect(userService.confirm2FA).toHaveBeenCalledWith(1);
    });

    it('leaves 2FA off and reports verified: false on a wrong code', async () => {
      userService.findById.mockResolvedValue({
        ...activeUser,
        enable2FA: false,
        twoFASecret: 'PENDINGSECRET',
      });
      (speakeasy.totp.verifyDelta as jest.Mock).mockReturnValue(undefined);

      await expect(service.validate2FAToken(1, '000000')).resolves.toEqual({
        verified: false,
      });
      expect(userService.confirm2FA).not.toHaveBeenCalled();
    });

    it('reports verified: false when there is no pending secret', async () => {
      userService.findById.mockResolvedValue({
        ...activeUser,
        enable2FA: false,
        twoFASecret: null,
      });

      await expect(service.validate2FAToken(1, '123456')).resolves.toEqual({
        verified: false,
      });
      expect(speakeasy.totp.verifyDelta).not.toHaveBeenCalledWith(
        expect.objectContaining({ token: '123456', secret: null }),
      );
    });

    it('refuses to hand out the secret again once 2FA is enabled', async () => {
      userService.findById.mockResolvedValue({
        ...activeUser,
        enable2FA: true,
        twoFASecret: 'ACTIVESECRET',
      });

      await expect(service.enable2FA(1)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(userService.updateSecretKey).not.toHaveBeenCalled();
    });
  });

  describe('disable2FA', () => {
    const twoFaUser = {
      ...activeUser,
      enable2FA: true,
      twoFASecret: 'ACTIVESECRET',
    };

    it('keeps 2FA on when the code is wrong', async () => {
      userService.findById.mockResolvedValue(twoFaUser);
      (speakeasy.totp.verifyDelta as jest.Mock).mockReturnValue(undefined);

      await expect(service.disable2FA(1, '000000')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(userService.disable2FA).not.toHaveBeenCalled();
    });

    it('turns 2FA off with a valid code', async () => {
      userService.findById.mockResolvedValue(twoFaUser);
      (speakeasy.totp.verifyDelta as jest.Mock).mockReturnValue({ delta: 0 });

      await service.disable2FA(1, '123456');

      expect(speakeasy.totp.verifyDelta).toHaveBeenCalledWith(
        expect.objectContaining({ secret: 'ACTIVESECRET', token: '123456' }),
      );
      expect(userService.disable2FA).toHaveBeenCalledWith(1);
    });
  });

  describe('refreshToken', () => {
    it('throws 401 when the token is unknown', async () => {
      refreshTokenRepository.findByTokenHash.mockResolvedValue(null);

      await expect(
        service.refreshToken('unknown-token'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(refreshTokenRepository.revokeAllForUser).not.toHaveBeenCalled();
    });

    it('revokes the whole family and throws 401 on reuse of an already-revoked token', async () => {
      const rawToken = 'stolen-token';
      refreshTokenRepository.findByTokenHash.mockResolvedValue({
        userId: activeUser.id,
        tokenHash: hash(rawToken),
        expiresAt: new Date(Date.now() + 1000 * 60),
        revokedAt: new Date(),
      });

      await expect(service.refreshToken(rawToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(refreshTokenRepository.revokeAllForUser).toHaveBeenCalledWith(
        activeUser.id,
      );
    });

    it('throws 401 when the token has expired', async () => {
      const rawToken = 'expired-token';
      refreshTokenRepository.findByTokenHash.mockResolvedValue({
        userId: activeUser.id,
        tokenHash: hash(rawToken),
        expiresAt: new Date(Date.now() - 1000 * 60),
        revokedAt: null,
      });

      await expect(service.refreshToken(rawToken)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(refreshTokenRepository.revokeAllForUser).not.toHaveBeenCalled();
    });

    it('rotates a valid token into a brand new access/refresh pair', async () => {
      const rawToken = 'valid-token';
      refreshTokenRepository.findByTokenHash.mockResolvedValue({
        userId: activeUser.id,
        tokenHash: hash(rawToken),
        expiresAt: new Date(Date.now() + 1000 * 60 * 60),
        revokedAt: null,
      });
      refreshTokenRepository.revokeIfActive.mockResolvedValue({ count: 1 });
      userService.findById.mockResolvedValue(activeUser);
      jwtService.sign.mockReturnValue('new-access-token');

      refreshTokenRepository.create.mockResolvedValue({});
      refreshTokenRepository.revoke.mockResolvedValue({});

      const result = await service.refreshToken(rawToken);

      expect(result.accessToken).toBe('new-access-token');
      expect(result.refreshToken).not.toBe(rawToken);
      expect(refreshTokenRepository.revoke).toHaveBeenCalledWith(
        hash(rawToken),
        hash(result.refreshToken),
      );
    });
  });

  describe('logout', () => {
    it('revokes the presented refresh token', async () => {
      const rawToken = 'active-token';
      refreshTokenRepository.findByTokenHash.mockResolvedValue({
        userId: activeUser.id,
        tokenHash: hash(rawToken),
        revokedAt: null,
      });
      refreshTokenRepository.revoke.mockResolvedValue({});

      await service.logout(rawToken);

      expect(refreshTokenRepository.revoke).toHaveBeenCalledWith(
        hash(rawToken),
      );
    });

    it('is idempotent when the token is unknown', async () => {
      refreshTokenRepository.findByTokenHash.mockResolvedValue(null);

      await expect(service.logout('unknown-token')).resolves.toBeUndefined();
      expect(refreshTokenRepository.revoke).not.toHaveBeenCalled();
    });

    it('is idempotent when the token is already revoked', async () => {
      const rawToken = 'already-revoked-token';
      refreshTokenRepository.findByTokenHash.mockResolvedValue({
        userId: activeUser.id,
        tokenHash: hash(rawToken),
        revokedAt: new Date(),
      });

      await expect(service.logout(rawToken)).resolves.toBeUndefined();
      expect(refreshTokenRepository.revoke).not.toHaveBeenCalled();
    });
  });

  describe('logoutAll', () => {
    it('revokes every refresh token of the user', async () => {
      refreshTokenRepository.revokeAllForUser.mockResolvedValue({ count: 3 });

      await expect(service.logoutAll(activeUser.id)).resolves.toEqual({
        revoked: 3,
      });
      expect(refreshTokenRepository.revokeAllForUser).toHaveBeenCalledWith(
        activeUser.id,
      );
    });
  });

  describe('deleteAccount', () => {
    const twoFaUser = { ...activeUser, enable2FA: true, twoFASecret: 'S3CR3T' };
    const lock = `gmail-sync:user:${activeUser.id}`;

    beforeEach(() => {
      schedulerLock.tryAcquire.mockResolvedValue('owner-1');
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      (speakeasy.totp.verifyDelta as jest.Mock).mockReturnValue({ delta: 0 });
    });

    const expectNothingDeleted = () => {
      expect(gmailOAuthService.disconnect).not.toHaveBeenCalled();
      expect(userService.deleteById).not.toHaveBeenCalled();
    };

    describe('with 2FA on', () => {
      beforeEach(() => userService.findById.mockResolvedValue(twoFaUser));

      it('deletes with a valid code, burning its step', async () => {
        await service.deleteAccount(activeUser.id, { token: '123456' });

        expect(userService.consumeTotpStep).toHaveBeenCalled();
        expect(userService.deleteById).toHaveBeenCalledWith(activeUser.id);
      });

      it.each([
        ['an invalid code', () => null, { token: '000000' }],
        ['only the password', () => ({ delta: 0 }), { password: 'right' }],
      ])('answers 401 with %s', async (_label, delta, dto) => {
        (speakeasy.totp.verifyDelta as jest.Mock).mockReturnValue(delta());

        await expect(
          service.deleteAccount(activeUser.id, dto),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expectNothingDeleted();
      });

      it('answers 401 with a code whose step was already used', async () => {
        userService.consumeTotpStep.mockResolvedValue(false);

        await expect(
          service.deleteAccount(activeUser.id, { token: '123456' }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expectNothingDeleted();
      });
    });

    describe('without 2FA', () => {
      beforeEach(() => userService.findById.mockResolvedValue(activeUser));

      it('deletes with the right password', async () => {
        await service.deleteAccount(activeUser.id, { password: 'right' });

        expect(bcrypt.compare).toHaveBeenCalledWith(
          'right',
          activeUser.password,
        );
        expect(userService.deleteById).toHaveBeenCalledWith(activeUser.id);
      });

      it('answers 401 with a wrong password', async () => {
        (bcrypt.compare as jest.Mock).mockResolvedValue(false);

        await expect(
          service.deleteAccount(activeUser.id, { password: 'wrong' }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expectNothingDeleted();
      });

      it('answers 401 without a password', async () => {
        await expect(
          service.deleteAccount(activeUser.id, {}),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expect(bcrypt.compare).not.toHaveBeenCalled();
        expectNothingDeleted();
      });
    });

    it('answers 400 when the account has neither password nor 2FA', async () => {
      userService.findById.mockResolvedValue({ ...activeUser, password: null });

      await expect(
        service.deleteAccount(activeUser.id, { password: 'anything' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(schedulerLock.release).toHaveBeenCalledWith(lock, 'owner-1');
      expectNothingDeleted();
    });

    it('releases the lease when re-authentication fails', async () => {
      userService.findById.mockResolvedValue(activeUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(
        service.deleteAccount(activeUser.id, { password: 'wrong' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(schedulerLock.release).toHaveBeenCalledWith(lock, 'owner-1');
    });

    describe('once verified', () => {
      beforeEach(() => userService.findById.mockResolvedValue(activeUser));
      const remove = () =>
        service.deleteAccount(activeUser.id, { password: 'right' });

      it('answers 409 when a Gmail sync holds the lease', async () => {
        schedulerLock.tryAcquire.mockResolvedValue(null);

        await expect(remove()).rejects.toBeInstanceOf(ConflictException);
        expect(schedulerLock.tryAcquire).toHaveBeenCalledWith(
          lock,
          expect.any(Number),
        );
        expect(schedulerLock.release).not.toHaveBeenCalled();
        expectNothingDeleted();
      });

      it('does not check (nor burn) the TOTP code when the lease is taken', async () => {
        userService.findById.mockResolvedValue(twoFaUser);
        schedulerLock.tryAcquire.mockResolvedValue(null);

        await expect(
          service.deleteAccount(activeUser.id, { token: '123456' }),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(userService.consumeTotpStep).not.toHaveBeenCalled();
        expect(bcrypt.compare).not.toHaveBeenCalled();
      });

      it('revokes Gmail before deleting, under the lease, then releases it', async () => {
        const order: string[] = [];
        gmailOAuthService.disconnect.mockImplementation(async () => {
          order.push('disconnect');
        });
        userService.deleteById.mockImplementation(async () => {
          order.push('delete');
        });
        schedulerLock.release.mockImplementation(async () => {
          order.push('release');
        });

        await remove();

        expect(order).toEqual(['disconnect', 'delete', 'release']);
        expect(schedulerLock.release).toHaveBeenCalledWith(lock, 'owner-1');
      });

      it('deletes nothing and releases the lease when Google does not confirm (503)', async () => {
        gmailOAuthService.disconnect.mockRejectedValue(
          new ServiceUnavailableException(),
        );

        await expect(remove()).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
        expect(userService.deleteById).not.toHaveBeenCalled();
        expect(schedulerLock.release).toHaveBeenCalledWith(lock, 'owner-1');
      });

      it('releases the lease when the delete fails', async () => {
        userService.deleteById.mockRejectedValue(new Error('db down'));

        await expect(remove()).rejects.toThrow('db down');
        expect(schedulerLock.release).toHaveBeenCalledWith(lock, 'owner-1');
      });
    });
  });
});

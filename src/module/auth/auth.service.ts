import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { UserService } from '../user/user.service';
import { JwtService } from '@nestjs/jwt';
import { LoginDTO } from '../user/dto/login.dto';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import * as speakeasy from 'speakeasy';
import { Enable2FAType, PayloadType, TOKEN_TYPE } from './types';
import {
  ActivateUserDto,
  DeleteAccountDto,
  ResendVerificationDto,
} from './dto';
import { User } from '@prisma/client';
import { AccessTokenResponse, RequiresTwoFactorResponse } from './interfaces';
import { RequestResetPasswordDto } from './dto/request-reset-password.dto';
import { MailService } from '../mail/mail.service';
import { v4 as uuid4 } from 'uuid';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { translate } from 'src/lib/i18n';
import { RefreshTokenRepository } from './repositories/refresh-token.repository';
import { SchedulerLockService } from '../scheduler-lock/scheduler-lock.service';
import { GmailOAuthService } from '../gmail/services/gmail-oauth.service';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_DAYS,
  RESET_PASSWORD_TTL_MS,
} from './auth.constants';

const PRE_AUTH_TOKEN_TTL = '5m';

/** Holds the user's Gmail sync lease while revoking + deleting. */
const DELETE_ACCOUNT_LOCK_TTL_MS = 2 * 60_000;

/** speakeasy's default TOTP period. */
const TOTP_STEP_SECONDS = 30;

/**
 * bcrypt hash (cost 10, same as real ones) compared against when the email
 * has no password to check, so an unknown email takes as long as a wrong
 * password and the two can't be told apart by timing.
 */
const DUMMY_PASSWORD_HASH =
  '$2b$10$zGBlx7lp6M9KiXQfKpEZrOqvdyeu4MiTXRm396.BtraJAMf0FSpcW';

@Injectable()
export class AuthService {
  #logger = new Logger(AuthService.name);

  constructor(
    private readonly userService: UserService,
    private readonly jwtService: JwtService,
    private readonly mailService: MailService,
    private readonly refreshTokenRepository: RefreshTokenRepository,
    private readonly schedulerLock: SchedulerLockService,
    private readonly gmailOAuthService: GmailOAuthService,
  ) {}

  async login(
    loginDTO: LoginDTO,
  ): Promise<AccessTokenResponse | RequiresTwoFactorResponse> {
    // Unknown email, password-less (Google) account and wrong password all
    // get the same answer after the same bcrypt work.
    const user = await this.userService.findOneByEmail(loginDTO.email);
    const passwordMatched = await bcrypt.compare(
      loginDTO.password,
      user?.password ?? DUMMY_PASSWORD_HASH,
    );

    if (!user?.password || !passwordMatched) {
      throw new UnauthorizedException(
        translate('exception.invalidCredentials'),
      );
    }

    if (!user.isActive) {
      throw new ForbiddenException(translate('exception.inactiveUser'));
    }

    if (user.enable2FA && user.twoFASecret) {
      const preAuthToken = this.jwtService.sign(
        { email: user.email, userId: user.id, typ: TOKEN_TYPE.PreAuth },
        { expiresIn: PRE_AUTH_TOKEN_TTL },
      );

      return {
        requires2FA: true,
        preAuthToken,
        message: `${translate('exception.otpRequired')}`,
      };
    }

    return this.buildAccessTokenResponse(user);
  }

  async verifyLoginTwoFactor(
    preAuthToken: string,
    token: string,
  ): Promise<AccessTokenResponse> {
    let payload: PayloadType;
    try {
      payload = this.jwtService.verify<PayloadType>(preAuthToken);
    } catch {
      throw new UnauthorizedException(
        translate('exception.errorVerifyingToken'),
      );
    }

    if (payload.typ !== TOKEN_TYPE.PreAuth) {
      throw new UnauthorizedException(
        translate('exception.errorVerifyingToken'),
      );
    }

    const user = await this.userService.findById(payload.userId);

    if (!(await this.acceptTotp(user, token))) {
      throw new UnauthorizedException(
        translate('exception.errorVerifyingToken'),
      );
    }

    return this.buildAccessTokenResponse(user);
  }

  /**
   * Exchanges a valid, unrevoked refresh token for a brand new access + refresh
   * token pair, revoking the presented one in the process (rotation).
   *
   * Reuse detection: a refresh token that is already `revokedAt != null` being
   * presented again indicates a stolen/replayed token (a legitimate client always
   * moves forward to the latest one) — the whole token family for that user is
   * revoked as a security backstop before responding 401.
   */
  async refreshToken(rawRefreshToken: string): Promise<AccessTokenResponse> {
    const tokenHash = this.hashToken(rawRefreshToken);

    // Revoke first, atomically: two parallel rotations of the same token
    // can't both pass a read-then-write check and mint two sessions.
    const { count } = await this.refreshTokenRepository.revokeIfActive(
      tokenHash,
      new Date(),
    );

    const storedToken =
      await this.refreshTokenRepository.findByTokenHash(tokenHash);

    if (!storedToken) {
      throw new UnauthorizedException(
        translate('exception.invalidRefreshToken'),
      );
    }

    if (count === 0) {
      // Already revoked = reuse/theft; otherwise it simply expired.
      if (storedToken.revokedAt) {
        await this.refreshTokenRepository.revokeAllForUser(storedToken.userId);
      }
      throw new UnauthorizedException(
        translate('exception.invalidRefreshToken'),
      );
    }

    const user = await this.userService.findById(storedToken.userId);
    const response = await this.buildAccessTokenResponse(user);

    await this.refreshTokenRepository.revoke(
      tokenHash,
      this.hashToken(response.refreshToken),
    );

    return response;
  }

  /**
   * Revokes the given refresh token server-side so "sign out" actually invalidates
   * the session rather than just clearing client state. Idempotent: does nothing
   * (and never throws) if the token is unknown or already revoked.
   */
  async logout(rawRefreshToken: string): Promise<void> {
    const tokenHash = this.hashToken(rawRefreshToken);
    const storedToken =
      await this.refreshTokenRepository.findByTokenHash(tokenHash);

    if (!storedToken || storedToken.revokedAt) {
      return;
    }

    await this.refreshTokenRepository.revoke(tokenHash);
  }

  /** "Cerrar sesión en todos los dispositivos": revokes every refresh token
   * of the user, so no device can renew its session. Access tokens already
   * issued stay valid until they expire (15 min); they are stateless. */
  async logoutAll(userId: number): Promise<{ revoked: number }> {
    const { count } =
      await this.refreshTokenRepository.revokeAllForUser(userId);
    return { revoked: count };
  }

  /**
   * Re-authenticates, revokes Gmail at Google and deletes the user; every
   * other row goes with it through the FK cascades (ADR 0004). Under the
   * user's Gmail sync lease, so a sync in flight can't race the revoke.
   * If Google doesn't confirm the revoke, `disconnect` throws 503 and
   * nothing is deleted.
   */
  async deleteAccount(userId: number, dto: DeleteAccountDto): Promise<void> {
    // Lease first: a 409 must not burn the user's TOTP code.
    const lock = `gmail-sync:user:${userId}`;
    const owner = await this.schedulerLock.tryAcquire(
      lock,
      DELETE_ACCOUNT_LOCK_TTL_MS,
    );
    if (!owner) {
      throw new ConflictException(translate('exception.syncInProgress'));
    }
    try {
      const user = await this.userService.findById(userId);
      await this.verifyForDeletion(user, dto);
      await this.gmailOAuthService.disconnect(userId);
      await this.userService.deleteById(userId);
    } finally {
      await this.schedulerLock.release(lock, owner);
    }
    this.#logger.log(`Account deleted userId=${userId}`);
  }

  /** With 2FA on, only the TOTP code counts: password alone isn't enough. */
  private async verifyForDeletion(
    user: User,
    { password, token }: DeleteAccountDto,
  ): Promise<void> {
    let verified: boolean;
    if (user.enable2FA && user.twoFASecret) {
      verified = token !== undefined && (await this.acceptTotp(user, token));
    } else if (user.password) {
      verified =
        password !== undefined &&
        (await bcrypt.compare(password, user.password));
    } else {
      throw new BadRequestException(
        translate('exception.passwordRequiredToDelete'),
      );
    }
    if (!verified) {
      throw new UnauthorizedException(
        translate('exception.invalidCredentials'),
      );
    }
  }

  private async buildAccessTokenResponse(
    user: User,
  ): Promise<AccessTokenResponse> {
    const payload: PayloadType = {
      email: user.email,
      userId: user.id,
      typ: TOKEN_TYPE.Access,
    };
    const refreshToken = await this.issueRefreshToken(user.id);

    return {
      accessToken: this.jwtService.sign(payload),
      accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS,
      refreshToken,
      user: {
        id: user.id,
        name: `${user.firstName} ${user.lastName}`,
        email: user.email,
        username: user.username,
      },
    };
  }

  private async issueRefreshToken(userId: number): Promise<string> {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(
      Date.now() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
    );

    await this.refreshTokenRepository.create(
      userId,
      this.hashToken(rawToken),
      expiresAt,
    );

    return rawToken;
  }

  private hashToken(rawToken: string): string {
    return crypto.createHash('sha256').update(rawToken).digest('hex');
  }

  async enable2FA(userId: number): Promise<Enable2FAType> {
    const user = await this.userService.findById(userId);
    // Never hand the secret out again once it is active: an access token
    // alone must not be enough to clone the user's authenticator.
    if (user.enable2FA) {
      throw new ConflictException(
        translate('exception.twoFactorAlreadyEnabled'),
      );
    }

    // Pending until validate2FAToken confirms a code — see
    // UserService.updateSecretKey.
    const secret = speakeasy.generateSecret();
    user.twoFASecret = secret.base32;
    user.qr2FA = secret.otpauth_url;
    await this.userService.updateSecretKey(
      user.id,
      user.twoFASecret,
      user.qr2FA,
    );
    return { secret: user.twoFASecret, qr: secret.otpauth_url };
  }

  async validate2FAToken(
    userId: number,
    token: string,
  ): Promise<{ verified: boolean }> {
    try {
      const user = await this.userService.findById(userId);
      if (!user.twoFASecret) {
        return { verified: false };
      }

      const verified = await this.acceptTotp(user, token);

      // First correct code from the pending secret: this is what actually
      // turns 2FA on (enable2FA only stores the secret).
      if (verified && !user.enable2FA) {
        await this.userService.confirm2FA(userId);
      }

      return { verified };
    } catch {
      throw new UnauthorizedException(
        translate('exception.errorVerifyingToken'),
      );
    }
  }

  /** Requires a current TOTP code, so a stolen access token cannot turn 2FA off. */
  async disable2FA(userId: number, token: string) {
    const user = await this.userService.findById(userId);

    if (!user.enable2FA || !(await this.acceptTotp(user, token))) {
      throw new UnauthorizedException(
        translate('exception.errorVerifyingToken'),
      );
    }

    return await this.userService.disable2FA(userId);
  }

  /**
   * Checks `token` against the user's secret and burns its time step, so an
   * intercepted or shoulder-surfed code can't be replayed while it's still
   * within the validity window.
   */
  private async acceptTotp(user: User, token: string): Promise<boolean> {
    const step = this.matchTotpStep(user.twoFASecret, token);
    return step !== null && this.userService.consumeTotpStep(user.id, step);
  }

  /** The 30 s time step `token` belongs to (±1 for clock drift), or null. */
  private matchTotpStep(secret: string | null, token: string): number | null {
    if (!secret) return null;

    const match = speakeasy.totp.verifyDelta({
      secret,
      token,
      encoding: 'base32',
      window: 1,
    });
    if (!match) return null;

    return Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS) + match.delta;
  }

  async activateUser(activateUserDto: ActivateUserDto) {
    const { code, id } = activateUserDto;
    const user: User = await this.userService.findOneByIdActivationToken(
      +id,
      code,
    );
    if (!user) {
      throw new UnprocessableEntityException('This action can not be done');
    }
    if (!user.isActive) await this.userService.activateUser(user.id);
  }

  async requestResetPassword(requestResetPassword: RequestResetPasswordDto) {
    const { email } = requestResetPassword;
    const user = await this.userService.findOneByEmail(email);
    // Unknown email → same silent success as a known one, so this endpoint
    // can't be used to probe which emails have an account.
    if (!user) return;

    // Only the hash is stored: a DB leak must not hand out working links.
    const resetPasswordToken = uuid4();
    await this.userService.updateResetPasswordToken(
      user.id,
      this.hashToken(resetPasswordToken),
      new Date(Date.now() + RESET_PASSWORD_TTL_MS),
    );
    // Not awaited: waiting on SMTP made known emails answer measurably
    // slower than unknown ones. A failed send is only logged; the user can
    // simply ask again.
    this.mailService
      .sendResetPassword(user, resetPasswordToken)
      .catch((error) =>
        this.#logger.error('Failed to send reset-password email', error),
      );
  }

  async resendVerification({ email }: ResendVerificationDto) {
    const user = await this.userService.findOneByEmail(email);
    // Generic response whether the email is unknown, already active, or just
    // got a fresh link — never reveal which.
    if (user && !user.isActive) {
      // Reuse the existing token rather than rotating it: rotating made every
      // earlier email's link "invalid" (and left no valid link at all if this
      // send then failed). The token doesn't expire, so rotation bought nothing.
      const updated = user.activationToken
        ? user
        : await this.userService.updateActivationToken(user.id, uuid4());
      try {
        await this.mailService.sendVerificationUsers(updated);
      } catch (error) {
        this.#logger.error('Failed to resend verification email', error);
        throw new UnprocessableEntityException('This action can not be done');
      }
    }
    return {
      message: 'If the account exists and is pending, we sent a new link.',
    };
  }

  async resetPassword(resetPasswordDto: ResetPasswordDto) {
    const { resetPasswordToken, password } = resetPasswordDto;
    const newPassword = await bcrypt.hash(password, 10);
    // Unknown, expired and already-used links all get the same answer.
    const result = await this.userService.resetPasswordWithToken(
      this.hashToken(resetPasswordToken),
      newPassword,
      new Date(),
    );
    if (!result) {
      throw new UnprocessableEntityException('This action can not be done');
    }

    // Whoever forced a reset may be locking out an attacker: kill every
    // existing session so a stolen refresh token stops working too.
    await this.refreshTokenRepository.revokeAllForUser(result.userId);

    return {
      message: `${translate('exception.passwordUpdatedSuccess')}`,
    };
  }
}

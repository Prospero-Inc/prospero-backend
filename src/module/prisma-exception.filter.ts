import {
  ArgumentsHost,
  Catch,
  ConflictException,
  ExceptionFilter,
  HttpException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { translate } from 'src/lib/i18n/translate';

/**
 * Prisma errors nobody handled explicitly: a missing row (P2025) is a 404,
 * a unique violation (P2002) a 409, anything else a logged 500. Only
 * catches Prisma's known errors, so the HttpExceptions services throw
 * (their own 404/409 bodies) and the i18n validation filter are untouched.
 */
@Catch(Prisma.PrismaClientKnownRequestError)
export class PrismaExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(PrismaExceptionFilter.name);

  catch(error: Prisma.PrismaClientKnownRequestError, host: ArgumentsHost) {
    const exception = this.toHttpException(error);
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(exception.getStatus())
      .json(exception.getResponse());
  }

  private toHttpException(
    error: Prisma.PrismaClientKnownRequestError,
  ): HttpException {
    // `|| undefined`: outside a request translate() returns '', fall back
    // to Nest's default message.
    switch (error.code) {
      case 'P2025':
        return new NotFoundException(
          translate('exception.notFound') || undefined,
        );
      case 'P2002':
        return new ConflictException(
          translate('exception.conflict') || undefined,
        );
      case 'P2003':
        // A write whose user was deleted while its access token is still
        // alive (up to 15 min): the session is gone, not a server error.
        if (String(error.meta?.field_name ?? '').includes('user_id')) {
          // Constraint name only: no ids or request data in the log.
          this.logger.warn(
            `P2003 on ${String(error.meta?.field_name)} mapped to 401 (user probably deleted)`,
          );
          return new UnauthorizedException(
            translate('exception.unauthorized') || undefined,
          );
        }
        return this.unexpected(error);
      default:
        return this.unexpected(error);
    }
  }

  private unexpected(
    error: Prisma.PrismaClientKnownRequestError,
  ): HttpException {
    this.logger.error(
      `Unhandled Prisma error ${error.code}: ${error.message}`,
      error.stack,
    );
    return new InternalServerErrorException(
      translate('exception.internalError') || undefined,
    );
  }
}

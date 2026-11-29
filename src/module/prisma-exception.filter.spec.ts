import { ArgumentsHost, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaExceptionFilter } from './prisma-exception.filter';

const prismaError = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError(`Prisma ${code}`, {
    code,
    clientVersion: 'test',
    meta,
  });

describe('PrismaExceptionFilter', () => {
  let status: jest.Mock;
  let json: jest.Mock;
  let host: ArgumentsHost;

  beforeEach(() => {
    json = jest.fn();
    status = jest.fn().mockReturnValue({ json });
    host = {
      switchToHttp: () => ({ getResponse: () => ({ status }) }),
    } as unknown as ArgumentsHost;
  });

  it.each([
    ['P2025', 404],
    ['P2002', 409],
    ['P2003', 500],
  ])('maps %s to %i', (code, expected) => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    new PrismaExceptionFilter().catch(prismaError(code), host);

    expect(status).toHaveBeenCalledWith(expected);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: expected }),
    );
  });

  it('maps a P2003 on a user_id FK (user deleted, token still alive) to 401', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    new PrismaExceptionFilter().catch(
      prismaError('P2003', { field_name: 'transactions_user_id_fkey (index)' }),
      host,
    );

    expect(status).toHaveBeenCalledWith(401);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('transactions_user_id_fkey'),
    );
  });

  it('keeps a P2003 on any other FK as a 500', () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    new PrismaExceptionFilter().catch(
      prismaError('P2003', {
        field_name: 'transactions_fixed_expense_id_fkey',
      }),
      host,
    );

    expect(status).toHaveBeenCalledWith(500);
  });

  it('logs the unexpected ones, without leaking Prisma details to the client', () => {
    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    new PrismaExceptionFilter().catch(prismaError('P2003'), host);

    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('P2003');
  });
});

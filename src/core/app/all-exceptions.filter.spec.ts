import { BadRequestException, HttpException } from '@nestjs/common';

import { AllExceptionsFilter, loggableDetail } from './all-exceptions.filter';

function makeHost() {
  const request = {};
  const response = {};
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as any;
}

describe('AllExceptionsFilter', () => {
  let httpAdapter: any;
  let httpAdapterHost: any;
  let filter: AllExceptionsFilter;

  beforeEach(() => {
    httpAdapter = {
      getRequestMethod: jest.fn().mockReturnValue('GET'),
      getRequestUrl: jest.fn().mockReturnValue('/api/thing'),
      reply: jest.fn(),
    };
    httpAdapterHost = { httpAdapter };
    filter = new AllExceptionsFilter(httpAdapterHost);
  });

  it('replies with the exception status and body for HttpExceptions', () => {
    const exception = new BadRequestException('bad input');
    const host = makeHost();

    filter.catch(exception, host);

    expect(httpAdapter.reply).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        statusCode: 400,
        code: 'bad_request',
        message: 'bad input',
      }),
      400,
    );
  });

  it('replies with a generic 500 for unknown errors', () => {
    const exception = new Error('boom');
    const host = makeHost();

    filter.catch(exception, host);

    expect(httpAdapter.reply).toHaveBeenCalledWith(
      expect.anything(),
      {
        statusCode: 500,
        code: 'internal_error',
        message: 'Internal server error',
      },
      500,
    );
  });

  it('replies with a generic 500 for non-Error throwables', () => {
    const host = makeHost();

    filter.catch('not an error', host);

    expect(httpAdapter.reply).toHaveBeenCalledWith(
      expect.anything(),
      {
        statusCode: 500,
        code: 'internal_error',
        message: 'Internal server error',
      },
      500,
    );
  });

  it('maps Prisma unique violations to 409', () => {
    const exception = Object.assign(new Error('dup'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2002',
    });

    filter.catch(exception, makeHost());

    expect(httpAdapter.reply).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ statusCode: 409, code: 'conflict' }),
      409,
    );
  });

  it('maps Prisma record-not-found to 404', () => {
    const exception = Object.assign(new Error('missing'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2025',
    });

    filter.catch(exception, makeHost());

    expect(httpAdapter.reply).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ statusCode: 404, code: 'not_found' }),
      404,
    );
  });

  it('keeps the status of Fastify client errors', () => {
    const exception = Object.assign(new Error('not multipart'), {
      statusCode: 406,
      code: 'FST_INVALID_MULTIPART_CONTENT_TYPE',
    });

    filter.catch(exception, makeHost());

    expect(httpAdapter.reply).toHaveBeenCalledWith(
      expect.anything(),
      {
        statusCode: 406,
        code: 'fst_invalid_multipart_content_type',
        message: 'not multipart',
      },
      406,
    );
  });

  it('preserves a machine-readable code from the exception body', () => {
    const exception = new HttpException(
      { code: 'invalid_credentials', message: 'nope' },
      401,
    );

    filter.catch(exception, makeHost());

    expect(httpAdapter.reply).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ code: 'invalid_credentials', statusCode: 401 }),
      401,
    );
  });

  it('adds the request id as traceId', () => {
    const host = makeHost();
    host.switchToHttp().getRequest().id = 'req-1';

    filter.catch(new BadRequestException('x'), host);

    expect(httpAdapter.reply).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ traceId: 'req-1' }),
      400,
    );
  });
});

describe('AllExceptionsFilter 5xx logging', () => {
  it('never logs the query string of the failing request', () => {
    const httpAdapter = {
      getRequestMethod: jest.fn().mockReturnValue('GET'),
      getRequestUrl: jest
        .fn()
        .mockReturnValue('/auth/login/confirm?challengeId=x&token=SECRET'),
      reply: jest.fn(),
    };
    const filter = new AllExceptionsFilter({ httpAdapter } as any);
    const errorSpy = jest
      .spyOn((filter as any).logger, 'error')
      .mockImplementation(() => undefined);

    filter.catch(new Error('boom'), makeHost());

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const [message] = errorSpy.mock.calls[0];
    expect(message).toBe('GET /auth/login/confirm -> 500');
    expect(String(message)).not.toContain('SECRET');
  });

  it('logs only the class and code of Prisma errors (their messages embed query arguments)', () => {
    const httpAdapter = {
      getRequestMethod: jest.fn().mockReturnValue('POST'),
      getRequestUrl: jest.fn().mockReturnValue('/auth/register'),
      reply: jest.fn(),
    };
    const filter = new AllExceptionsFilter({ httpAdapter } as any);
    const errorSpy = jest
      .spyOn((filter as any).logger, 'error')
      .mockImplementation(() => undefined);
    const prismaError = Object.assign(
      new Error(
        'Invalid invocation: email: "victim@example.com" hash: $argon2id',
      ),
      { name: 'PrismaClientValidationError' },
    );

    filter.catch(prismaError, makeHost());

    const detail = String(errorSpy.mock.calls[0][1]);
    expect(detail).toBe('PrismaClientValidationError');
    expect(detail).not.toContain('victim');
  });

  it('still logs the stack of ordinary errors', () => {
    expect(loggableDetail(new Error('boom'))).toContain('boom');
    expect(loggableDetail('text')).toBe('text');
  });
});

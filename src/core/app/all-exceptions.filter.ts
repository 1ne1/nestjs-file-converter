import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { stripQuery } from '@/core/http/safe-url';

export interface ErrorBody {
  statusCode: number;
  code: string;
  message: string | string[];
  traceId?: string;
  [extra: string]: unknown;
}

const PRISMA_ERROR_MAP: Record<string, { status: number; code: string }> = {
  P2002: { status: HttpStatus.CONFLICT, code: 'conflict' },
  P2003: { status: HttpStatus.CONFLICT, code: 'conflict' },
  P2025: { status: HttpStatus.NOT_FOUND, code: 'not_found' },
};

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('UnhandledException');

  constructor(private readonly httpAdapterHost: HttpAdapterHost) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const { httpAdapter } = this.httpAdapterHost;
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Record<string, unknown>>();
    const response = ctx.getResponse<Record<string, unknown>>();

    const { status, body } = this.normalize(exception);

    const traceId = request?.id;
    if (typeof traceId === 'string' || typeof traceId === 'number') {
      body.traceId = String(traceId);
    }

    if (status >= 500) {
      this.logger.error(
        `${httpAdapter.getRequestMethod(request)} ${stripQuery(httpAdapter.getRequestUrl(request))} -> ${status}`,
        loggableDetail(exception),
      );
    }

    httpAdapter.reply(response, body, status);
  }

  private normalize(exception: unknown): { status: number; body: ErrorBody } {
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const raw = exception.getResponse();
      const base: Record<string, unknown> =
        typeof raw === 'string' ? { message: raw } : { ...raw };

      return {
        status,
        body: {
          ...base,
          statusCode: status,
          code: typeof base.code === 'string' ? base.code : defaultCode(status),
          message:
            (base.message as string | string[]) ?? defaultMessage(status),
        },
      };
    }

    const prisma = prismaError(exception);
    if (prisma) {
      return {
        status: prisma.status,
        body: {
          statusCode: prisma.status,
          code: prisma.code,
          message: defaultMessage(prisma.status),
        },
      };
    }

    const framework = frameworkError(exception);
    if (framework) {
      return {
        status: framework.status,
        body: {
          statusCode: framework.status,
          code: framework.code,
          message: framework.message,
        },
      };
    }

    const status = HttpStatus.INTERNAL_SERVER_ERROR;
    return {
      status,
      body: {
        statusCode: status,
        code: 'internal_error',
        message: 'Internal server error',
      },
    };
  }
}

function defaultCode(status: number): string {
  return (HttpStatus[status] ?? 'error').toLowerCase();
}

function defaultMessage(status: number): string {
  return (HttpStatus[status] ?? 'Error')
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/^./, (c) => c.toUpperCase());
}

function prismaError(
  exception: unknown,
): { status: number; code: string } | undefined {
  if (
    typeof exception === 'object' &&
    exception !== null &&
    (exception as { name?: string }).name === 'PrismaClientKnownRequestError'
  ) {
    return PRISMA_ERROR_MAP[(exception as { code?: string }).code ?? ''];
  }
  return undefined;
}

/** Fastify/plugin errors carry a 4xx `statusCode` (e.g. invalid multipart). */
function frameworkError(
  exception: unknown,
): { status: number; code: string; message: string } | undefined {
  if (typeof exception !== 'object' || exception === null) return undefined;

  const { statusCode, code, message } = exception as {
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
  };

  if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
    return {
      status: statusCode,
      code:
        typeof code === 'string' ? code.toLowerCase() : defaultCode(statusCode),
      message:
        typeof message === 'string' ? message : defaultMessage(statusCode),
    };
  }
  return undefined;
}

/**
 * Prisma error messages (and so their stacks) embed the query arguments, which
 * hold emails, hashes and tokens. Log only the error class and code for them.
 */
export function loggableDetail(exception: unknown): string {
  if (exception instanceof Error) {
    if (exception.name.startsWith('PrismaClient')) {
      const code = (exception as { code?: unknown }).code;
      return `${exception.name}${typeof code === 'string' ? ` ${code}` : ''}`;
    }
    return exception.stack ?? exception.message;
  }
  return String(exception);
}

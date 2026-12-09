import { trace } from '@opentelemetry/api';

import { stripQuery } from '@/core/http/safe-url';

interface LoggedRequest {
  id?: unknown;
  method?: string;
  url?: string;
  headers?: Record<string, unknown>;
  remoteAddress?: string;
  remotePort?: number;
  socket?: { remoteAddress?: string; remotePort?: number };
}

/**
 * Request line for the access log. The URL is logged without its query string
 * (magic-link tokens travel there) and the Referer header, which echoes the
 * previous page's URL, gets the same treatment.
 */
export function serializeRequest(req: LoggedRequest) {
  const headers = { ...req.headers };
  if (typeof headers.referer === 'string') {
    headers.referer = stripQuery(headers.referer);
  }
  return {
    id: req.id,
    method: req.method,
    url: stripQuery(req.url),
    headers,
    remoteAddress: req.remoteAddress ?? req.socket?.remoteAddress,
    remotePort: req.remotePort ?? req.socket?.remotePort,
  };
}

export function buildPinoHttpOptions(level: string) {
  return {
    level,
    mixin() {
      const ctx = trace.getActiveSpan()?.spanContext();
      return ctx ? { trace_id: ctx.traceId, span_id: ctx.spanId } : {};
    },
    serializers: { req: serializeRequest },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        'req.body.password',
        'req.body.code',
        'req.body.token',
      ],
      censor: '[Redacted]',
    },
    autoLogging: {
      ignore: (req: { url?: string }) => stripQuery(req.url) === '/health',
    },
    customLogLevel: (
      _req: unknown,
      res: { statusCode: number },
      err?: Error,
    ) => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
  };
}

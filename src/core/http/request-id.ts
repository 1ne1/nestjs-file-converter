import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;
const TRACEPARENT = /^[\da-f]{2}-([\da-f]{32})-[\da-f]{16}-[\da-f]{2}$/i;

/**
 * Request id used in logs and the error body's `traceId`: an upstream
 * `X-Request-Id`, else the W3C trace id of the incoming `traceparent` (so the
 * id matches the distributed trace), else a fresh UUID.
 */
export function generateRequestId(req: IncomingMessage): string {
  const header = req.headers['x-request-id'];
  const supplied = Array.isArray(header) ? header[0] : header;
  if (supplied && SAFE_ID.test(supplied)) return supplied;

  const parent = req.headers['traceparent'];
  const match = TRACEPARENT.exec(
    Array.isArray(parent) ? parent[0] : (parent ?? ''),
  );
  return match ? match[1] : randomUUID();
}

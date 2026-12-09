import { FastifyAdapter } from '@nestjs/platform-fastify';

import { generateRequestId } from './request-id';
import { parseTrustProxy } from './trust-proxy';

/** The Fastify adapter main.ts and the e2e harness both boot with. */
export function createFastifyAdapter(
  env: NodeJS.ProcessEnv = process.env,
): FastifyAdapter {
  return new FastifyAdapter({
    trustProxy: parseTrustProxy(env.TRUST_PROXY, {
      production: env.NODE_ENV === 'production',
    }),
    genReqId: generateRequestId,
  });
}

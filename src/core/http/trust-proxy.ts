/**
 * Parses TRUST_PROXY into the value Fastify's `trustProxy` option expects:
 * "true"/"false", a hop count ("1"), or a comma-separated CIDR/IP list.
 * Behind a load balancer set it, or every client appears as the proxy's IP
 * and per-IP throttling collapses into one shared bucket.
 */
export function parseTrustProxy(
  raw: string | undefined,
): boolean | number | string[] {
  const value = (raw ?? '').trim();
  if (value === '' || value === 'false') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

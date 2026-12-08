/**
 * Parses TRUST_PROXY into the value Fastify's `trustProxy` option expects:
 * "false", a hop count ("1"), or a comma-separated CIDR/IP list.
 *
 * Fastify takes the client address from X-Forwarded-For, counting `hops`
 * entries from the right. The hop count MUST equal the number of proxies in
 * front of the app: a smaller number makes throttling key on a proxy address
 * (one shared bucket), a larger number lets clients pick their own address by
 * sending their own X-Forwarded-For. Unset/false trusts no proxy at all.
 *
 * `true` trusts every hop, so any client can spoof its address and escape
 * per-IP throttling; it is refused in production.
 */
export function parseTrustProxy(
  raw: string | undefined,
  options: { production?: boolean } = {},
): boolean | number | string[] {
  const value = (raw ?? '').trim();
  if (value === '' || value === 'false') return false;
  if (value === 'true') {
    if (options.production) {
      throw new Error(
        'TRUST_PROXY=true is not allowed in production: it trusts every X-Forwarded-For entry, so clients can spoof their IP. Set the exact number of proxies in front of the app (e.g. 1) or their IPs/CIDRs.',
      );
    }
    return true;
  }
  if (/^\d+$/.test(value)) return Number(value);
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** True when an incoming request carries a forwarded-for header. */
export function hasForwardedFor(
  headers: Record<string, string | string[] | undefined>,
): boolean {
  const value = headers['x-forwarded-for'];
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

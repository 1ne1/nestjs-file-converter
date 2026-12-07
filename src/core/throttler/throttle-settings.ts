/**
 * Limits for `@Throttle(SENSITIVE_THROTTLE)`. Decorators are evaluated at
 * import time, before ConfigService exists, so they read these values lazily
 * (limit/ttl resolvers) and ThrottlerModule fills them in from validated
 * configuration at startup instead of reading process.env directly.
 */
const settings = { sensitiveLimit: 5, sensitiveTtlMs: 60_000 };

export function configureThrottleSettings(next: {
  sensitiveLimit: number;
  sensitiveTtlMs: number;
}): void {
  settings.sensitiveLimit = next.sensitiveLimit;
  settings.sensitiveTtlMs = next.sensitiveTtlMs;
}

export function getThrottleSettings(): Readonly<typeof settings> {
  return settings;
}

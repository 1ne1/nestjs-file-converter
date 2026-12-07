import { getThrottleSettings } from './throttle-settings';

export const SENSITIVE_THROTTLE = {
  default: {
    limit: () => getThrottleSettings().sensitiveLimit,
    ttl: () => getThrottleSettings().sensitiveTtlMs,
  },
};

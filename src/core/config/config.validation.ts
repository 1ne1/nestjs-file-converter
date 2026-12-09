import { z } from 'zod';

const booleanEnv = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((value) =>
      value === undefined ? defaultValue : value === 'true',
    );

/**
 * A positive integer, or the default when the variable is unset. An empty or
 * non-numeric value is an error rather than 0/NaN: THROTTLE_GLOBAL_LIMIT=abc
 * used to disable throttling, and an empty RBAC_POLICY_MAX_STALE_SECONDS made
 * every guarded route answer 503.
 */
const numberEnv = (defaultValue: number, minimum = 1) =>
  z.coerce.number().int().min(minimum).default(defaultValue);

export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535),
    // Listen address; loopback unless set (the Docker image sets 0.0.0.0).
    HOST: z.string().min(1).default('127.0.0.1'),
    NODE_ENV: z.enum(['development', 'production']),

    COOKIE_SECRET: z.string().min(32),

    HEALTH_CHECK_ENABLED: booleanEnv(false),

    THROTTLE_GLOBAL_TTL: numberEnv(10000),
    THROTTLE_GLOBAL_LIMIT: numberEnv(10),
    SENSITIVE_THROTTLE_LIMIT: numberEnv(5),
    SENSITIVE_THROTTLE_TTL_MS: numberEnv(60_000),
    // Hop count, "true", or comma-separated proxy IPs/CIDRs; see parseTrustProxy.
    TRUST_PROXY: z.string().optional(),
    // OpenTelemetry (read straight from process.env in telemetry/tracing.ts, the
    // exporter endpoint via the standard OTEL_EXPORTER_OTLP_ENDPOINT).
    OTEL_ENABLED: booleanEnv(false),
    OTEL_SERVICE_NAME: z.string().optional(),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    // Shared throttler counters; omit for per-instance in-memory counters.
    REDIS_URL: z.url().optional(),

    CORS_ALLOWED_ORIGINS: z
      .string()
      .min(1)
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      ),

    DATABASE_URL: z.url(),

    STORAGE_ENDPOINT: z.url(),
    STORAGE_REGION: z.string().min(1),
    STORAGE_BUCKET: z.string().min(1),
    STORAGE_ACCESS_KEY_ID: z.string().min(1),
    STORAGE_SECRET_ACCESS_KEY: z.string().min(1),
    STORAGE_FORCE_PATH_STYLE: booleanEnv(true),
    // Without these a stalled store hangs a request or a worker forever.
    STORAGE_REQUEST_TIMEOUT_MS: numberEnv(30_000),
    STORAGE_CONNECT_TIMEOUT_MS: numberEnv(5_000),

    JWT_ACCESS_SECRET: z.string().min(32),
    JWT_REFRESH_SECRET: z.string().min(32),
    JWT_ISSUER: z
      .string()
      .min(1)
      .optional()
      .transform((value) => value ?? 'mnt-api'),
    JWT_AUDIENCE: z
      .string()
      .min(1)
      .optional()
      .transform((value) => value ?? 'mnt-clients'),

    SMTP_HOST: z.string().min(1),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535),
    SMTP_SECURE: booleanEnv(false),
    SMTP_USER: z.string().optional(),
    SMTP_PASSWORD: z.string().optional(),
    SMTP_FROM: z.email(),
    // Covers connect, greeting and each socket silence (nodemailer defaults are 2-10 minutes).
    SMTP_TIMEOUT_MS: numberEnv(10_000),

    APP_BASE_URL: z.url(),
    REGISTRATION_EMAIL_CONFIRMATION_ENABLED: booleanEnv(false),
    REGISTRATION_CONFIRMATION_METHOD: z
      .enum(['OTP', 'MAGIC_LINK'])
      .optional()
      .transform((value) => value ?? 'OTP'),
    LOGIN_EMAIL_CONFIRMATION_ENABLED: booleanEnv(false),
    LOGIN_CONFIRMATION_METHOD: z
      .enum(['OTP', 'MAGIC_LINK'])
      .optional()
      .transform((value) => value ?? 'OTP'),

    UPLOAD_MAX_BYTES: numberEnv(10 * 1024 * 1024),
    AVATAR_MAX_BYTES: numberEnv(5 * 1024 * 1024),
    CONVERT_TIMEOUT_SECONDS: numberEnv(30),
    // 0 = auto (min(4, cpus - 1), at least 1)
    CONVERT_POOL_SIZE: numberEnv(0, 0),
    CONVERT_QUEUE_LIMIT: numberEnv(32),
    // Raster (PNG/JPEG) conversions running at once; each holds a decoded image.
    IMAGE_CONVERT_CONCURRENCY: numberEnv(4),
    CONVERT_WORKER_MAX_MEMORY_MB: numberEnv(256),
    CONVERT_MAX_SIZE_CSV_BYTES: numberEnv(5 * 1024 * 1024),
    CONVERT_MAX_SIZE_JSON_BYTES: numberEnv(5 * 1024 * 1024),
    CONVERT_MAX_SIZE_XML_BYTES: numberEnv(5 * 1024 * 1024),
    CONVERT_MAX_SIZE_YAML_BYTES: numberEnv(5 * 1024 * 1024),

    IMAGE_MAX_SIZE_PNG_BYTES: numberEnv(5 * 1024 * 1024),
    IMAGE_MAX_SIZE_JPEG_BYTES: numberEnv(5 * 1024 * 1024),
    IMAGE_MAX_SIZE_SVG_BYTES: numberEnv(2 * 1024 * 1024),
    IMAGE_MAX_RASTER_WIDTH: numberEnv(4096),
    IMAGE_MAX_RASTER_HEIGHT: numberEnv(4096),
    IMAGE_DEFAULT_RASTER_WIDTH: numberEnv(800),
    IMAGE_DEFAULT_RASTER_HEIGHT: numberEnv(600),

    HISTORY_RETENTION_DAYS: numberEnv(90),
    HISTORY_MAX_SAVED_BYTES: numberEnv(10 * 1024 * 1024),

    RBAC_POLICY_POLL_SECONDS: numberEnv(5),
    RBAC_POLICY_MAX_STALE_SECONDS: numberEnv(60),
  })
  .superRefine((config, ctx) => {
    if (
      config.RBAC_POLICY_POLL_SECONDS >= config.RBAC_POLICY_MAX_STALE_SECONDS
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['RBAC_POLICY_MAX_STALE_SECONDS'],
        message:
          'RBAC_POLICY_MAX_STALE_SECONDS must be greater than RBAC_POLICY_POLL_SECONDS, or the policy goes stale between two polls',
      });
    }
    if (
      config.NODE_ENV === 'production' &&
      config.TRUST_PROXY?.trim() === 'true'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['TRUST_PROXY'],
        message:
          'TRUST_PROXY=true is not allowed in production; set the exact proxy hop count or the proxy IPs/CIDRs',
      });
    }
  });

export function validateConfig(config: Record<string, unknown>) {
  return configSchema.parse(config);
}

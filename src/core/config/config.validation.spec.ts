import { validateConfig } from './config.validation';

const valid = {
  PORT: '3000',
  NODE_ENV: 'production',
  COOKIE_SECRET: 'c'.repeat(32),
  CORS_ALLOWED_ORIGINS: 'http://localhost:4200',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  STORAGE_ENDPOINT: 'http://localhost:9000',
  STORAGE_REGION: 'us-east-1',
  STORAGE_BUCKET: 'b',
  STORAGE_ACCESS_KEY_ID: 'k',
  STORAGE_SECRET_ACCESS_KEY: 's',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'r'.repeat(32),
  SMTP_HOST: 'localhost',
  SMTP_PORT: '25',
  SMTP_FROM: 'noreply@example.com',
  APP_BASE_URL: 'http://localhost:3000',
};

describe('validateConfig TRUST_PROXY', () => {
  it('rejects TRUST_PROXY=true in production', () => {
    expect(() => validateConfig({ ...valid, TRUST_PROXY: 'true' })).toThrow(
      /TRUST_PROXY/,
    );
  });

  it.each(['1', '10.0.0.0/8', undefined])(
    'accepts %p in production',
    (value) => {
      expect(() =>
        validateConfig({ ...valid, TRUST_PROXY: value }),
      ).not.toThrow();
    },
  );

  it('accepts true outside production', () => {
    expect(() =>
      validateConfig({
        ...valid,
        NODE_ENV: 'development',
        TRUST_PROXY: 'true',
      }),
    ).not.toThrow();
  });
});

describe('validateConfig numeric variables', () => {
  const numeric = [
    'THROTTLE_GLOBAL_LIMIT',
    'THROTTLE_GLOBAL_TTL',
    'SENSITIVE_THROTTLE_LIMIT',
    'CONVERT_TIMEOUT_SECONDS',
    'CONVERT_QUEUE_LIMIT',
    'IMAGE_MAX_RASTER_WIDTH',
    'HISTORY_RETENTION_DAYS',
    'RBAC_POLICY_POLL_SECONDS',
    'RBAC_POLICY_MAX_STALE_SECONDS',
  ];

  it.each(
    numeric.flatMap((key) => [
      [key, 'abc'],
      [key, ''],
      [key, '0'],
      [key, '-3'],
      [key, '1.5'],
    ]),
  )('rejects %s=%p', (key, value) => {
    expect(() => validateConfig({ ...valid, [key]: value })).toThrow(
      new RegExp(key),
    );
  });

  it('uses the defaults when unset and parses valid values as numbers', () => {
    const config = validateConfig({ ...valid, THROTTLE_GLOBAL_LIMIT: '25' });
    expect(config.THROTTLE_GLOBAL_LIMIT).toBe(25);
    expect(config.RBAC_POLICY_MAX_STALE_SECONDS).toBe(60);
  });

  it('allows 0 for CONVERT_POOL_SIZE (auto) but not a negative or garbage value', () => {
    expect(
      validateConfig({ ...valid, CONVERT_POOL_SIZE: '0' }).CONVERT_POOL_SIZE,
    ).toBe(0);
    expect(() =>
      validateConfig({ ...valid, CONVERT_POOL_SIZE: '-1' }),
    ).toThrow();
    expect(() =>
      validateConfig({ ...valid, CONVERT_POOL_SIZE: 'x' }),
    ).toThrow();
  });

  it('requires the stale limit to exceed the poll interval', () => {
    expect(() =>
      validateConfig({
        ...valid,
        RBAC_POLICY_POLL_SECONDS: '60',
        RBAC_POLICY_MAX_STALE_SECONDS: '60',
      }),
    ).toThrow(/greater than RBAC_POLICY_POLL_SECONDS/);
    expect(() =>
      validateConfig({
        ...valid,
        RBAC_POLICY_POLL_SECONDS: '10',
        RBAC_POLICY_MAX_STALE_SECONDS: '11',
      }),
    ).not.toThrow();
  });
});

describe('validateConfig secrets (#19)', () => {
  it.each(['COOKIE_SECRET', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'])(
    'rejects a %s shorter than 32 characters',
    (key) => {
      expect(() => validateConfig({ ...valid, [key]: 'x'.repeat(31) })).toThrow(
        new RegExp(key),
      );
    },
  );

  it.each(['COOKIE_SECRET', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'])(
    'accepts a %s of exactly 32 characters',
    (key) => {
      expect(() =>
        validateConfig({ ...valid, [key]: 'x'.repeat(32) }),
      ).not.toThrow();
    },
  );
});

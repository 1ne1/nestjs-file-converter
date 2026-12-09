import { ForbiddenException } from '@nestjs/common';

import { CsrfGuard } from './csrf.guard';

const guard = new CsrfGuard({
  get: (key: string) =>
    key === 'CORS_ALLOWED_ORIGINS'
      ? ['https://app.example.com']
      : 'https://api.example.com',
} as never);

function run(
  method: string,
  headers: Record<string, string> = {},
  cookies: Record<string, string> = {},
) {
  return guard.canActivate({
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ method, headers, cookies }) }),
  } as never);
}

describe('CsrfGuard', () => {
  it('ignores safe methods', () => {
    expect(
      run('GET', { origin: 'https://evil.example' }, { access_token: 'x' }),
    ).toBe(true);
  });

  it('allows unsafe requests from an allowed origin', () => {
    expect(
      run('POST', { origin: 'https://app.example.com' }, { access_token: 'x' }),
    ).toBe(true);
    expect(
      run(
        'DELETE',
        { origin: 'https://api.example.com' },
        { refresh_token: 'x' },
      ),
    ).toBe(true);
  });

  it('rejects unsafe requests from a foreign or null origin', () => {
    expect(() => run('POST', { origin: 'https://evil.example' })).toThrow(
      ForbiddenException,
    );
    expect(() => run('PATCH', { origin: 'null' })).toThrow(ForbiddenException);
  });

  it('falls back to the Referer origin when Origin is absent', () => {
    expect(
      run(
        'POST',
        { referer: 'https://app.example.com/page?x=1' },
        { access_token: 'x' },
      ),
    ).toBe(true);
    expect(() => run('POST', { referer: 'https://evil.example/p' })).toThrow(
      ForbiddenException,
    );
  });

  it('rejects credentialed requests that carry no Origin or Referer', () => {
    expect(() => run('POST', {}, { access_token: 'x' })).toThrow(
      ForbiddenException,
    );
  });

  it('lets cookie-less clients (curl, pre-login) through without an Origin', () => {
    expect(run('POST')).toBe(true);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    '%s is checked: a foreign origin is rejected, an allowed one passes',
    (method) => {
      expect(() =>
        run(method, { origin: 'https://evil.example' }, { access_token: 'x' }),
      ).toThrow(ForbiddenException);
      expect(
        run(
          method,
          { origin: 'https://app.example.com' },
          { access_token: 'x' },
        ),
      ).toBe(true);
    },
  );

  it.each(['access_token', 'refresh_token'])(
    'a lone %s cookie without Origin/Referer counts as credentials',
    (cookie) => {
      expect(() => run('DELETE', {}, { [cookie]: 'x' })).toThrow(
        ForbiddenException,
      );
      expect(() => run('PUT', {}, { [cookie]: 'x' })).toThrow(
        ForbiddenException,
      );
    },
  );

  it.each(['GET', 'HEAD', 'OPTIONS'])('%s is never checked', (method) => {
    expect(
      run(method, { origin: 'https://evil.example' }, { refresh_token: 'x' }),
    ).toBe(true);
  });
});

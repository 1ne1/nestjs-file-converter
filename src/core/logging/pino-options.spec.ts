import { buildPinoHttpOptions, serializeRequest } from './pino-options';

describe('serializeRequest', () => {
  it('drops the query string from url and referer', () => {
    const out = serializeRequest({
      id: 'r1',
      method: 'GET',
      url: '/auth/login/confirm?challengeId=x&token=SECRET',
      headers: { referer: 'http://h/p?token=SECRET', accept: '*/*' },
    });
    expect(JSON.stringify(out)).not.toContain('SECRET');
    expect(out.url).toBe('/auth/login/confirm');
    expect(out.headers.accept).toBe('*/*');
  });

  it('is installed as the req serializer', () => {
    expect(buildPinoHttpOptions('info').serializers.req).toBe(serializeRequest);
  });

  it('still skips /health probes that carry a query', () => {
    expect(
      buildPinoHttpOptions('info').autoLogging.ignore({ url: '/health?x=1' }),
    ).toBe(true);
  });
});

import { generateRequestId } from './request-id';

const req = (headers: Record<string, string>) => ({ headers }) as never;

describe('generateRequestId', () => {
  it('prefers a well-formed X-Request-Id', () => {
    expect(generateRequestId(req({ 'x-request-id': 'abc-12345678' }))).toBe(
      'abc-12345678',
    );
  });

  it('ignores a malformed X-Request-Id and uses the traceparent trace id', () => {
    const id = generateRequestId(
      req({
        'x-request-id': 'bad id\n',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      }),
    );
    expect(id).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
  });

  it('falls back to a fresh UUID', () => {
    expect(generateRequestId(req({}))).toMatch(/^[0-9a-f-]{36}$/);
  });
});

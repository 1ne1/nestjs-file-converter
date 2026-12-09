import { parseTrustProxy } from './trust-proxy';

describe('parseTrustProxy', () => {
  it.each([
    [undefined, false],
    ['', false],
    ['false', false],
    ['true', true],
    ['2', 2],
    ['10.0.0.0/8, 192.168.0.1', ['10.0.0.0/8', '192.168.0.1']],
  ])('parses %p', (raw, expected) => {
    expect(parseTrustProxy(raw)).toEqual(expected);
  });
});

describe('parseTrustProxy in production', () => {
  it('rejects TRUST_PROXY=true', () => {
    expect(() => parseTrustProxy('true', { production: true })).toThrow(
      /not allowed in production/,
    );
  });

  it('still accepts a hop count, proxy list and unset', () => {
    expect(parseTrustProxy('1', { production: true })).toBe(1);
    expect(parseTrustProxy('10.0.0.0/8', { production: true })).toEqual([
      '10.0.0.0/8',
    ]);
    expect(parseTrustProxy(undefined, { production: true })).toBe(false);
  });

  it('allows true outside production', () => {
    expect(parseTrustProxy('true', { production: false })).toBe(true);
  });
});

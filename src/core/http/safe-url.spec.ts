import { stripQuery, stripQueryFromAbsolute } from './safe-url';

describe('stripQuery', () => {
  it('removes the query string', () => {
    expect(stripQuery('/auth/login/confirm?challengeId=x&token=SECRET')).toBe(
      '/auth/login/confirm',
    );
  });

  it('removes a fragment, with or without a query', () => {
    expect(stripQuery('/a#token=SECRET')).toBe('/a');
    expect(stripQuery('/a?x=1#y')).toBe('/a');
  });

  it('leaves a clean path and undefined untouched', () => {
    expect(stripQuery('/a/b')).toBe('/a/b');
    expect(stripQuery(undefined)).toBeUndefined();
  });

  it('handles absolute URLs', () => {
    expect(stripQueryFromAbsolute('http://h:1/p?token=SECRET')).toBe(
      'http://h:1/p',
    );
  });
});

import {
  ALL_PERMISSION_CODES,
  DEFAULT_ROLE_GRANTS,
  catalogByResource,
  splitPermission,
} from './permission-catalog';

describe('permission catalog', () => {
  it('contains 13 unique resource@action codes', () => {
    expect(new Set(ALL_PERMISSION_CODES).size).toBe(13);
    for (const code of ALL_PERMISSION_CODES) {
      expect(code).toMatch(/^[a-z]+@[a-z_]+$/);
    }
  });

  it('splitPermission parses resource and action', () => {
    expect(splitPermission('users@read_any')).toEqual({
      resource: 'users',
      action: 'read_any',
    });
  });

  it.each(['users', '@read', 'users@', ''])('rejects %p', (code) => {
    expect(() => splitPermission(code)).toThrow('resource@action');
  });

  it('groups actions by resource', () => {
    const byResource = catalogByResource();
    expect(byResource.get('rbac')).toEqual(['manage']);
    expect(byResource.get('users')).toContain('list');
  });

  it('only grants catalog codes to default roles', () => {
    for (const { codes } of Object.values(DEFAULT_ROLE_GRANTS)) {
      for (const code of codes) {
        expect(ALL_PERMISSION_CODES).toContain(code);
      }
    }
  });
});

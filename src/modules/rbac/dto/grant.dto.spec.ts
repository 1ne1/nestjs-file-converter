import {
  createGrantSchema,
  resolveGrantActions,
  updateGrantSchema,
} from './grant.dto';

const ids = {
  roleId: '3f2b8a52-6c1e-4b0e-9d63-0f1d6e2a7b11',
  permissionId: '9a1d2c3e-4f50-4a6b-8c7d-1e2f3a4b5c6d',
};

describe('grant DTOs', () => {
  it.each([
    ['an empty list', { actions: [] }],
    ['no actions and no all', {}],
    ['both actions and all', { actions: ['list'], all: true }],
    ['all: false', { all: false }],
    ['a non-snake_case action', { actions: ['List'] }],
  ])('rejects %s', (_label, body) => {
    expect(createGrantSchema.safeParse({ ...ids, ...body }).success).toBe(
      false,
    );
    expect(updateGrantSchema.safeParse(body).success).toBe(false);
  });

  it('accepts an explicit list, de-duplicated', () => {
    const parsed = createGrantSchema.parse({
      ...ids,
      actions: ['a', 'a', 'b'],
    });
    expect(parsed.actions).toEqual(['a', 'b']);
  });

  it("accepts 'all: true'", () => {
    expect(createGrantSchema.parse({ ...ids, all: true }).all).toBe(true);
    expect(updateGrantSchema.parse({ all: true }).all).toBe(true);
  });

  describe('resolveGrantActions', () => {
    it('expands all to a copy of the current actions', () => {
      const current = ['a', 'b'];
      const resolved = resolveGrantActions({ all: true }, current);
      expect(resolved).toEqual(['a', 'b']);
      expect(resolved).not.toBe(current);
    });

    it('passes an explicit list through', () => {
      expect(resolveGrantActions({ actions: ['b'] }, ['a', 'b'])).toEqual([
        'b',
      ]);
    });

    it('refuses to produce an empty grant', () => {
      expect(() => resolveGrantActions({ all: true }, [])).toThrow();
      expect(() => resolveGrantActions({ actions: [] }, ['a'])).toThrow();
    });
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('package.json (#13)', () => {
  const pkg = JSON.parse(
    readFileSync(join(__dirname, '../../../package.json'), 'utf8'),
  ) as { dependencies: Record<string, string> };

  it('lists @prisma/client as a runtime dependency, not only a transitive one', () => {
    expect(pkg.dependencies['@prisma/client']).toBeDefined();
  });
});

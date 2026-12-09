import 'dotenv/config';

import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '@/generated/prisma/client';
import { seedRbac } from '@/modules/rbac/rbac-seed';

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required');
  }

  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (password !== undefined && password.length < 12) {
    throw new Error('BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters');
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });

  try {
    const summary = await seedRbac(prisma, {
      bootstrapAdminEmail: process.env.BOOTSTRAP_ADMIN_EMAIL,
      bootstrapAdminPassword: password,
    });
    console.log('RBAC seed complete', summary);
    if (summary.bootstrapAdmin === 'refused') {
      console.warn(
        `BOOTSTRAP_ADMIN_EMAIL ${process.env.BOOTSTRAP_ADMIN_EMAIL} belongs to an account that is not ACTIVE; it was not promoted to administrator.`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

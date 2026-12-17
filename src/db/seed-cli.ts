import { existsSync } from 'node:fs';
import { createOwnerPool } from './pool.js';
import { seedTenantA } from './seed.js';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

const connectionString =
  process.env['MIGRATION_DATABASE_URL'] ??
  'postgresql://figaro_owner:figaro_owner_dev@127.0.0.1:5432/figaro';

const pool = createOwnerPool(connectionString);
try {
  const result = await seedTenantA(pool);
  console.log(
    `Seeded tenant ${result.slug} (${result.tenantId}): ${result.productCount} products, ${result.customerCount} customers.`,
  );
} finally {
  await pool.end();
}

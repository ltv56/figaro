import { existsSync } from 'node:fs';
import { runMigrations } from './migrate.js';
import { createOwnerPool } from './pool.js';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

const connectionString =
  process.env['MIGRATION_DATABASE_URL'] ??
  'postgresql://figaro_owner:figaro_owner_dev@127.0.0.1:5432/figaro';
const appPassword = process.env['FIGARO_APP_PASSWORD'] ?? 'figaro_app_dev';

const pool = createOwnerPool(connectionString);
try {
  const applied = await runMigrations(pool, { appPassword });
  console.log(
    applied.length > 0
      ? `Applied migrations: ${applied.join(', ')}`
      : 'Migrations up to date.',
  );
} finally {
  await pool.end();
}

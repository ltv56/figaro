import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

const DEFAULT_MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'migrations',
);

export interface MigrateOptions {
  appPassword?: string;
  migrationsDir?: string;
}

export async function runMigrations(
  pool: Pool,
  options?: MigrateOptions,
): Promise<string[]> {
  const migrationsDir = options?.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const files = (await readdir(migrationsDir))
    .filter((file) => file.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const client = await pool.connect();
  const applied: string[] = [];

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const existing = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations',
    );
    const alreadyApplied = new Set(existing.rows.map((r) => r.filename));

    for (const file of files) {
      if (alreadyApplied.has(file)) continue;
      const sqlText = await readFile(path.join(migrationsDir, file), 'utf8');

      await client.query('BEGIN');
      try {
        await client.query(sqlText);
        await client.query(
          'INSERT INTO schema_migrations (filename) VALUES ($1)',
          [file],
        );
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    if (options?.appPassword !== undefined) {
      await client.query('BEGIN');
      try {
        await client.query("SELECT set_config('app.migration_pw', $1, true)", [
          options.appPassword,
        ]);
        await client.query(`
          DO $$
          BEGIN
            EXECUTE format('ALTER ROLE figaro_app WITH PASSWORD %L', current_setting('app.migration_pw'));
          END
          $$;
        `);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    client.release();
  }

  return applied;
}

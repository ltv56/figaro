import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import type { Pool } from 'pg';
import type { Database } from './types.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TenantDb {
  withTenant<T>(
    tenantId: string,
    fn: (trx: Transaction<Database>) => Promise<T>,
  ): Promise<T>;
  lookupTenantIdBySlug(slug: string): Promise<string | null>;
  close(): Promise<void>;
}

export function createTenantDb(pool: Pool): TenantDb {
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
  });

  return {
    async withTenant<T>(
      tenantId: string,
      fn: (trx: Transaction<Database>) => Promise<T>,
    ): Promise<T> {
      if (!UUID_RE.test(tenantId)) {
        throw new Error(`Invalid tenant UUID: ${tenantId}`);
      }
      return db.transaction().execute(async (trx) => {
        await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(
          trx,
        );
        return fn(trx);
      });
    },

    async lookupTenantIdBySlug(slug: string): Promise<string | null> {
      const result = await sql<{ id: string | null }>`
        SELECT tenant_id_by_slug(${slug}) AS id
      `.execute(db);
      return result.rows[0]?.id ?? null;
    },

    async close(): Promise<void> {
      await db.destroy();
    },
  };
}

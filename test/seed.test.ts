import { randomUUID } from 'node:crypto';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { seedTenantA } from '../src/db/seed.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';

describe('Tenant A seed', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let tenantDb: TenantDb;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri());
    await runMigrations(ownerPool, { appPassword });

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    tenantDb = createTenantDb(createAppPool(url.toString(), { max: 2 }));
  });

  afterAll(async () => {
    await tenantDb?.close();
    await ownerPool?.end();
    await container?.stop();
  });

  test('is idempotent and readable via figaro_app withTenant', async () => {
    const first = await seedTenantA(ownerPool);
    const second = await seedTenantA(ownerPool);

    expect(second.tenantId).toBe(first.tenantId);
    expect(await tenantDb.lookupTenantIdBySlug('minh-an')).toBe(first.tenantId);

    const products = await tenantDb.withTenant(first.tenantId, (trx) =>
      trx.selectFrom('products').select(['sku', 'name_norm']).execute(),
    );
    expect(products).toHaveLength(first.productCount);
    expect(
      products.some(
        (p) => p.sku === 'TC-DEN-1KG' && p.name_norm === 'tran chau den 1kg',
      ),
    ).toBe(true);

    // Seeding twice must not double the opening rows
    const mismatched = await ownerPool.query(`
      SELECT i.product_id
      FROM inventory i
      LEFT JOIN stock_movements m USING (tenant_id, product_id, warehouse_id)
      GROUP BY i.tenant_id, i.product_id, i.warehouse_id, i.on_hand
      HAVING i.on_hand <> COALESCE(SUM(m.qty), 0)
    `);
    expect(mismatched.rows).toEqual([]);
  });
});

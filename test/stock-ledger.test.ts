import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Kysely, PostgresDialect, sql } from 'kysely';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { LlmProvider } from '../src/agent/llm-provider.js';
import {
  FIGARO_RUNTIME,
  ManagedFigaroRuntime,
} from '../src/api/runtime.service.js';
import { AppModule } from '../src/app.module.js';
import { createUser } from '../src/auth/users.js';
import {
  bootstrapPgBossOwner,
  createAppBoss,
} from '../src/conversation/queue.js';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { seedTenantA } from '../src/db/seed.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';
import type { Database } from '../src/db/types.js';
import {
  recordStockAdjustment,
  recordStockReceipt,
} from '../src/inventory/stock-ledger.js';
import { importCatalogCsv } from '../src/tenants/catalog-import.js';

describe('Stock Ledger: stock_movements, receipts, and adjustments', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let ownerDb: Kysely<Database>;
  let tenantDb: TenantDb;
  let appBoss: PgBoss;
  let app: INestApplication;
  let baseUrl: string;
  let tenantId: string;
  let warehouseId: string;
  let productId: string;
  let warehouseToken: string;
  let adminToken: string;
  let salesToken: string;
  const jwtSecret = 'test-secret-stock-ledger-32-chars-min!!';

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 8 });
    await runMigrations(ownerPool, { appPassword });
    await bootstrapPgBossOwner(container.getConnectionUri(), ownerPool);
    ownerDb = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: ownerPool }),
    });

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    const appUri = url.toString();
    appPool = createAppPool(appUri, { max: 10 });
    tenantDb = createTenantDb(appPool);
    appBoss = await createAppBoss(appUri);

    const seeded = await seedTenantA(ownerPool);
    tenantId = seeded.tenantId;
    warehouseId = seeded.warehouseId;

    const prod = await ownerDb
      .selectFrom('products')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .limit(1)
      .executeTakeFirstOrThrow();
    productId = prod.id;

    const dummyProvider: LlmProvider = {
      model: 'fake',
      async callStructured() {
        throw new Error('unused');
      },
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ManagedFigaroRuntime)
      .useValue({})
      .overrideProvider(FIGARO_RUNTIME)
      .useValue({
        appPool,
        tenantDb,
        boss: appBoss,
        provider: dummyProvider,
        jwtSecret,
      })
      .compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    await createUser(tenantDb, {
      tenantId,
      email: 'wh@minhan.local',
      password: 'WarehousePassword#1',
      role: 'warehouse',
    });
    await createUser(tenantDb, {
      tenantId,
      email: 'admin@minhan.local',
      password: 'AdminPassword#1',
      role: 'admin',
    });
    await createUser(tenantDb, {
      tenantId,
      email: 'sales@minhan.local',
      password: 'SalesPassword#1',
      role: 'sales',
    });

    warehouseToken = (
      (await (
        await fetch(`${baseUrl}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tenantSlug: 'minh-an',
            email: 'wh@minhan.local',
            password: 'WarehousePassword#1',
          }),
        })
      ).json()) as { token: string }
    ).token;

    adminToken = (
      (await (
        await fetch(`${baseUrl}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tenantSlug: 'minh-an',
            email: 'admin@minhan.local',
            password: 'AdminPassword#1',
          }),
        })
      ).json()) as { token: string }
    ).token;

    salesToken = (
      (await (
        await fetch(`${baseUrl}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tenantSlug: 'minh-an',
            email: 'sales@minhan.local',
            password: 'SalesPassword#1',
          }),
        })
      ).json()) as { token: string }
    ).token;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await appBoss?.stop({ graceful: false });
    await appPool?.end();
    await ownerDb?.destroy();
    await container?.stop();
  });

  test('1. Seeded inventory matches SUM(stock_movements.qty) and warehouse receipts/adjustments preserve Invariant 8', async () => {
    expect(typeof recordStockReceipt).toBe('function');
    expect(typeof recordStockAdjustment).toBe('function');

    // Sales cannot call warehouse stock endpoints (403)
    const forbid = await fetch(`${baseUrl}/stock/receipts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${salesToken}`,
        'content-type': 'application/json',
        'idempotency-key': `rec-${randomUUID()}`,
      },
      body: JSON.stringify({ productId, qty: 10 }),
    });
    expect(forbid.status).toBe(403);

    // Warehouse records a receipt (idempotent)
    const recKey = `rec-${randomUUID()}`;
    const r1 = await fetch(`${baseUrl}/stock/receipts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': recKey,
      },
      body: JSON.stringify({ productId, qty: 25, reason: 'nhập lô mới' }),
    });
    expect(r1.status).toBe(201);
    const b1 = (await r1.json()) as { onHand: number; replayed: boolean };
    expect(b1.replayed).toBe(false);

    // Replay same receipt key does not double-add stock
    const r2 = await fetch(`${baseUrl}/stock/receipts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': recKey,
      },
      body: JSON.stringify({ productId, qty: 25, reason: 'nhập lô mới' }),
    });
    expect(r2.status).toBe(201);
    const b2 = (await r2.json()) as { onHand: number; replayed: boolean };
    expect(b2.onHand).toBe(b1.onHand);
    expect(b2.replayed).toBe(true);

    // Warehouse cannot directly adjust stock anymore (admin only, 403)
    const whAdjForbid = await fetch(`${baseUrl}/stock/adjustments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `adj-wh-${randomUUID()}`,
      },
      body: JSON.stringify({ productId, qtyDelta: -5, reason: 'try adjust' }),
    });
    expect(whAdjForbid.status).toBe(403);

    // Adjustment without reason is rejected (400)
    const badAdj = await fetch(`${baseUrl}/stock/adjustments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/json',
        'idempotency-key': `adj-${randomUUID()}`,
      },
      body: JSON.stringify({ productId, qtyDelta: -5, reason: '   ' }),
    });
    expect(badAdj.status).toBe(400);

    // Valid negative adjustment (admin)
    const okAdj = await fetch(`${baseUrl}/stock/adjustments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/json',
        'idempotency-key': `adj-${randomUUID()}`,
      },
      body: JSON.stringify({
        productId,
        qtyDelta: -10,
        reason: 'kiểm kê rách bao',
      }),
    });
    expect(okAdj.status).toBe(201);
    const adjBody = (await okAdj.json()) as { onHand: number };
    expect(adjBody.onHand).toBe(b1.onHand - 10);

    // Invariant 8: SUM(stock_movements.qty) === inventory.on_hand across ALL seeded/modified products
    const check = await tenantDb.withTenant(tenantId, (trx) =>
      sql<{ product_id: string; on_hand: number; ledger_sum: number }>`
        SELECT
          i.product_id,
          i.on_hand,
          COALESCE(SUM(m.qty), 0)::bigint AS ledger_sum
        FROM inventory i
        LEFT JOIN stock_movements m
          ON m.tenant_id = i.tenant_id
         AND m.product_id = i.product_id
         AND m.warehouse_id = i.warehouse_id
        WHERE i.warehouse_id = ${warehouseId}::uuid
        GROUP BY i.product_id, i.on_hand
      `.execute(trx),
    );
    expect(check.rows.length).toBeGreaterThan(0);
    for (const row of check.rows) {
      expect(row.ledger_sum).toBe(row.on_hand);
    }

    // Adjustment that would drop on_hand below reserved is rejected with 409
    const hugeNeg = await fetch(`${baseUrl}/stock/adjustments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/json',
        'idempotency-key': `adj-neg-${randomUUID()}`,
      },
      body: JSON.stringify({
        productId,
        qtyDelta: -999_999,
        reason: 'invalid',
      }),
    });
    expect(hugeNeg.status).toBe(409);
  });

  test('2. A CSV import racing a receipt keeps the ledger equal to on_hand', async () => {
    const product = await ownerDb
      .selectFrom('products')
      .select(['sku', 'name'])
      .where('id', '=', productId)
      .executeTakeFirstOrThrow();
    const unit = await ownerDb
      .selectFrom('product_units')
      .select(['unit_name', 'base_qty'])
      .where('product_id', '=', productId)
      .where('is_default', '=', true)
      .executeTakeFirstOrThrow();
    const csvText = [
      'sku,name,category,unit_name,base_qty,is_default,tier,price_vnd,on_hand,aliases',
      `${product.sku},${product.name},topping,${unit.unit_name},${unit.base_qty},true,wholesale,42000,500,`,
    ].join('\n');

    // Hold the product row so the import stops after it has read on_hand
    const holder = await ownerPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('UPDATE products SET name = name WHERE id = $1', [
        productId,
      ]);
      const importing = tenantDb.withTenant(tenantId, (trx) =>
        importCatalogCsv(trx, { tenantId, warehouseId, csvText }),
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      const receiving = recordStockReceipt(tenantDb, {
        tenantId,
        productId,
        qty: 7,
        idempotencyKey: `race-${randomUUID()}`,
        actor: 'wh:race',
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      await holder.query('COMMIT');
      expect((await importing).ok).toBe(true);
      await receiving;
    } finally {
      holder.release();
    }

    const res = await ownerPool.query<{ on_hand: number; ledger: number }>(
      `SELECT i.on_hand, SUM(m.qty)::int AS ledger
       FROM inventory i
       JOIN stock_movements m USING (tenant_id, product_id, warehouse_id)
       WHERE i.product_id = $1
       GROUP BY i.on_hand`,
      [productId],
    );
    expect(res.rows).toEqual([{ on_hand: 507, ledger: 507 }]);
  });

  test('3. A quantity outside the integer range returns 400', async () => {
    const res = await fetch(`${baseUrl}/stock/receipts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `huge-${randomUUID()}`,
      },
      body: JSON.stringify({ productId, qty: 3_000_000_000 }),
    });
    expect(res.status).toBe(400);

    // In range alone, but on_hand would overflow
    const overflow = await fetch(`${baseUrl}/stock/receipts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `overflow-${randomUUID()}`,
      },
      body: JSON.stringify({ productId, qty: 2_147_483_647 }),
    });
    expect(overflow.status).toBe(400);
  });
});

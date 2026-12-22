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
import { approveOrder } from '../src/orders/approve.js';
import { cancelOrder } from '../src/orders/cancel.js';
import {
  deliverOrder,
  returnOrder,
  shipOrder,
} from '../src/orders/fulfillment.js';
import { createManualOrder } from '../src/orders/manual-order.js';
import { getLastOrderProductIds } from '../src/orders/pricing.js';

// Fixed seed (mulberry32), so a failing run can be repeated
function seededRandom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Fulfillment & Invariants 7-8: ship, deliver, return, and stock ledger consistency', () => {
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
  let customerId: string;
  let products: Array<{ productId: string; unitId: string; baseQty: number }>;
  let warehouseToken: string;
  let salesToken: string;
  const jwtSecret = 'test-secret-fulfillment-32-chars-min!!';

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
    appPool = createAppPool(appUri, { max: 16 });
    tenantDb = createTenantDb(appPool);
    appBoss = await createAppBoss(appUri);

    const seeded = await seedTenantA(ownerPool);
    tenantId = seeded.tenantId;
    warehouseId = seeded.warehouseId;

    const customer = await ownerDb
      .selectFrom('customers')
      .select(['id', 'tier'])
      .where('tenant_id', '=', tenantId)
      .limit(1)
      .executeTakeFirstOrThrow();
    customerId = customer.id;

    const unitRows = await ownerDb
      .selectFrom('product_units')
      .innerJoin('products', 'products.id', 'product_units.product_id')
      .innerJoin('price_list', 'price_list.product_unit_id', 'product_units.id')
      .select([
        'products.id as product_id',
        'product_units.id as unit_id',
        'product_units.base_qty',
      ])
      .where('product_units.tenant_id', '=', tenantId)
      .where('product_units.is_default', '=', true)
      .where('price_list.tier', '=', customer.tier)
      .limit(3)
      .execute();
    products = unitRows.map((r) => ({
      productId: r.product_id,
      unitId: r.unit_id,
      baseQty: r.base_qty,
    }));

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

  async function createAndApproveOrder(
    prodIdx: number,
    qty: number,
  ): Promise<{ orderId: string; version: number }> {
    const p = products[prodIdx]!;
    const created = await createManualOrder(tenantDb, {
      tenantId,
      customerId,
      lines: [{ productId: p.productId, productUnitId: p.unitId, qty }],
      idempotencyKey: `ord-${randomUUID()}`,
      actor: 'sales:test',
    });
    const approved = await approveOrder(tenantDb, {
      tenantId,
      orderId: created.orderId,
      expectedVersion: created.version,
      idempotencyKey: `app-${randomUUID()}`,
      actor: 'sales:test',
    });
    return { orderId: approved.orderId, version: approved.version };
  }

  test('1. Invariant 7a: two concurrent ship calls on same order deduct stock exactly once', async () => {
    const p = products[0]!;
    const before = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('inventory')
        .select(['on_hand', 'reserved'])
        .where('product_id', '=', p.productId)
        .where('warehouse_id', '=', warehouseId)
        .executeTakeFirstOrThrow(),
    );

    const { orderId, version } = await createAndApproveOrder(0, 5);

    const results = await Promise.allSettled([
      shipOrder(tenantDb, {
        tenantId,
        orderId,
        expectedVersion: version,
        idempotencyKey: `ship-a-${randomUUID()}`,
        actor: 'wh:1',
      }),
      shipOrder(tenantDb, {
        tenantId,
        orderId,
        expectedVersion: version,
        idempotencyKey: `ship-b-${randomUUID()}`,
        actor: 'wh:2',
      }),
    ]);

    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);

    const after = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('inventory')
        .select(['on_hand', 'reserved'])
        .where('product_id', '=', p.productId)
        .where('warehouse_id', '=', warehouseId)
        .executeTakeFirstOrThrow(),
    );
    expect(after.on_hand).toBe(before.on_hand - 5 * p.baseQty);
    expect(after.reserved).toBe(before.reserved);

    // Cannot cancel once shipping (409)
    const cancelRes = await fetch(`${baseUrl}/orders/${orderId}/cancel`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${salesToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ reason: 'too late' }),
    });
    expect(cancelRes.status).toBe(409);

    // Deliver over HTTP succeeds
    const deliverRes = await fetch(`${baseUrl}/orders/${orderId}/deliver`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'idempotency-key': `del-${randomUUID()}`,
        'if-match': String(version + 1),
      },
    });
    expect(deliverRes.status).toBe(200);
    const delBody = (await deliverRes.json()) as { status: string };
    expect(delBody.status).toBe('delivered');
  });

  test('2. Invariant 7b: concurrent ship vs cancel on same confirmed order lets exactly one win', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { orderId, version } = await createAndApproveOrder(1, 2);

      const [shipRes, cancelRes] = await Promise.allSettled([
        shipOrder(tenantDb, {
          tenantId,
          orderId,
          expectedVersion: version,
          idempotencyKey: `race-ship-${round}-${randomUUID()}`,
          actor: 'wh:race',
        }),
        cancelOrder(tenantDb, {
          tenantId,
          orderId,
          actor: 'sales:race',
          actorRole: 'sales',
          reason: 'race cancel',
        }),
      ]);

      const winners = [shipRes, cancelRes].filter(
        (r) => r.status === 'fulfilled',
      );
      expect(winners).toHaveLength(1);
    }
  });

  test('3. Invariant 8: concurrent randomized receipts, ships, returns, and adjustments keep SUM(stock_movements.qty) === inventory.on_hand', async () => {
    // Ship and return one order via HTTP
    const { orderId, version } = await createAndApproveOrder(2, 4);
    const shipHttp = await fetch(`${baseUrl}/orders/${orderId}/ship`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'idempotency-key': `http-ship-${randomUUID()}`,
        'if-match': String(version),
      },
    });
    expect(shipHttp.status).toBe(200);

    const returnHttp = await fetch(`${baseUrl}/orders/${orderId}/return`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `http-ret-${randomUUID()}`,
        'if-match': String(version + 1),
      },
      body: JSON.stringify({ reason: 'khách không nhận được hàng' }),
    });
    expect(returnHttp.status).toBe(200);
    const retBody = (await returnHttp.json()) as { status: string };
    expect(retBody.status).toBe('returned');

    // Approve first, then run everything that moves stock at once in a shuffled order
    const random = seededRandom(8);
    const int = (min: number, max: number) =>
      min + Math.floor(random() * (max - min + 1));
    const ops: Array<() => Promise<unknown>> = [];
    for (let i = 0; i < 12; i += 1) {
      const order = await createAndApproveOrder(i % 3, int(1, 3));
      const finish = i % 2 === 0 ? deliverOrder : returnOrder;
      ops.push(async () => {
        const shipped = await shipOrder(tenantDb, {
          tenantId,
          orderId: order.orderId,
          expectedVersion: order.version,
          idempotencyKey: `rnd-ship-${i}-${randomUUID()}`,
          actor: 'wh:rnd',
        });
        await finish(tenantDb, {
          tenantId,
          orderId: order.orderId,
          expectedVersion: shipped.version,
          idempotencyKey: `rnd-end-${i}-${randomUUID()}`,
          actor: 'wh:rnd',
        });
      });
    }
    for (let i = 0; i < 18; i += 1) {
      const productId = products[i % 3]!.productId;
      const received = int(1, 20);
      const adjusted = random() < 0.5 ? -int(1, 3) : int(1, 3);
      ops.push(
        () =>
          recordStockReceipt(tenantDb, {
            tenantId,
            productId,
            qty: received,
            idempotencyKey: `rnd-rec-${i}-${randomUUID()}`,
            actor: 'wh:rnd',
          }),
        () =>
          recordStockAdjustment(tenantDb, {
            tenantId,
            productId,
            qtyDelta: adjusted,
            reason: `audit ${i}`,
            idempotencyKey: `rnd-adj-${i}-${randomUUID()}`,
            actor: 'wh:rnd',
          }),
      );
    }
    for (let i = ops.length - 1; i > 0; i -= 1) {
      const k = int(0, i);
      [ops[i], ops[k]] = [ops[k]!, ops[i]!];
    }
    await Promise.all(ops.map((op) => op()));

    // Verify Invariant 8 across EVERY product in the warehouse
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
  });

  test('4. An order still counts as the last order after it ships', async () => {
    const lastOrder = () =>
      tenantDb.withTenant(tenantId, (trx) =>
        getLastOrderProductIds(trx, { customerId }),
      );
    const { orderId, version } = await createAndApproveOrder(1, 1);
    const expected = new Set([products[1]!.productId]);
    expect(await lastOrder()).toEqual(expected);

    await shipOrder(tenantDb, {
      tenantId,
      orderId,
      expectedVersion: version,
      idempotencyKey: `hist-ship-${randomUUID()}`,
      actor: 'wh:1',
    });
    expect(await lastOrder()).toEqual(expected);

    await deliverOrder(tenantDb, {
      tenantId,
      orderId,
      expectedVersion: version + 1,
      idempotencyKey: `hist-del-${randomUUID()}`,
      actor: 'wh:1',
    });
    expect(await lastOrder()).toEqual(expected);
  });
});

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
import { approveOrder } from '../src/orders/approve.js';
import { shipOrder } from '../src/orders/fulfillment.js';
import { createManualOrder } from '../src/orders/manual-order.js';

interface CountResponse {
  id: string;
  productId: string;
  warehouseId: string;
  bookQty: number;
  countedQty: number;
  delta: number;
  status: 'matched' | 'pending' | 'voided' | 'posted';
  cause: string | null;
  countedBy: string;
  countedAt: string;
  resolvedBy: string | null;
  resolvedAt: string | null;
  movementId: string | null;
  question: string | null;
  replayed?: boolean;
}

interface DailyCountsResponse {
  date: string;
  warehouseId: string;
  summary: {
    matched: number;
    discrepant: number;
    unchecked: number;
  };
  counts: Array<
    CountResponse & {
      sku: string;
      productName: string;
      movementsSinceCount: Array<{
        id: string;
        qty: number;
        type: string;
        orderId: string | null;
        reason: string | null;
        actor: string;
        createdAt: string;
      }>;
    }
  >;
  unchecked: Array<{
    productId: string;
    sku: string;
    name: string;
    onHand: number;
    reserved: number;
  }>;
}

describe('Stock Counts (slice 3b) & Invariant 12', () => {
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
  let products: Array<{
    id: string;
    sku: string;
    name: string;
    unitId: string;
    onHand: number;
  }>;
  let warehouseToken: string;
  let admin1Token: string;
  let admin2Token: string;
  let salesToken: string;
  const jwtSecret = 'test-secret-stock-counts-32-chars-min!!';

  async function login(email: string, password: string): Promise<string> {
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantSlug: 'minh-an', email, password }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }

  async function assertLedgerMatchesInventory(): Promise<void> {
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
    for (const row of check.rows) {
      expect(row.ledger_sum).toBe(row.on_hand);
    }
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 12 });
    await runMigrations(ownerPool, { appPassword });
    await bootstrapPgBossOwner(container.getConnectionUri(), ownerPool);
    ownerDb = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: ownerPool }),
    });

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    const appUri = url.toString();
    appPool = createAppPool(appUri, { max: 25 });
    tenantDb = createTenantDb(appPool);
    appBoss = await createAppBoss(appUri);

    const seeded = await seedTenantA(ownerPool);
    tenantId = seeded.tenantId;
    warehouseId = seeded.warehouseId;

    const cust = await ownerDb
      .selectFrom('customers')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .limit(1)
      .executeTakeFirstOrThrow();
    customerId = cust.id;

    const rows = await ownerDb
      .selectFrom('products')
      .innerJoin('product_units', (join) =>
        join
          .onRef('product_units.product_id', '=', 'products.id')
          .on('product_units.is_default', '=', true),
      )
      .innerJoin('inventory', (join) =>
        join
          .onRef('inventory.product_id', '=', 'products.id')
          .on('inventory.warehouse_id', '=', warehouseId),
      )
      .select([
        'products.id',
        'products.sku',
        'products.name',
        'product_units.id as unitId',
        'inventory.on_hand as onHand',
      ])
      .where('products.tenant_id', '=', tenantId)
      .where('products.active', '=', true)
      .where('inventory.on_hand', '>=', 50)
      .orderBy('products.sku', 'asc')
      .limit(8)
      .execute();
    if (rows.length < 6) {
      throw new Error(
        `Expected at least 6 seeded products, got ${rows.length}`,
      );
    }
    products = rows;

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
      email: 'admin1@minhan.local',
      password: 'AdminPassword#1',
      role: 'admin',
    });
    await createUser(tenantDb, {
      tenantId,
      email: 'admin2@minhan.local',
      password: 'AdminPassword#2',
      role: 'admin',
    });
    await createUser(tenantDb, {
      tenantId,
      email: 'sales@minhan.local',
      password: 'SalesPassword#1',
      role: 'sales',
    });

    warehouseToken = await login('wh@minhan.local', 'WarehousePassword#1');
    admin1Token = await login('admin1@minhan.local', 'AdminPassword#1');
    admin2Token = await login('admin2@minhan.local', 'AdminPassword#2');
    salesToken = await login('sales@minhan.local', 'SalesPassword#1');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await appBoss?.stop({ graceful: false });
    await appPool?.end();
    await ownerDb?.destroy();
    await container?.stop();
  });

  test('1. Daily view classifies matched, discrepant, unchecked; voiding keeps history and allows recount', async () => {
    const pMatch = products[0]!;
    const pDiff = products[1]!;

    // Initially all active products are unchecked (never shown as matched)
    const initialRes = await fetch(`${baseUrl}/stock/counts`, {
      headers: { authorization: `Bearer ${warehouseToken}` },
    });
    expect(initialRes.status).toBe(200);
    const initial = (await initialRes.json()) as DailyCountsResponse;
    expect(initial.summary.matched).toBe(0);
    expect(initial.summary.discrepant).toBe(0);
    expect(initial.summary.unchecked).toBeGreaterThanOrEqual(6);
    expect(initial.unchecked.some((u) => u.productId === pMatch.id)).toBe(true);

    // Record matched count (idempotent)
    const matchKey = `cnt-match-${randomUUID()}`;
    const m1 = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': matchKey,
      },
      body: JSON.stringify({
        productId: pMatch.id,
        countedQty: pMatch.onHand,
      }),
    });
    expect(m1.status).toBe(201);
    const mb1 = (await m1.json()) as CountResponse;
    expect(mb1.status).toBe('matched');
    expect(mb1.bookQty).toBe(pMatch.onHand);
    expect(mb1.countedQty).toBe(pMatch.onHand);
    expect(mb1.delta).toBe(0);
    expect(mb1.question).toBeNull();
    expect(mb1.replayed).toBe(false);

    const m2 = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': matchKey,
      },
      body: JSON.stringify({
        productId: pMatch.id,
        countedQty: pMatch.onHand,
      }),
    });
    expect(m2.status).toBe(201);
    const mb2 = (await m2.json()) as CountResponse;
    expect(mb2.id).toBe(mb1.id);
    expect(mb2.replayed).toBe(true);

    // Record discrepant count (-5)
    const d1 = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `cnt-diff-${randomUUID()}`,
      },
      body: JSON.stringify({
        productId: pDiff.id,
        countedQty: pDiff.onHand - 5,
      }),
    });
    expect(d1.status).toBe(201);
    const db1 = (await d1.json()) as CountResponse;
    expect(db1.status).toBe('pending');
    expect(db1.delta).toBe(-5);
    expect(db1.question).toContain(pDiff.name);
    expect(db1.question).toContain(String(pDiff.onHand));
    expect(db1.question).toContain(String(pDiff.onHand - 5));
    expect(db1.question).toContain('-5');

    // Second pending count for same product+warehouse is rejected (409)
    const dupPending = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `cnt-dup-${randomUUID()}`,
      },
      body: JSON.stringify({
        productId: pDiff.id,
        countedQty: pDiff.onHand - 3,
      }),
    });
    expect(dupPending.status).toBe(409);

    // Record a stock receipt after the count -> appears in movementsSinceCount
    const rec = await fetch(`${baseUrl}/stock/receipts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `rec-after-${randomUUID()}`,
      },
      body: JSON.stringify({
        productId: pDiff.id,
        qty: 7,
        reason: 'nhap bo sung',
      }),
    });
    expect(rec.status).toBe(201);

    const dailyRes = await fetch(`${baseUrl}/stock/counts`, {
      headers: { authorization: `Bearer ${admin1Token}` },
    });
    expect(dailyRes.status).toBe(200);
    const daily = (await dailyRes.json()) as DailyCountsResponse;
    expect(daily.summary.matched).toBe(1);
    expect(daily.summary.discrepant).toBe(1);
    expect(daily.summary.unchecked).toBe(initial.summary.unchecked - 2);
    const pendingItem = daily.counts.find((c) => c.id === db1.id);
    expect(pendingItem?.movementsSinceCount.some((m) => m.qty === 7)).toBe(
      true,
    );

    // Void requires cause
    const badVoid = await fetch(`${baseUrl}/stock/counts/${db1.id}/void`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cause: '   ' }),
    });
    expect(badVoid.status).toBe(400);

    // Void succeeds, keeps history, moves product back to unchecked, allows recount
    const okVoid = await fetch(`${baseUrl}/stock/counts/${db1.id}/void`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cause: 'quên nhập phiếu nhập sáng nay' }),
    });
    expect(okVoid.status).toBe(200);
    const voided = (await okVoid.json()) as CountResponse;
    expect(voided.status).toBe('voided');
    expect(voided.cause).toBe('quên nhập phiếu nhập sáng nay');

    // App role cannot DELETE stock_counts rows
    await expect(
      tenantDb.withTenant(tenantId, (trx) =>
        trx.deleteFrom('stock_counts').where('id', '=', db1.id).execute(),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    const afterVoid = (await (
      await fetch(`${baseUrl}/stock/counts`, {
        headers: { authorization: `Bearer ${warehouseToken}` },
      })
    ).json()) as DailyCountsResponse;
    expect(afterVoid.counts.some((c) => c.id === db1.id)).toBe(true);
    expect(afterVoid.unchecked.some((u) => u.productId === pDiff.id)).toBe(
      true,
    );

    // Recount now succeeds with updated book_qty (onHand + 7)
    const recount = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `cnt-recount-${randomUUID()}`,
      },
      body: JSON.stringify({
        productId: pDiff.id,
        countedQty: pDiff.onHand + 7,
      }),
    });
    expect(recount.status).toBe(201);
    expect(((await recount.json()) as CountResponse).status).toBe('matched');
  });

  test('2. RBAC: sales forbidden, warehouse cannot approve or directly adjust, admin cannot self-approve', async () => {
    const p = products[2]!;

    // Sales cannot access stock counts
    const salesList = await fetch(`${baseUrl}/stock/counts`, {
      headers: { authorization: `Bearer ${salesToken}` },
    });
    expect(salesList.status).toBe(403);

    // Warehouse cannot call POST /stock/adjustments anymore
    const whAdjust = await fetch(`${baseUrl}/stock/adjustments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `wh-adj-${randomUUID()}`,
      },
      body: JSON.stringify({
        productId: p.id,
        qtyDelta: -1,
        reason: 'try bypass',
      }),
    });
    expect(whAdjust.status).toBe(403);

    // Admin1 records a discrepant count
    const cntRes = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${admin1Token}`,
        'content-type': 'application/json',
        'idempotency-key': `cnt-self-${randomUUID()}`,
      },
      body: JSON.stringify({ productId: p.id, countedQty: p.onHand - 2 }),
    });
    expect(cntRes.status).toBe(201);
    const cnt = (await cntRes.json()) as CountResponse;

    // Warehouse cannot approve
    const whApprove = await fetch(`${baseUrl}/stock/counts/${cnt.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'idempotency-key': `app-wh-${randomUUID()}`,
      },
    });
    expect(whApprove.status).toBe(403);

    // Admin1 cannot approve their own count
    const selfApprove = await fetch(
      `${baseUrl}/stock/counts/${cnt.id}/approve`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin1Token}`,
          'idempotency-key': `app-self-${randomUUID()}`,
        },
      },
    );
    expect(selfApprove.status).toBe(403);

    // Admin2 can approve Admin1's count
    const okApprove = await fetch(`${baseUrl}/stock/counts/${cnt.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${admin2Token}`,
        'content-type': 'application/json',
        'idempotency-key': `app-ok-${randomUUID()}`,
      },
      body: JSON.stringify({ cause: 'vỡ bao trong kho' }),
    });
    expect(okApprove.status).toBe(200);
    const posted = (await okApprove.json()) as CountResponse;
    expect(posted.status).toBe('posted');
    expect(posted.movementId).toBeTruthy();
    await assertLedgerMatchesInventory();
  });

  test('3. Approving below reserved returns 409 with reserving orders and does not cancel them', async () => {
    const p = products[3]!;
    const reserveQty = 20;

    // Create and approve a manual order reserving 20 units
    const manual = await createManualOrder(tenantDb, {
      tenantId,
      customerId,
      lines: [{ productId: p.id, productUnitId: p.unitId, qty: reserveQty }],
      idempotencyKey: `ord-res-${randomUUID()}`,
      actor: 'sales:test',
    });
    await approveOrder(tenantDb, {
      tenantId,
      orderId: manual.orderId,
      expectedVersion: manual.version,
      idempotencyKey: `app-ord-${randomUUID()}`,
      actor: 'sales:test',
      actorRole: 'sales',
    });

    // Warehouse counts only 5 units (below reserved 20)
    const cntRes = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `cnt-below-${randomUUID()}`,
      },
      body: JSON.stringify({ productId: p.id, countedQty: 5 }),
    });
    expect(cntRes.status).toBe(201);
    const cnt = (await cntRes.json()) as CountResponse;

    const approveRes = await fetch(
      `${baseUrl}/stock/counts/${cnt.id}/approve`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin1Token}`,
          'idempotency-key': `app-below-${randomUUID()}`,
        },
      },
    );
    expect(approveRes.status).toBe(409);
    const problem = (await approveRes.json()) as {
      reservingOrders?: Array<{ orderId: string; reservedQty: number }>;
    };
    expect(problem.reservingOrders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          orderId: manual.orderId,
          reservedQty: reserveQty,
        }),
      ]),
    );

    // Order is still confirmed, count is still pending
    const ord = await ownerDb
      .selectFrom('orders')
      .select(['status'])
      .where('id', '=', manual.orderId)
      .executeTakeFirstOrThrow();
    expect(ord.status).toBe('confirmed');

    const countRow = await ownerDb
      .selectFrom('stock_counts')
      .select(['status'])
      .where('id', '=', cnt.id)
      .executeTakeFirstOrThrow();
    expect(countRow.status).toBe('pending');
  });

  test('4. Invariant 12: 20 concurrent approvals post once; count -> ship -> approve preserves ship; approve vs void has one winner', async () => {
    // 4a. 20 parallel approvals -> 1 movement
    const p1 = products[4]!;
    const cnt1Res = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `cnt-par-${randomUUID()}`,
      },
      body: JSON.stringify({ productId: p1.id, countedQty: p1.onHand - 4 }),
    });
    expect(cnt1Res.status).toBe(201);
    const cnt1 = (await cnt1Res.json()) as CountResponse;

    const parallelApprovals = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        fetch(`${baseUrl}/stock/counts/${cnt1.id}/approve`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${i % 2 === 0 ? admin1Token : admin2Token}`,
            'idempotency-key': `par-app-${i}-${randomUUID()}`,
          },
        }),
      ),
    );
    const okCount = parallelApprovals.filter((r) => r.status === 200).length;
    const conflictCount = parallelApprovals.filter(
      (r) => r.status === 409,
    ).length;
    expect(okCount).toBe(1);
    expect(conflictCount).toBe(19);

    const inv1 = await ownerDb
      .selectFrom('inventory')
      .select(['on_hand'])
      .where('product_id', '=', p1.id)
      .where('warehouse_id', '=', warehouseId)
      .executeTakeFirstOrThrow();
    expect(inv1.on_hand).toBe(p1.onHand - 4);

    // 4b. Count -> ship -> approve: on_hand = countedQty - shippedQty
    const p2 = products[5]!;
    const shipQty = 10;
    const manual = await createManualOrder(tenantDb, {
      tenantId,
      customerId,
      lines: [{ productId: p2.id, productUnitId: p2.unitId, qty: shipQty }],
      idempotencyKey: `ord-ship-${randomUUID()}`,
      actor: 'sales:test',
    });
    const approvedOrder = await approveOrder(tenantDb, {
      tenantId,
      orderId: manual.orderId,
      expectedVersion: manual.version,
      idempotencyKey: `app-ship-${randomUUID()}`,
      actor: 'sales:test',
      actorRole: 'sales',
    });

    // Count while order is confirmed (reserved but not yet shipped): counted = onHand - 5
    const countedQty = p2.onHand - 5;
    const cnt2Res = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `cnt-ship-${randomUUID()}`,
      },
      body: JSON.stringify({ productId: p2.id, countedQty }),
    });
    expect(cnt2Res.status).toBe(201);
    const cnt2 = (await cnt2Res.json()) as CountResponse;

    // Ship 10 units after count
    await shipOrder(tenantDb, {
      tenantId,
      orderId: manual.orderId,
      expectedVersion: approvedOrder.version,
      idempotencyKey: `ship-${randomUUID()}`,
      actor: 'warehouse:test',
    });

    // Now approve count (-5): on_hand must become countedQty - shipQty
    const app2Res = await fetch(`${baseUrl}/stock/counts/${cnt2.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${admin1Token}`,
        'idempotency-key': `app-after-ship-${randomUUID()}`,
      },
    });
    expect(app2Res.status).toBe(200);

    const inv2 = await ownerDb
      .selectFrom('inventory')
      .select(['on_hand'])
      .where('product_id', '=', p2.id)
      .where('warehouse_id', '=', warehouseId)
      .executeTakeFirstOrThrow();
    expect(inv2.on_hand).toBe(countedQty - shipQty);

    // 4c. Concurrent approve vs void -> exactly one wins
    const p3 = products[0]!;
    const beforeInv3 = await ownerDb
      .selectFrom('inventory')
      .select(['on_hand'])
      .where('product_id', '=', p3.id)
      .where('warehouse_id', '=', warehouseId)
      .executeTakeFirstOrThrow();

    const cnt3Res = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${warehouseToken}`,
        'content-type': 'application/json',
        'idempotency-key': `cnt-race-${randomUUID()}`,
      },
      body: JSON.stringify({
        productId: p3.id,
        countedQty: beforeInv3.on_hand - 3,
      }),
    });
    expect(cnt3Res.status).toBe(201);
    const cnt3 = (await cnt3Res.json()) as CountResponse;

    const [rApprove, rVoid] = await Promise.all([
      fetch(`${baseUrl}/stock/counts/${cnt3.id}/approve`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${admin1Token}`,
          'idempotency-key': `race-app-${randomUUID()}`,
        },
      }),
      fetch(`${baseUrl}/stock/counts/${cnt3.id}/void`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${warehouseToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cause: 'đếm nhầm kệ' }),
      }),
    ]);

    const statuses = [rApprove.status, rVoid.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const afterInv3 = await ownerDb
      .selectFrom('inventory')
      .select(['on_hand'])
      .where('product_id', '=', p3.id)
      .where('warehouse_id', '=', warehouseId)
      .executeTakeFirstOrThrow();
    const expectedOnHand =
      rApprove.status === 200 ? beforeInv3.on_hand - 3 : beforeInv3.on_hand;
    expect(afterInv3.on_hand).toBe(expectedOnHand);

    await assertLedgerMatchesInventory();
  });

  test('5. A pending count from an earlier day stays listed until it is resolved', async () => {
    const headers = {
      authorization: `Bearer ${warehouseToken}`,
      'content-type': 'application/json',
    };
    const list = async (query = '') =>
      (await (
        await fetch(`${baseUrl}/stock/counts${query}`, { headers })
      ).json()) as DailyCountsResponse;
    // A product nobody has counted today
    const p = (await list()).unchecked[0]!;
    const res = await fetch(`${baseUrl}/stock/counts`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': `cnt-old-${randomUUID()}` },
      body: JSON.stringify({
        productId: p.productId,
        countedQty: p.onHand + 1,
      }),
    });
    const count = (await res.json()) as CountResponse;
    expect(count.status).toBe('pending');
    await ownerDb
      .updateTable('stock_counts')
      .set({ counted_at: new Date('2020-03-10T05:00:00Z') })
      .where('id', '=', count.id)
      .execute();

    const today = await list();
    expect(today.counts.some((c) => c.id === count.id)).toBe(true);
    // It does not count as checked today
    expect(today.unchecked.some((u) => u.productId === p.productId)).toBe(true);

    // A day before the count was made does not show it
    const earlier = await list('?date=2020-03-09');
    expect(earlier.counts.some((c) => c.id === count.id)).toBe(false);
  });
});

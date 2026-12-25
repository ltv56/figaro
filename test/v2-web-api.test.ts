import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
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
import { recordCustomerPayment } from '../src/ledger/customer-ledger.js';
import { approveOrder } from '../src/orders/approve.js';
import {
  deliverOrder,
  returnOrder,
  shipOrder,
} from '../src/orders/fulfillment.js';
import { createManualOrder } from '../src/orders/manual-order.js';

describe('v2 Web API endpoints', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let tenantDb: TenantDb;
  let appBoss: PgBoss;
  let app: INestApplication;
  let baseUrl: string;
  let tenantId: string;
  let customerId: string;
  let item: { productId: string; productUnitId: string };
  let salesToken: string;
  let warehouseToken: string;
  let accountantToken: string;
  let adminToken: string;
  const jwtSecret = 'test-secret-v2-web-api-32-chars-min!!';

  async function staffToken(
    email: string,
    role: 'sales' | 'warehouse' | 'accountant' | 'admin',
  ): Promise<string> {
    const password = 'StaffPassword#1';
    await createUser(tenantDb, { tenantId, email, password, role });
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantSlug: 'minh-an', email, password }),
    });
    return ((await res.json()) as { token: string }).token;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 8 });
    await runMigrations(ownerPool, { appPassword });
    await bootstrapPgBossOwner(container.getConnectionUri(), ownerPool);

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    appPool = createAppPool(url.toString(), { max: 12 });
    tenantDb = createTenantDb(appPool);
    appBoss = await createAppBoss(url.toString());
    tenantId = (await seedTenantA(ownerPool)).tenantId;

    const cust = await ownerPool.query<{ id: string }>(
      `SELECT id FROM customers WHERE tenant_id = $1 ORDER BY name, id LIMIT 1`,
      [tenantId],
    );
    customerId = cust.rows[0]!.id;

    const unit = await ownerPool.query<{
      productId: string;
      productUnitId: string;
    }>(
      `SELECT u.product_id AS "productId", u.id AS "productUnitId"
       FROM product_units u
       JOIN inventory i ON i.product_id = u.product_id
       JOIN price_list p ON p.product_unit_id = u.id
       JOIN customers c ON c.id = $1 AND c.tier = p.tier
       WHERE u.tenant_id = $2 AND i.on_hand - i.reserved >= u.base_qty * 10
       LIMIT 1`,
      [customerId, tenantId],
    );
    item = unit.rows[0]!;

    const dummyProvider: LlmProvider = {
      model: 'fake',
      async callStructured() {
        throw new Error('unused');
      },
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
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

    salesToken = await staffToken('sales@minhan.local', 'sales');
    warehouseToken = await staffToken('wh@minhan.local', 'warehouse');
    accountantToken = await staffToken('acc@minhan.local', 'accountant');
    adminToken = await staffToken('admin@minhan.local', 'admin');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await appBoss?.stop({ graceful: false });
    await appPool?.end();
    await ownerPool?.end();
    await container?.stop();
  });

  test('1. GET /customers returns live balanceVnd and allows sales, accountant, admin (blocks warehouse)', async () => {
    const manual = await createManualOrder(tenantDb, {
      tenantId,
      customerId,
      lines: [{ ...item, qty: 2 }],
      idempotencyKey: `ord-bal-${randomUUID()}`,
      actor: 'sales:test',
    });
    const appRes = await approveOrder(tenantDb, {
      tenantId,
      orderId: manual.orderId,
      expectedVersion: manual.version,
      idempotencyKey: `app-bal-${randomUUID()}`,
      actor: 'sales:test',
      actorRole: 'sales',
    });
    const shipRes = await shipOrder(tenantDb, {
      tenantId,
      orderId: manual.orderId,
      expectedVersion: appRes.version,
      idempotencyKey: `ship-bal-${randomUUID()}`,
      actor: 'wh:test',
    });
    const delRes = await deliverOrder(tenantDb, {
      tenantId,
      orderId: manual.orderId,
      expectedVersion: shipRes.version,
      idempotencyKey: `del-bal-${randomUUID()}`,
      actor: 'wh:test',
    });
    await recordCustomerPayment(tenantDb, {
      tenantId,
      customerId,
      amountVnd: 10_000,
      idempotencyKey: `pay-bal-${randomUUID()}`,
      note: 'partial',
      actor: 'acc:test',
    });

    const expectedDebt = delRes.totalVnd - 10_000;

    for (const token of [salesToken, accountantToken, adminToken]) {
      const res = await fetch(`${baseUrl}/customers`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        customers: Array<{ id: string; balanceVnd: number }>;
      };
      const found = body.customers.find((c) => c.id === customerId);
      expect(found?.balanceVnd).toBe(expectedDebt);
    }

    const whRes = await fetch(`${baseUrl}/customers`, {
      headers: { authorization: `Bearer ${warehouseToken}` },
    });
    expect(whRes.status).toBe(403);
  });

  test('2. Warehouse can list delivered/returned orders and stock movements without money fields', async () => {
    // Delivered order was already created in test 1; create a returned order too
    const manual = await createManualOrder(tenantDb, {
      tenantId,
      customerId,
      lines: [{ ...item, qty: 1 }],
      idempotencyKey: `ord-ret-${randomUUID()}`,
      actor: 'sales:test',
    });
    const appRes = await approveOrder(tenantDb, {
      tenantId,
      orderId: manual.orderId,
      expectedVersion: manual.version,
      idempotencyKey: `app-ret-${randomUUID()}`,
      actor: 'sales:test',
      actorRole: 'sales',
    });
    const shipRes = await shipOrder(tenantDb, {
      tenantId,
      orderId: manual.orderId,
      expectedVersion: appRes.version,
      idempotencyKey: `ship-ret-${randomUUID()}`,
      actor: 'wh:test',
    });
    await returnOrder(tenantDb, {
      tenantId,
      orderId: manual.orderId,
      expectedVersion: shipRes.version,
      idempotencyKey: `ret-${randomUUID()}`,
      actor: 'wh:test',
      reason: 'closed shop',
    });

    const delRes = await fetch(
      `${baseUrl}/fulfillment/orders?status=delivered`,
      { headers: { authorization: `Bearer ${warehouseToken}` } },
    );
    expect(delRes.status).toBe(200);
    const delText = await delRes.text();
    expect(delText).not.toMatch(/price|total|vnd|credit/i);
    const delOrders = (
      JSON.parse(delText) as { orders: Array<{ status: string }> }
    ).orders;
    expect(delOrders.length).toBeGreaterThanOrEqual(1);
    expect(delOrders[0]!.status).toBe('delivered');

    const retRes = await fetch(
      `${baseUrl}/fulfillment/orders?status=returned`,
      { headers: { authorization: `Bearer ${warehouseToken}` } },
    );
    expect(retRes.status).toBe(200);
    const retBody = (await retRes.json()) as {
      orders: Array<{ id: string; status: string }>;
    };
    expect(retBody.orders.some((o) => o.id === manual.orderId)).toBe(true);

    // Stock movements endpoint for warehouse & admin (sales forbidden)
    const movForbid = await fetch(`${baseUrl}/stock/movements`, {
      headers: { authorization: `Bearer ${salesToken}` },
    });
    expect(movForbid.status).toBe(403);

    const movRes = await fetch(
      `${baseUrl}/stock/movements?productId=${item.productId}&limit=10`,
      { headers: { authorization: `Bearer ${warehouseToken}` } },
    );
    expect(movRes.status).toBe(200);
    const movText = await movRes.text();
    expect(movText).not.toMatch(/price|total|vnd|credit/i);
    const movBody = JSON.parse(movText) as {
      movements: Array<{ productId: string; type: string; qty: number }>;
    };
    expect(movBody.movements.some((m) => m.type === 'return')).toBe(true);
    expect(movBody.movements.every((m) => m.productId === item.productId)).toBe(
      true,
    );
  });

  test('3. GET /conversations and GET /home/summary serve role-scoped data without leaking money to warehouse', async () => {
    // Conversations: sales & admin allowed, warehouse & accountant forbidden
    for (const token of [warehouseToken, accountantToken]) {
      const res = await fetch(`${baseUrl}/conversations`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(403);
    }
    const convRes = await fetch(`${baseUrl}/conversations`, {
      headers: { authorization: `Bearer ${salesToken}` },
    });
    expect(convRes.status).toBe(200);
    const convBody = (await convRes.json()) as {
      conversations: Array<{ id: string; customerName: string }>;
    };
    expect(Array.isArray(convBody.conversations)).toBe(true);

    // Home summary for each role
    const salesHome = await fetch(`${baseUrl}/home/summary`, {
      headers: { authorization: `Bearer ${salesToken}` },
    });
    expect(salesHome.status).toBe(200);
    expect(await salesHome.json()).toMatchObject({
      role: 'sales',
      metrics: {
        awaitingReviewOrders: expect.any(Number),
        openConversations: expect.any(Number),
        confirmedOrders: expect.any(Number),
      },
    });

    const whHome = await fetch(`${baseUrl}/home/summary`, {
      headers: { authorization: `Bearer ${warehouseToken}` },
    });
    expect(whHome.status).toBe(200);
    const whText = await whHome.text();
    expect(whText).not.toMatch(/price|total|vnd|credit|debt/i);
    expect(JSON.parse(whText)).toMatchObject({
      role: 'warehouse',
      metrics: {
        confirmedOrders: expect.any(Number),
        shippingOrders: expect.any(Number),
        pendingStockCounts: expect.any(Number),
        uncheckedToday: expect.any(Number),
      },
    });

    const accHome = await fetch(`${baseUrl}/home/summary`, {
      headers: { authorization: `Bearer ${accountantToken}` },
    });
    expect(accHome.status).toBe(200);
    expect(await accHome.json()).toMatchObject({
      role: 'accountant',
      metrics: {
        totalDebtVnd: expect.any(Number),
        customersWithDebt: expect.any(Number),
        customersNearLimit: expect.any(Number),
      },
    });

    const adminHome = await fetch(`${baseUrl}/home/summary`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminHome.status).toBe(200);
    expect(await adminHome.json()).toMatchObject({
      role: 'admin',
      metrics: {
        awaitingReviewOrders: expect.any(Number),
        pendingStockCounts: expect.any(Number),
        activeStaff: expect.any(Number),
        totalDebtVnd: expect.any(Number),
        aiEnabled: expect.any(Boolean),
      },
    });
  });
});

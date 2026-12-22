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
import { signToken } from '../src/api/auth.js';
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

interface ShipOrder {
  id: string;
  status: string;
  version: number;
  customerName: string;
  customerPhone: string;
  lines: {
    productId: string;
    sku: string;
    productName: string;
    unitName: string;
    baseQty: number;
    qty: number;
  }[];
}

const MONEY = /price|total|vnd|credit/i;

describe('Warehouse read access', () => {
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
  let sales: string;
  let warehouse: string;
  const jwtSecret = 'test-secret-warehouse-at-least-32-chars!';

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 8 });
    await runMigrations(ownerPool, { appPassword });
    await bootstrapPgBossOwner(container.getConnectionUri(), ownerPool);

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    appPool = createAppPool(url.toString(), { max: 10 });
    tenantDb = createTenantDb(appPool);
    appBoss = await createAppBoss(url.toString());
    tenantId = (await seedTenantA(ownerPool)).tenantId;

    const customer = await ownerPool.query<{ id: string }>(
      `SELECT id FROM customers WHERE tenant_id = $1 AND credit_limit_vnd IS NULL LIMIT 1`,
      [tenantId],
    );
    customerId = customer.rows[0]!.id;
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

    sales = await staffToken(tenantId, 'minh-an', 'sales');
    warehouse = await staffToken(tenantId, 'minh-an', 'warehouse');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await appBoss?.stop({ graceful: false });
    await appPool?.end();
    await ownerPool?.end();
    await container?.stop();
  });

  const api = (
    method: string,
    path: string,
    token: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  async function staffToken(
    tenant: string,
    slug: string,
    role: 'sales' | 'warehouse' | 'accountant',
  ) {
    const email = `${role}@${slug}.local`;
    const password = 'StaffPassword#1';
    await createUser(tenantDb, { tenantId: tenant, email, password, role });
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantSlug: slug, email, password }),
    });
    return ((await res.json()) as { token: string }).token;
  }

  async function newOrder(qty: number) {
    const res = await api(
      'POST',
      '/orders',
      sales,
      { customerId, lines: [{ ...item, qty }] },
      { 'idempotency-key': randomUUID() },
    );
    return ((await res.json()) as { orderId: string }).orderId;
  }

  const step = (
    orderId: string,
    action: 'approve' | 'ship',
    token: string,
    version: number,
  ) =>
    api(
      'POST',
      `/orders/${orderId}/${action}`,
      token,
      {},
      {
        'idempotency-key': randomUUID(),
        'if-match': String(version),
      },
    );

  async function queue(token: string, query = '') {
    const res = await api('GET', `/fulfillment/orders${query}`, token);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(MONEY);
    return (JSON.parse(text) as { orders: ShipOrder[] }).orders;
  }

  test('the warehouse sees approved orders, oldest first, and can ship from the list', async () => {
    const first = await newOrder(2);
    const second = await newOrder(3);
    const unapproved = await newOrder(1);
    expect((await step(second, 'approve', sales, 1)).status).toBe(200);
    expect((await step(first, 'approve', sales, 1)).status).toBe(200);

    const toShip = await queue(warehouse);
    expect(toShip.map((o) => o.id)).toEqual([second, first]);
    expect(toShip.map((o) => o.id)).not.toContain(unapproved);
    const order = toShip[1]!;
    expect(order).toMatchObject({ status: 'confirmed', version: 2 });
    expect(order.customerName).toBeTruthy();
    expect(order.customerPhone).toBeTruthy();
    expect(order.lines).toEqual([
      expect.objectContaining({ productId: item.productId, qty: 2 }),
    ]);
    expect(order.lines[0]!.sku).toBeTruthy();
    expect(order.lines[0]!.unitName).toBeTruthy();
    expect(order.lines[0]!.baseQty).toBeGreaterThan(0);

    expect((await queue(warehouse, '?limit=1&offset=1'))[0]!.id).toBe(first);

    expect((await step(first, 'ship', warehouse, order.version)).status).toBe(
      200,
    );
    expect((await queue(warehouse)).map((o) => o.id)).toEqual([second]);
    expect(await queue(warehouse, '?status=shipping')).toEqual([
      expect.objectContaining({ id: first, version: 3 }),
    ]);
  });

  test('other roles are refused and a bad query is rejected', async () => {
    const accountant = await staffToken(tenantId, 'minh-an', 'accountant');
    const customer = signToken(
      { sub: 'customer', tenantId, role: 'customer', customerId },
      { secret: jwtSecret },
    );
    for (const token of [sales, accountant, customer]) {
      const res = await api('GET', '/fulfillment/orders', token);
      expect(res.status).toBe(403);
    }
    for (const query of ['?status=awaiting_review', '?limit=0']) {
      const res = await api('GET', `/fulfillment/orders${query}`, warehouse);
      expect(res.status).toBe(400);
    }
  });

  test('another tenant warehouse sees none of these orders', async () => {
    const other = await ownerPool.query<{ id: string }>(
      `INSERT INTO tenants (slug, name) VALUES ('other', 'Other') RETURNING id`,
    );
    const token = await staffToken(other.rows[0]!.id, 'other', 'warehouse');
    expect(await queue(token)).toEqual([]);
    expect(await queue(token, '?status=shipping')).toEqual([]);
  });

  interface Product {
    id: string;
    units: { pricesByTier?: Record<string, number> }[];
    stock: {
      warehouseId: string;
      warehouseName: string;
      onHand: number;
      reserved: number;
    }[];
  }

  async function products(token: string) {
    const res = await api('GET', '/products', token);
    expect(res.status).toBe(200);
    const text = await res.text();
    return {
      text,
      products: (JSON.parse(text) as { products: Product[] }).products,
    };
  }

  async function stockOfItem(token: string) {
    const list = (await products(token)).products;
    return list.find((p) => p.id === item.productId)!.stock;
  }

  async function inventory() {
    const res = await ownerPool.query<{ onHand: string; reserved: string }>(
      `SELECT on_hand AS "onHand", reserved FROM inventory
       WHERE tenant_id = $1 AND product_id = $2`,
      [tenantId, item.productId],
    );
    return {
      onHand: Number(res.rows[0]!.onHand),
      reserved: Number(res.rows[0]!.reserved),
    };
  }

  test('the warehouse sees stock that follows approve and ship, without prices', async () => {
    const before = await inventory();
    const orderId = await newOrder(1);
    expect((await step(orderId, 'approve', sales, 1)).status).toBe(200);

    const reserved = await inventory();
    expect(reserved.reserved).toBeGreaterThan(before.reserved);
    expect(await stockOfItem(warehouse)).toEqual([
      expect.objectContaining(reserved),
    ]);
    expect((await stockOfItem(warehouse))[0]!.warehouseName).toBeTruthy();

    expect((await step(orderId, 'ship', warehouse, 2)).status).toBe(200);
    const shipped = await inventory();
    expect(shipped.onHand).toBeLessThan(reserved.onHand);
    expect(await stockOfItem(warehouse)).toEqual([
      expect.objectContaining(shipped),
    ]);

    expect((await products(warehouse)).text).not.toMatch(MONEY);
    const forSales = await products(sales);
    expect(
      forSales.products.some((p) =>
        p.units.some((u) => Object.keys(u.pricesByTier ?? {}).length > 0),
      ),
    ).toBe(true);
  });

  test('another tenant warehouse sees none of these products', async () => {
    const other = await ownerPool.query<{ id: string }>(
      `INSERT INTO tenants (slug, name) VALUES ('third', 'Third') RETURNING id`,
    );
    const token = await staffToken(other.rows[0]!.id, 'third', 'warehouse');
    expect((await products(token)).products).toEqual([]);
  });
});

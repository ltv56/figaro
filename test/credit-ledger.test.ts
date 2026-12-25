import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Kysely, PostgresDialect } from 'kysely';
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
  getCustomerLedger,
  recordCustomerPayment,
} from '../src/ledger/customer-ledger.js';
import { approveOrder } from '../src/orders/approve.js';
import { deliverOrder, shipOrder } from '../src/orders/fulfillment.js';
import { createManualOrder } from '../src/orders/manual-order.js';

describe('Customer Ledger & Invariants 10-11: delivery debits, idempotent payments, append-only ledger', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let ownerDb: Kysely<Database>;
  let tenantDb: TenantDb;
  let appBoss: PgBoss;
  let app: INestApplication;
  let baseUrl: string;
  let tenantId: string;
  let customerId: string;
  let customerTier: string;
  let productId: string;
  let unitId: string;
  let unitPrice: number;
  let accountantToken: string;
  let salesToken: string;
  let warehouseToken: string;
  const jwtSecret = 'test-secret-credit-ledger-32-chars-min!!';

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
    appPool = createAppPool(appUri, { max: 20 });
    tenantDb = createTenantDb(appPool);
    appBoss = await createAppBoss(appUri);

    const seeded = await seedTenantA(ownerPool);
    tenantId = seeded.tenantId;

    const customer = await ownerDb
      .selectFrom('customers')
      .select(['id', 'tier'])
      .where('tenant_id', '=', tenantId)
      .limit(1)
      .executeTakeFirstOrThrow();
    customerId = customer.id;
    customerTier = customer.tier;

    const unit = await ownerDb
      .selectFrom('product_units')
      .innerJoin('products', 'products.id', 'product_units.product_id')
      .innerJoin('price_list', 'price_list.product_unit_id', 'product_units.id')
      .select([
        'products.id as product_id',
        'product_units.id as unit_id',
        'price_list.price_vnd',
      ])
      .where('product_units.tenant_id', '=', tenantId)
      .where('product_units.is_default', '=', true)
      .where('price_list.tier', '=', customer.tier)
      .limit(1)
      .executeTakeFirstOrThrow();
    productId = unit.product_id;
    unitId = unit.unit_id;
    unitPrice = Number(unit.price_vnd);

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

    for (const [email, password, role] of [
      ['acc@minhan.local', 'AccountantPass#1', 'accountant'],
      ['sales@minhan.local', 'SalesPassword#1', 'sales'],
      ['wh@minhan.local', 'WarehousePass#1', 'warehouse'],
    ] as const) {
      await createUser(tenantDb, { tenantId, email, password, role });
    }

    const login = async (email: string, password: string) =>
      (
        (await (
          await fetch(`${baseUrl}/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ tenantSlug: 'minh-an', email, password }),
          })
        ).json()) as { token: string }
      ).token;

    accountantToken = await login('acc@minhan.local', 'AccountantPass#1');
    salesToken = await login('sales@minhan.local', 'SalesPassword#1');
    warehouseToken = await login('wh@minhan.local', 'WarehousePass#1');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await appBoss?.stop({ graceful: false });
    await appPool?.end();
    await ownerDb?.destroy();
    await container?.stop();
  });

  test('1. Delivering an order records a delivery debit; role checks enforce accountant/sales/warehouse boundaries', async () => {
    expect(typeof getCustomerLedger).toBe('function');
    expect(typeof recordCustomerPayment).toBe('function');

    const created = await createManualOrder(tenantDb, {
      tenantId,
      customerId,
      lines: [{ productId, productUnitId: unitId, qty: 4 }],
      idempotencyKey: `ord-led-${randomUUID()}`,
      actor: 'sales:1',
    });
    const approved = await approveOrder(tenantDb, {
      tenantId,
      orderId: created.orderId,
      expectedVersion: created.version,
      idempotencyKey: `app-led-${randomUUID()}`,
      actor: 'sales:1',
    });
    const shipped = await shipOrder(tenantDb, {
      tenantId,
      orderId: approved.orderId,
      expectedVersion: approved.version,
      idempotencyKey: `ship-led-${randomUUID()}`,
      actor: 'wh:1',
    });
    await deliverOrder(tenantDb, {
      tenantId,
      orderId: shipped.orderId,
      expectedVersion: shipped.version,
      idempotencyKey: `del-led-${randomUUID()}`,
      actor: 'wh:1',
    });

    // Warehouse cannot view ledger (403)
    const whRes = await fetch(`${baseUrl}/customers/${customerId}/ledger`, {
      headers: { authorization: `Bearer ${warehouseToken}` },
    });
    expect(whRes.status).toBe(403);

    // Sales can view ledger (200) but cannot record payment (403)
    const salesLedger = await fetch(
      `${baseUrl}/customers/${customerId}/ledger`,
      { headers: { authorization: `Bearer ${salesToken}` } },
    );
    expect(salesLedger.status).toBe(200);
    const ledgerBody = (await salesLedger.json()) as {
      balanceVnd: number;
      entries: Array<{
        type: string;
        amountVnd: number;
        orderId: string | null;
      }>;
    };
    expect(ledgerBody.balanceVnd).toBe(unitPrice * 4);
    expect(ledgerBody.entries).toHaveLength(1);
    expect(ledgerBody.entries[0]?.type).toBe('delivery');
    expect(ledgerBody.entries[0]?.orderId).toBe(created.orderId);

    const salesPay = await fetch(
      `${baseUrl}/customers/${customerId}/payments`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${salesToken}`,
          'content-type': 'application/json',
          'idempotency-key': `pay-forbid-${randomUUID()}`,
        },
        body: JSON.stringify({ amountVnd: 10_000 }),
      },
    );
    expect(salesPay.status).toBe(403);
  });

  test('2. Invariant 10: 20 parallel identical payment requests create exactly 1 ledger row', async () => {
    const sharedKey = `bank-tx-${randomUUID()}`;
    const paymentAmount = unitPrice * 2;

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        fetch(`${baseUrl}/customers/${customerId}/payments`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accountantToken}`,
            'content-type': 'application/json',
            'idempotency-key': sharedKey,
          },
          body: JSON.stringify({
            amountVnd: paymentAmount,
            note: 'CK Vietcombank',
          }),
        }),
      ),
    );

    for (const r of responses) {
      expect(r.status).toBe(201);
    }

    const ledger = await getCustomerLedger(tenantDb, { tenantId, customerId });
    const paymentEntries = ledger.entries.filter((e) => e.type === 'payment');
    expect(paymentEntries).toHaveLength(1);
    expect(paymentEntries[0]?.amountVnd).toBe(-paymentAmount);
    expect(ledger.balanceVnd).toBe(unitPrice * 4 - paymentAmount);

    // Same key with different amount returns 422
    const mismatch = await fetch(
      `${baseUrl}/customers/${customerId}/payments`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accountantToken}`,
          'content-type': 'application/json',
          'idempotency-key': sharedKey,
        },
        body: JSON.stringify({ amountVnd: paymentAmount + 1_000 }),
      },
    );
    expect(mismatch.status).toBe(422);
  });

  test('3. Invariant 11: customer_ledger is append-only (figaro_app cannot UPDATE or DELETE)', async () => {
    const ledger = await getCustomerLedger(tenantDb, { tenantId, customerId });
    const entryId = ledger.entries[0]!.id;

    await expect(
      tenantDb.withTenant(tenantId, (trx) =>
        trx
          .updateTable('customer_ledger')
          .set({ amount_vnd: 1 })
          .where('id', '=', entryId)
          .execute(),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      tenantDb.withTenant(tenantId, (trx) =>
        trx.deleteFrom('customer_ledger').where('id', '=', entryId).execute(),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  test('4. Invariant 9: 10 concurrent approvals for a customer with credit limit for 3 allow exactly 3; admin override requires reason', async () => {
    const freshCustomer = await ownerDb
      .insertInto('customers')
      .values({
        tenant_id: tenantId,
        name: 'Quán Hạn Mức Test',
        phone: `0999${Math.floor(100000 + Math.random() * 899999)}`,
        tier: customerTier,
        channel_user_id: null,
        credit_limit_vnd: unitPrice * 3,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    await ownerDb
      .updateTable('inventory')
      .set({ on_hand: 1000 })
      .where('tenant_id', '=', tenantId)
      .where('product_id', '=', productId)
      .execute();

    const orderIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const ord = await createManualOrder(tenantDb, {
        tenantId,
        customerId: freshCustomer.id,
        lines: [{ productId, productUnitId: unitId, qty: 1 }],
        idempotencyKey: `cl-ord-${i}-${randomUUID()}`,
        actor: 'sales:cl',
      });
      orderIds.push(ord.orderId);
    }

    const results = await Promise.allSettled(
      orderIds.map((id, i) =>
        approveOrder(tenantDb, {
          tenantId,
          orderId: id,
          expectedVersion: 1,
          idempotencyKey: `cl-app-${i}-${randomUUID()}`,
          actor: 'sales:cl',
        }),
      ),
    );

    const succeeded = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(succeeded).toHaveLength(3);
    expect(failed).toHaveLength(7);

    const remaining = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('orders')
        .select(['id', 'version'])
        .where('customer_id', '=', freshCustomer.id)
        .where('status', '=', 'awaiting_review')
        .limit(1)
        .executeTakeFirstOrThrow(),
    );

    const salesOver = await fetch(`${baseUrl}/orders/${remaining.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${salesToken}`,
        'idempotency-key': `ov-sales-${randomUUID()}`,
        'if-match': String(remaining.version),
      },
    });
    expect(salesOver.status).toBe(409);
    const overBody = (await salesOver.json()) as {
      creditLimitVnd?: number;
      projectedExposureVnd?: number;
    };
    expect(overBody.creditLimitVnd).toBe(unitPrice * 3);
    expect(overBody.projectedExposureVnd).toBe(unitPrice * 4);

    const salesTryOverride = await fetch(
      `${baseUrl}/orders/${remaining.id}/approve`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${salesToken}`,
          'content-type': 'application/json',
          'idempotency-key': `ov-sales2-${randomUUID()}`,
          'if-match': String(remaining.version),
        },
        body: JSON.stringify({
          overrideCreditLimit: true,
          overrideReason: 'trying to bypass',
        }),
      },
    );
    expect(salesTryOverride.status).toBe(403);

    await createUser(tenantDb, {
      tenantId,
      email: 'admin-cl@minhan.local',
      password: 'AdminPassword#123',
      role: 'admin',
    });
    const adminToken = (
      (await (
        await fetch(`${baseUrl}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tenantSlug: 'minh-an',
            email: 'admin-cl@minhan.local',
            password: 'AdminPassword#123',
          }),
        })
      ).json()) as { token: string }
    ).token;

    const adminNoReason = await fetch(
      `${baseUrl}/orders/${remaining.id}/approve`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminToken}`,
          'content-type': 'application/json',
          'idempotency-key': `ov-adm1-${randomUUID()}`,
          'if-match': String(remaining.version),
        },
        body: JSON.stringify({ overrideCreditLimit: true }),
      },
    );
    expect(adminNoReason.status).toBe(400);

    const adminOk = await fetch(`${baseUrl}/orders/${remaining.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/json',
        'idempotency-key': `ov-adm2-${randomUUID()}`,
        'if-match': String(remaining.version),
      },
      body: JSON.stringify({
        overrideCreditLimit: true,
        overrideReason: 'khách VIP cam kết thanh toán cuối tuần',
      }),
    });
    expect(adminOk.status).toBe(200);

    const audit = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('audit_events')
        .select(['payload'])
        .where('order_id', '=', remaining.id)
        .where('type', '=', 'order.approved')
        .executeTakeFirstOrThrow(),
    );
    expect(audit.payload['creditLimitOverride']).toMatchObject({
      reason: 'khách VIP cam kết thanh toán cuối tuần',
    });
  });

  test('5. An admin demoted to sales loses the credit override before the token expires', async () => {
    const admin = await createUser(tenantDb, {
      tenantId,
      email: 'demoted@minhan.local',
      password: 'AdminPassword#123',
      role: 'admin',
    });
    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tenantSlug: 'minh-an',
        email: 'demoted@minhan.local',
        password: 'AdminPassword#123',
      }),
    });
    const { token } = (await login.json()) as { token: string };

    const customer = await ownerDb
      .insertInto('customers')
      .values({
        tenant_id: tenantId,
        name: 'Quán Hết Hạn Mức',
        phone: `098${randomUUID().slice(0, 7)}`,
        tier: customerTier,
        channel_user_id: null,
        credit_limit_vnd: 1,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    const order = await createManualOrder(tenantDb, {
      tenantId,
      customerId: customer.id,
      lines: [{ productId, productUnitId: unitId, qty: 1 }],
      idempotencyKey: `demoted-${randomUUID()}`,
      actor: 'sales:1',
    });

    await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .updateTable('users')
        .set({ role: 'sales' })
        .where('id', '=', admin.id)
        .execute(),
    );

    const res = await fetch(`${baseUrl}/orders/${order.orderId}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': `demoted-app-${randomUUID()}`,
        'if-match': '1',
      },
      body: JSON.stringify({
        overrideCreditLimit: true,
        overrideReason: 'khách quen',
      }),
    });
    expect(res.status).toBe(403);
  });

  test('6. A payment too large to sum safely is rejected', async () => {
    const res = await fetch(`${baseUrl}/customers/${customerId}/payments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accountantToken}`,
        'content-type': 'application/json',
        'idempotency-key': `huge-${randomUUID()}`,
      },
      body: JSON.stringify({ amountVnd: Number.MAX_SAFE_INTEGER }),
    });
    expect(res.status).toBe(400);
  });

  // The approval sums debt and open orders in two statements, so a delivery must not land in between
  test('7. A delivery waits while an approval holds the customer row', async () => {
    const created = await createManualOrder(tenantDb, {
      tenantId,
      customerId,
      lines: [{ productId, productUnitId: unitId, qty: 1 }],
      idempotencyKey: `ord-lock-${randomUUID()}`,
      actor: 'sales:1',
    });
    const approved = await approveOrder(tenantDb, {
      tenantId,
      orderId: created.orderId,
      expectedVersion: created.version,
      idempotencyKey: `app-lock-${randomUUID()}`,
      actor: 'admin:1',
      actorRole: 'admin',
      overrideCreditLimit: true,
      overrideReason: 'test',
    });
    const shipped = await shipOrder(tenantDb, {
      tenantId,
      orderId: approved.orderId,
      expectedVersion: approved.version,
      idempotencyKey: `ship-lock-${randomUUID()}`,
      actor: 'wh:1',
    });

    const holder = await ownerPool.connect();
    let delivered = false;
    let delivery: Promise<void>;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM customers WHERE id = $1 FOR UPDATE', [
        customerId,
      ]);
      delivery = deliverOrder(tenantDb, {
        tenantId,
        orderId: shipped.orderId,
        expectedVersion: shipped.version,
        idempotencyKey: `del-lock-${randomUUID()}`,
        actor: 'wh:1',
      }).then(() => {
        delivered = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(delivered).toBe(false);
    } finally {
      await holder.query('COMMIT');
      holder.release();
    }
    await delivery;
    expect(delivered).toBe(true);
  });
});

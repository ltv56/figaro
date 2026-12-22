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
import { approveOrder } from '../src/orders/approve.js';
import { cancelOrder } from '../src/orders/cancel.js';
import { shipOrder } from '../src/orders/fulfillment.js';
import { createManualOrder } from '../src/orders/manual-order.js';

describe('Fulfillment & Invariant 7: an order ships once', () => {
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
      email: 'sales@minhan.local',
      password: 'SalesPassword#1',
      role: 'sales',
    });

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
});

import { randomUUID } from 'node:crypto';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { customerConfirmOrder } from '../src/conversation/worker.js';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { seedTenantA } from '../src/db/seed.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';
import { searchProducts } from '../src/matching/search.js';
import {
  approveOrder,
  IdempotencyKeyMismatchError,
  InsufficientStockError,
} from '../src/orders/approve.js';
import { cancelOrder } from '../src/orders/cancel.js';
import { salesEditOrderLine } from '../src/orders/sales-actions.js';
import { OrderConflictError } from '../src/orders/state-machine.js';

describe('Order approval, inventory reservation, cancel, and concurrency invariants', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let tenantDb: TenantDb;
  let tenantId: string;
  let warehouseId: string;

  async function createCustomer(tag: string): Promise<string> {
    return tenantDb.withTenant(tenantId, async (trx) => {
      const c = await trx
        .insertInto('customers')
        .values({
          tenant_id: tenantId,
          name: `Cust ${tag}`,
          phone: `098${tag.slice(0, 7)}`,
          tier: 'wholesale',
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      return c.id;
    });
  }

  async function createTestProduct(
    sku: string,
    onHand: number,
    units: Array<{ name: string; baseQty: number; price: number }>,
  ) {
    return tenantDb.withTenant(tenantId, async (trx) => {
      const p = await trx
        .insertInto('products')
        .values({
          tenant_id: tenantId,
          sku,
          name: `Product ${sku}`,
          name_norm: `product ${sku.toLowerCase()}`,
          category: 'test',
          active: true,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();

      const unitIds: Record<string, string> = {};
      for (let i = 0; i < units.length; i++) {
        const u = units[i]!;
        const inserted = await trx
          .insertInto('product_units')
          .values({
            tenant_id: tenantId,
            product_id: p.id,
            unit_name: u.name,
            base_qty: u.baseQty,
            is_default: i === 0,
          })
          .returning(['id'])
          .executeTakeFirstOrThrow();
        unitIds[u.name] = inserted.id;

        await trx
          .insertInto('price_list')
          .values({
            tenant_id: tenantId,
            product_unit_id: inserted.id,
            tier: 'wholesale',
            price_vnd: u.price,
            valid_from: new Date('2026-01-01T00:00:00Z'),
          })
          .execute();
      }

      await trx
        .insertInto('inventory')
        .values({
          tenant_id: tenantId,
          product_id: p.id,
          warehouse_id: warehouseId,
          on_hand: onHand,
          reserved: 0,
        })
        .execute();

      return { productId: p.id, unitIds };
    });
  }

  async function createOrderReadyForReview(
    customerId: string,
    lines: Array<{
      productUnitId: string;
      qty: number;
      unitPriceVnd: number;
      rawText?: string;
      productQuery?: string;
    }>,
    status: 'awaiting_review' | 'awaiting_customer' = 'awaiting_review',
  ): Promise<{ orderId: string; version: number; conversationId: string }> {
    return tenantDb.withTenant(tenantId, async (trx) => {
      const conv = await trx
        .insertInto('conversations')
        .values({
          tenant_id: tenantId,
          customer_id: customerId,
          state: status,
          bot_paused: false,
          last_processed_seq: 1,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();

      const totalVnd = lines.reduce(
        (sum, l) => sum + l.qty * l.unitPriceVnd,
        0,
      );
      const order = await trx
        .insertInto('orders')
        .values({
          tenant_id: tenantId,
          conversation_id: conv.id,
          customer_id: customerId,
          status,
          total_vnd: totalVnd,
          idempotency_key: `${conv.id}:${randomUUID()}`,
          version: 1,
        })
        .returning(['id', 'version'])
        .executeTakeFirstOrThrow();

      for (let i = 0; i < lines.length; i++) {
        const l = lines[i]!;
        await trx
          .insertInto('order_lines')
          .values({
            tenant_id: tenantId,
            order_id: order.id,
            line_no: i + 1,
            raw_text: l.rawText ?? `line ${i + 1}`,
            product_query: l.productQuery ?? null,
            product_unit_id: l.productUnitId,
            qty: l.qty,
            unit_price_vnd: l.unitPriceVnd,
            match_status: 'auto_accept',
            match_score: 1.0,
            candidates: null,
          })
          .execute();
      }

      return {
        orderId: order.id,
        version: order.version,
        conversationId: conv.id,
      };
    });
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 10 });
    await runMigrations(ownerPool, { appPassword });

    const seeded = await seedTenantA(ownerPool);
    tenantId = seeded.tenantId;
    warehouseId = seeded.warehouseId;

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;

    // Large real connection pool for genuine concurrent Postgres testing
    tenantDb = createTenantDb(createAppPool(url.toString(), { max: 40 }));
  });

  afterAll(async () => {
    await tenantDb?.close();
    await ownerPool?.end();
    await container?.stop();
  });

  test('1. 50 concurrent orders fighting for 10 units: exactly 10 succeed, reserved === 10, sum(reservations) === 10', async () => {
    const prod = await createTestProduct('RACE-10', 10, [
      { name: 'bịch', baseQty: 1, price: 40_000 },
    ]);
    const custId = await createCustomer('1000001');

    const orders = await Promise.all(
      Array.from({ length: 50 }, () =>
        createOrderReadyForReview(custId, [
          {
            productUnitId: prod.unitIds['bịch']!,
            qty: 1,
            unitPriceVnd: 40_000,
          },
        ]),
      ),
    );

    const settled = await Promise.allSettled(
      orders.map((o, idx) =>
        approveOrder(tenantDb, {
          tenantId,
          orderId: o.orderId,
          expectedVersion: o.version,
          idempotencyKey: `race50-${idx}-${randomUUID()}`,
          actor: 'sales:linh',
        }),
      ),
    );

    const succeeded = settled.filter((r) => r.status === 'fulfilled');
    const failed = settled.filter((r) => r.status === 'rejected');

    expect(succeeded).toHaveLength(10);
    expect(failed).toHaveLength(40);
    for (const f of failed) {
      expect(f.reason).toBeInstanceOf(InsufficientStockError);
    }

    const stats = await tenantDb.withTenant(tenantId, async (trx) => {
      const inv = await trx
        .selectFrom('inventory')
        .select(['on_hand', 'reserved'])
        .where('product_id', '=', prod.productId)
        .where('warehouse_id', '=', warehouseId)
        .executeTakeFirstOrThrow();

      const resSum = await sql<{ total: number }>`
        SELECT COALESCE(SUM(qty), 0)::bigint AS total
        FROM stock_reservations
        WHERE product_id = ${prod.productId}::uuid
          AND warehouse_id = ${warehouseId}::uuid
          AND released_at IS NULL
      `.execute(trx);

      return { inv, totalReserved: resSum.rows[0]?.total ?? -1 };
    });

    expect(stats.inv.reserved).toBe(10);
    expect(stats.inv.reserved).toBeLessThanOrEqual(stats.inv.on_hand);
    expect(stats.totalReserved).toBe(10);
  });

  test('2. two salespeople approving the same order concurrently with different keys: one 200, one 409, reserved once', async () => {
    const prod = await createTestProduct('DBL-APPR', 50, [
      { name: 'bịch', baseQty: 1, price: 30_000 },
    ]);
    const custId = await createCustomer('1000002');
    const order = await createOrderReadyForReview(custId, [
      { productUnitId: prod.unitIds['bịch']!, qty: 4, unitPriceVnd: 30_000 },
    ]);

    const [r1, r2] = await Promise.allSettled([
      approveOrder(tenantDb, {
        tenantId,
        orderId: order.orderId,
        expectedVersion: order.version,
        idempotencyKey: `key-a-${randomUUID()}`,
        actor: 'sales:linh',
      }),
      approveOrder(tenantDb, {
        tenantId,
        orderId: order.orderId,
        expectedVersion: order.version,
        idempotencyKey: `key-b-${randomUUID()}`,
        actor: 'sales:minh',
      }),
    ]);

    const ok = [r1, r2].filter((r) => r.status === 'fulfilled');
    const err = [r1, r2].filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(err).toHaveLength(1);
    expect(err[0]?.reason).toBeInstanceOf(OrderConflictError);

    const inv = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('inventory')
        .select(['reserved'])
        .where('product_id', '=', prod.productId)
        .executeTakeFirstOrThrow(),
    );
    expect(inv.reserved).toBe(4);
  });

  test('3. 10 parallel requests with the SAME Idempotency-Key return identical response and reserve once; different payload returns 422', async () => {
    const prod = await createTestProduct('IDEM-10', 50, [
      { name: 'bịch', baseQty: 1, price: 20_000 },
    ]);
    const custId = await createCustomer('1000003');
    const order = await createOrderReadyForReview(custId, [
      { productUnitId: prod.unitIds['bịch']!, qty: 3, unitPriceVnd: 20_000 },
    ]);
    const sameKey = `idem-${randomUUID()}`;

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        approveOrder(tenantDb, {
          tenantId,
          orderId: order.orderId,
          expectedVersion: order.version,
          idempotencyKey: sameKey,
          actor: 'sales:linh',
        }),
      ),
    );

    for (const r of results) {
      expect(r.orderId).toBe(order.orderId);
      expect(r.status).toBe('confirmed');
      expect(r.version).toBe(2);
      expect(r.totalVnd).toBe(60_000);
    }

    const inv = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('inventory')
        .select(['reserved'])
        .where('product_id', '=', prod.productId)
        .executeTakeFirstOrThrow(),
    );
    expect(inv.reserved).toBe(3);

    // Same key + different request payload (different expectedVersion) -> 422
    await expect(
      approveOrder(tenantDb, {
        tenantId,
        orderId: order.orderId,
        expectedVersion: 99,
        idempotencyKey: sameKey,
        actor: 'sales:linh',
      }),
    ).rejects.toBeInstanceOf(IdempotencyKeyMismatchError);
  });

  test('4. Order A (X, Y) and Order B (Y, X) approved concurrently across 10 rounds produce zero deadlocks', async () => {
    const prodX = await createTestProduct('DL-X', 200, [
      { name: 'chai', baseQty: 1, price: 50_000 },
    ]);
    const prodY = await createTestProduct('DL-Y', 200, [
      { name: 'chai', baseQty: 1, price: 50_000 },
    ]);
    const custId = await createCustomer('1000004');

    for (let round = 0; round < 10; round++) {
      const orderA = await createOrderReadyForReview(custId, [
        { productUnitId: prodX.unitIds['chai']!, qty: 1, unitPriceVnd: 50_000 },
        { productUnitId: prodY.unitIds['chai']!, qty: 1, unitPriceVnd: 50_000 },
      ]);
      const orderB = await createOrderReadyForReview(custId, [
        { productUnitId: prodY.unitIds['chai']!, qty: 1, unitPriceVnd: 50_000 },
        { productUnitId: prodX.unitIds['chai']!, qty: 1, unitPriceVnd: 50_000 },
      ]);

      const [resA, resB] = await Promise.all([
        approveOrder(tenantDb, {
          tenantId,
          orderId: orderA.orderId,
          expectedVersion: orderA.version,
          idempotencyKey: `dl-a-${round}-${randomUUID()}`,
          actor: 'sales:linh',
        }),
        approveOrder(tenantDb, {
          tenantId,
          orderId: orderB.orderId,
          expectedVersion: orderB.version,
          idempotencyKey: `dl-b-${round}-${randomUUID()}`,
          actor: 'sales:minh',
        }),
      ]);
      expect(resA.status).toBe('confirmed');
      expect(resB.status).toBe('confirmed');
    }

    const inv = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('inventory')
        .select(['product_id', 'reserved'])
        .where('product_id', 'in', [prodX.productId, prodY.productId])
        .execute(),
    );
    for (const row of inv) {
      expect(row.reserved).toBe(20);
    }
  });

  test('5. multi-unit aggregation + partial out-of-stock rolls back everything including idempotency key', async () => {
    const prodOk = await createTestProduct('AGG-OK', 100, [
      { name: 'hũ', baseQty: 1, price: 90_000 },
      { name: 'thùng', baseQty: 12, price: 1_000_000 },
    ]);
    const prodShort = await createTestProduct('AGG-SHORT', 2, [
      { name: 'hũ', baseQty: 1, price: 90_000 },
    ]);
    const custId = await createCustomer('1000005');

    // Order has 1 thùng (12) + 3 hũ (3) = 15 of prodOk, plus 5 of prodShort (only 2 on_hand!)
    const order = await createOrderReadyForReview(custId, [
      {
        productUnitId: prodOk.unitIds['thùng']!,
        qty: 1,
        unitPriceVnd: 1_000_000,
      },
      { productUnitId: prodOk.unitIds['hũ']!, qty: 3, unitPriceVnd: 90_000 },
      { productUnitId: prodShort.unitIds['hũ']!, qty: 5, unitPriceVnd: 90_000 },
    ]);

    const retryKey = `restock-${randomUUID()}`;
    await expect(
      approveOrder(tenantDb, {
        tenantId,
        orderId: order.orderId,
        expectedVersion: order.version,
        idempotencyKey: retryKey,
        actor: 'sales:linh',
      }),
    ).rejects.toBeInstanceOf(InsufficientStockError);

    // Nothing reserved on prodOk!
    const midInv = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('inventory')
        .select(['reserved'])
        .where('product_id', '=', prodOk.productId)
        .executeTakeFirstOrThrow(),
    );
    expect(midInv.reserved).toBe(0);

    // Restock prodShort and retry with the SAME idempotencyKey -> must succeed!
    await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .updateTable('inventory')
        .set({ on_hand: 20 })
        .where('product_id', '=', prodShort.productId)
        .execute(),
    );

    const ok = await approveOrder(tenantDb, {
      tenantId,
      orderId: order.orderId,
      expectedVersion: order.version,
      idempotencyKey: retryKey,
      actor: 'sales:linh',
    });
    expect(ok.status).toBe('confirmed');

    // Verify 1 thùng + 3 hũ aggregated into ONE reservation of 15 base units
    const resRows = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('stock_reservations')
        .select(['product_id', 'qty'])
        .where('order_id', '=', order.orderId)
        .execute(),
    );
    const okRow = resRows.find((r) => r.product_id === prodOk.productId);
    expect(okRow?.qty).toBe(15);
  });

  test('6. double concurrent cancel releases stock once; interleaved approve/cancel keeps reserved === sum(unreleased)', async () => {
    const prod = await createTestProduct('CXL-INV', 100, [
      { name: 'bịch', baseQty: 1, price: 40_000 },
    ]);
    const custId = await createCustomer('1000006');

    const order = await createOrderReadyForReview(custId, [
      { productUnitId: prod.unitIds['bịch']!, qty: 7, unitPriceVnd: 40_000 },
    ]);
    await approveOrder(tenantDb, {
      tenantId,
      orderId: order.orderId,
      expectedVersion: order.version,
      idempotencyKey: `cxl-appr-${randomUUID()}`,
      actor: 'sales:linh',
    });

    // Customer cannot cancel after confirmed -> 409 AND audit trace committed for sales
    await expect(
      cancelOrder(tenantDb, {
        tenantId,
        orderId: order.orderId,
        actor: `customer:${custId}`,
        actorRole: 'customer',
        customerId: custId,
      }),
    ).rejects.toBeInstanceOf(OrderConflictError);

    const blockedAudit = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('audit_events')
        .select(['type'])
        .where('order_id', '=', order.orderId)
        .where('type', '=', 'order.customer_cancel_blocked')
        .execute(),
    );
    expect(blockedAudit).toHaveLength(1);

    // Double concurrent sales cancel -> only 1 succeeds, released once, row kept with released_at
    const [c1, c2] = await Promise.allSettled([
      cancelOrder(tenantDb, {
        tenantId,
        orderId: order.orderId,
        actor: 'sales:linh',
        actorRole: 'sales',
      }),
      cancelOrder(tenantDb, {
        tenantId,
        orderId: order.orderId,
        actor: 'sales:minh',
        actorRole: 'sales',
      }),
    ]);
    expect([c1, c2].filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect([c1, c2].filter((r) => r.status === 'rejected')).toHaveLength(1);

    const afterDouble = await tenantDb.withTenant(tenantId, async (trx) => {
      const inv = await trx
        .selectFrom('inventory')
        .select(['reserved'])
        .where('product_id', '=', prod.productId)
        .executeTakeFirstOrThrow();
      const rows = await trx
        .selectFrom('stock_reservations')
        .select(['released_at'])
        .where('order_id', '=', order.orderId)
        .execute();
      return { inv, rows };
    });
    expect(afterDouble.inv.reserved).toBe(0);
    expect(afterDouble.rows).toHaveLength(1);
    expect(afterDouble.rows[0]?.released_at).not.toBeNull();

    // Interleaved approve & cancel across 10 orders
    const batch = await Promise.all(
      Array.from({ length: 10 }, () =>
        createOrderReadyForReview(custId, [
          {
            productUnitId: prod.unitIds['bịch']!,
            qty: 3,
            unitPriceVnd: 40_000,
          },
        ]),
      ),
    );
    for (const o of batch.slice(0, 5)) {
      await approveOrder(tenantDb, {
        tenantId,
        orderId: o.orderId,
        expectedVersion: o.version,
        idempotencyKey: `pre-${randomUUID()}`,
        actor: 'sales:linh',
      });
    }

    await Promise.all([
      ...batch.slice(0, 5).map((o) =>
        cancelOrder(tenantDb, {
          tenantId,
          orderId: o.orderId,
          actor: 'sales:linh',
          actorRole: 'sales',
        }),
      ),
      ...batch.slice(5).map((o) =>
        approveOrder(tenantDb, {
          tenantId,
          orderId: o.orderId,
          expectedVersion: o.version,
          idempotencyKey: `inter-${randomUUID()}`,
          actor: 'sales:minh',
        }),
      ),
    ]);

    const invariant = await tenantDb.withTenant(tenantId, async (trx) => {
      const inv = await trx
        .selectFrom('inventory')
        .select(['reserved'])
        .where('product_id', '=', prod.productId)
        .executeTakeFirstOrThrow();
      const sumRes = await sql<{ total: number }>`
        SELECT COALESCE(SUM(qty), 0)::bigint AS total
        FROM stock_reservations
        WHERE product_id = ${prod.productId}::uuid
          AND warehouse_id = ${warehouseId}::uuid
          AND released_at IS NULL
      `.execute(trx);
      return {
        reserved: inv.reserved,
        unreleasedSum: sumRes.rows[0]?.total ?? -1,
      };
    });
    expect(invariant.reserved).toBe(15);
    expect(invariant.reserved).toBe(invariant.unreleasedSum);
  });

  test('7. sales editing line sends order back to awaiting_customer, blocks immediate approve (409), learns customer alias, then approves after re-confirm (200)', async () => {
    const prodA = await createTestProduct('EDIT-A', 50, [
      { name: 'chai', baseQty: 1, price: 80_000 },
    ]);
    const prodB = await createTestProduct('EDIT-B', 50, [
      { name: 'chai', baseQty: 1, price: 95_000 },
    ]);
    const custId = await createCustomer('1000007');

    const draft = await createOrderReadyForReview(
      custId,
      [
        {
          productUnitId: prodA.unitIds['chai']!,
          qty: 2,
          unitPriceVnd: 80_000,
          rawText: 'lấy em 2 chai siro đặc biệt nha',
          productQuery: 'siro dac biet',
        },
      ],
      'awaiting_customer',
    );

    // Customer confirms -> awaiting_review (version 2)
    const custConfirmed = await customerConfirmOrder(tenantDb, {
      tenantId,
      orderId: draft.orderId,
      expectedVersion: draft.version,
      customerId: custId,
    });
    expect(custConfirmed.status).toBe('awaiting_review');

    // The tenant's quantity cap also applies to a sales edit
    await expect(
      salesEditOrderLine(tenantDb, {
        tenantId,
        orderId: draft.orderId,
        lineNo: 1,
        expectedVersion: custConfirmed.version,
        productId: prodB.productId,
        productUnitId: prodB.unitIds['chai']!,
        qty: 501,
        actor: 'sales:linh',
      }),
    ).rejects.toThrow(/quantity/i);

    // Sales edits line to prodB -> status returns to awaiting_customer (version 3), price recomputed on server
    const edited = await salesEditOrderLine(tenantDb, {
      tenantId,
      orderId: draft.orderId,
      lineNo: 1,
      expectedVersion: custConfirmed.version,
      productId: prodB.productId,
      productUnitId: prodB.unitIds['chai']!,
      qty: 3,
      actor: 'sales:linh',
    });
    expect(edited.status).toBe('awaiting_customer');
    expect(edited.version).toBe(3);
    expect(edited.totalVnd).toBe(285_000);
    expect(edited.aliasLearned).toBe(true);

    // Immediate sales approve must fail with 409 because customer hasn't re-confirmed!
    await expect(
      approveOrder(tenantDb, {
        tenantId,
        orderId: draft.orderId,
        expectedVersion: edited.version,
        idempotencyKey: `early-${randomUUID()}`,
        actor: 'sales:linh',
      }),
    ).rejects.toBeInstanceOf(OrderConflictError);

    // Customer re-confirms version 3 -> awaiting_review (version 4)
    const reConfirmed = await customerConfirmOrder(tenantDb, {
      tenantId,
      orderId: draft.orderId,
      expectedVersion: edited.version,
      customerId: custId,
    });
    expect(reConfirmed.status).toBe('awaiting_review');

    // Now sales approve succeeds (200)
    const approved = await approveOrder(tenantDb, {
      tenantId,
      orderId: draft.orderId,
      expectedVersion: reConfirmed.version,
      idempotencyKey: `ok-${randomUUID()}`,
      actor: 'sales:linh',
    });
    expect(approved.status).toBe('confirmed');

    // Verify customer alias was learned for THIS customer
    const found = await tenantDb.withTenant(tenantId, (trx) =>
      searchProducts(trx, {
        tenantId,
        customerId: custId,
        query: 'siro dac biet',
      }),
    );
    expect(found[0]?.productId).toBe(prodB.productId);
    expect(found[0]?.aliasMatchType).toBe('customer_exact');
  });
});

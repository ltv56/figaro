import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { TenantDb } from '../db/tenant-db.js';
import { IdempotencyKeyMismatchError } from './approve.js';
import { OrderConflictError, transitionOrderStatus } from './state-machine.js';

export interface FulfillmentResult {
  orderId: string;
  status: 'shipping' | 'delivered' | 'returned';
  version: number;
  totalVnd: number;
  itemsMoved: number;
  replayed: boolean;
}

function hashFulfillmentPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function shipOrder(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    orderId: string;
    expectedVersion: number;
    idempotencyKey: string;
    actor: string;
  },
): Promise<FulfillmentResult> {
  const scope = `ship:${input.actor}`;
  const requestHash = hashFulfillmentPayload({
    orderId: input.orderId,
    expectedVersion: input.expectedVersion,
  });

  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const claimed = await trx
      .insertInto('idempotency_keys')
      .values({
        tenant_id: input.tenantId,
        scope,
        key: input.idempotencyKey,
        request_hash: requestHash,
        status_code: null,
        response_body: null,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'scope', 'key']).doNothing())
      .returning(['key'])
      .executeTakeFirst();

    if (!claimed) {
      const existing = await trx
        .selectFrom('idempotency_keys')
        .select(['request_hash', 'response_body'])
        .where('scope', '=', scope)
        .where('key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow();
      if (existing.request_hash !== requestHash) {
        throw new IdempotencyKeyMismatchError(
          `Idempotency-Key "${input.idempotencyKey}" already used with a different request payload`,
        );
      }
      return {
        ...(existing.response_body as Omit<FulfillmentResult, 'replayed'>),
        replayed: true,
      };
    }

    // Transition order status FIRST (locks orders row; losing concurrent ship/cancel never touches stock)
    const updated = await transitionOrderStatus(trx, {
      orderId: input.orderId,
      from: 'confirmed',
      to: 'shipping',
      expectedVersion: input.expectedVersion,
    });

    // Strict lock ordering: (product_id ASC, warehouse_id ASC)
    const reservations = await trx
      .selectFrom('stock_reservations')
      .select(['product_id', 'warehouse_id', 'qty'])
      .where('order_id', '=', updated.id)
      .where('released_at', 'is', null)
      .orderBy('product_id', 'asc')
      .orderBy('warehouse_id', 'asc')
      .execute();

    for (const r of reservations) {
      const invRes = await sql<{ on_hand: number; reserved: number }>`
        UPDATE inventory
        SET on_hand = on_hand - ${r.qty}, reserved = reserved - ${r.qty}
        WHERE product_id = ${r.product_id}::uuid
          AND warehouse_id = ${r.warehouse_id}::uuid
          AND reserved >= ${r.qty}
          AND on_hand >= ${r.qty}
        RETURNING on_hand, reserved
      `.execute(trx);

      if (invRes.rows.length === 0) {
        throw new OrderConflictError(
          `Reserved stock missing for product ${r.product_id} on order ${updated.id}`,
        );
      }

      await trx
        .insertInto('stock_movements')
        .values({
          tenant_id: input.tenantId,
          product_id: r.product_id,
          warehouse_id: r.warehouse_id,
          qty: -r.qty,
          type: 'ship',
          order_id: updated.id,
          reason: null,
          actor: input.actor,
        })
        .execute();
    }

    if (reservations.length > 0) {
      await trx
        .updateTable('stock_reservations')
        .set({ released_at: new Date(), closed_reason: 'shipped' })
        .where('order_id', '=', updated.id)
        .where('released_at', 'is', null)
        .execute();
    }

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: updated.id,
        actor: input.actor,
        type: 'order.shipped',
        payload: {
          version: updated.version,
          itemsMoved: reservations.length,
        },
      })
      .execute();

    const responsePayload: Omit<FulfillmentResult, 'replayed'> = {
      orderId: updated.id,
      status: 'shipping',
      version: updated.version,
      totalVnd: updated.total_vnd,
      itemsMoved: reservations.length,
    };

    await trx
      .updateTable('idempotency_keys')
      .set({ status_code: 200, response_body: responsePayload })
      .where('scope', '=', scope)
      .where('key', '=', input.idempotencyKey)
      .execute();

    return { ...responsePayload, replayed: false };
  });
}

export async function deliverOrder(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    orderId: string;
    expectedVersion: number;
    idempotencyKey: string;
    actor: string;
  },
): Promise<FulfillmentResult> {
  const scope = `deliver:${input.actor}`;
  const requestHash = hashFulfillmentPayload({
    orderId: input.orderId,
    expectedVersion: input.expectedVersion,
  });

  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const claimed = await trx
      .insertInto('idempotency_keys')
      .values({
        tenant_id: input.tenantId,
        scope,
        key: input.idempotencyKey,
        request_hash: requestHash,
        status_code: null,
        response_body: null,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'scope', 'key']).doNothing())
      .returning(['key'])
      .executeTakeFirst();

    if (!claimed) {
      const existing = await trx
        .selectFrom('idempotency_keys')
        .select(['request_hash', 'response_body'])
        .where('scope', '=', scope)
        .where('key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow();
      if (existing.request_hash !== requestHash) {
        throw new IdempotencyKeyMismatchError(
          `Idempotency-Key "${input.idempotencyKey}" already used with a different request payload`,
        );
      }
      return {
        ...(existing.response_body as Omit<FulfillmentResult, 'replayed'>),
        replayed: true,
      };
    }

    const updated = await transitionOrderStatus(trx, {
      orderId: input.orderId,
      from: 'shipping',
      to: 'delivered',
      expectedVersion: input.expectedVersion,
    });

    if (updated.total_vnd > 0) {
      await trx
        .insertInto('customer_ledger')
        .values({
          tenant_id: input.tenantId,
          customer_id: updated.customer_id,
          amount_vnd: updated.total_vnd,
          type: 'delivery',
          order_id: updated.id,
          idempotency_key: `delivery:${updated.id}`,
          note: null,
          actor: input.actor,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'idempotency_key']).doNothing(),
        )
        .execute();
    }

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: updated.id,
        actor: input.actor,
        type: 'order.delivered',
        payload: {
          version: updated.version,
          totalVnd: updated.total_vnd,
        },
      })
      .execute();

    const responsePayload: Omit<FulfillmentResult, 'replayed'> = {
      orderId: updated.id,
      status: 'delivered',
      version: updated.version,
      totalVnd: updated.total_vnd,
      itemsMoved: 0,
    };

    await trx
      .updateTable('idempotency_keys')
      .set({ status_code: 200, response_body: responsePayload })
      .where('scope', '=', scope)
      .where('key', '=', input.idempotencyKey)
      .execute();

    return { ...responsePayload, replayed: false };
  });
}

export async function returnOrder(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    orderId: string;
    expectedVersion: number;
    idempotencyKey: string;
    actor: string;
    reason?: string;
  },
): Promise<FulfillmentResult> {
  const scope = `return:${input.actor}`;
  const cleanReason = input.reason?.trim() || null;
  const requestHash = hashFulfillmentPayload({
    orderId: input.orderId,
    expectedVersion: input.expectedVersion,
    reason: cleanReason,
  });

  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const claimed = await trx
      .insertInto('idempotency_keys')
      .values({
        tenant_id: input.tenantId,
        scope,
        key: input.idempotencyKey,
        request_hash: requestHash,
        status_code: null,
        response_body: null,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'scope', 'key']).doNothing())
      .returning(['key'])
      .executeTakeFirst();

    if (!claimed) {
      const existing = await trx
        .selectFrom('idempotency_keys')
        .select(['request_hash', 'response_body'])
        .where('scope', '=', scope)
        .where('key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow();
      if (existing.request_hash !== requestHash) {
        throw new IdempotencyKeyMismatchError(
          `Idempotency-Key "${input.idempotencyKey}" already used with a different request payload`,
        );
      }
      return {
        ...(existing.response_body as Omit<FulfillmentResult, 'replayed'>),
        replayed: true,
      };
    }

    const updated = await transitionOrderStatus(trx, {
      orderId: input.orderId,
      from: 'shipping',
      to: 'returned',
      expectedVersion: input.expectedVersion,
    });

    const shippedItems = await trx
      .selectFrom('stock_reservations')
      .select(['product_id', 'warehouse_id', 'qty'])
      .where('order_id', '=', updated.id)
      .where('closed_reason', '=', 'shipped')
      .orderBy('product_id', 'asc')
      .orderBy('warehouse_id', 'asc')
      .execute();

    for (const r of shippedItems) {
      await sql`
        UPDATE inventory
        SET on_hand = on_hand + ${r.qty}
        WHERE product_id = ${r.product_id}::uuid
          AND warehouse_id = ${r.warehouse_id}::uuid
      `.execute(trx);

      await trx
        .insertInto('stock_movements')
        .values({
          tenant_id: input.tenantId,
          product_id: r.product_id,
          warehouse_id: r.warehouse_id,
          qty: r.qty,
          type: 'return',
          order_id: updated.id,
          reason: cleanReason,
          actor: input.actor,
        })
        .execute();
    }

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: updated.id,
        actor: input.actor,
        type: 'order.returned',
        payload: {
          version: updated.version,
          itemsMoved: shippedItems.length,
          reason: cleanReason,
        },
      })
      .execute();

    const responsePayload: Omit<FulfillmentResult, 'replayed'> = {
      orderId: updated.id,
      status: 'returned',
      version: updated.version,
      totalVnd: updated.total_vnd,
      itemsMoved: shippedItems.length,
    };

    await trx
      .updateTable('idempotency_keys')
      .set({ status_code: 200, response_body: responsePayload })
      .where('scope', '=', scope)
      .where('key', '=', input.idempotencyKey)
      .execute();

    return { ...responsePayload, replayed: false };
  });
}

// Columns are named one by one: the warehouse must not see money
export async function listFulfillmentOrders(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    status: 'confirmed' | 'shipping' | 'delivered' | 'returned';
    limit: number;
    offset: number;
  },
) {
  const dir =
    input.status === 'delivered' || input.status === 'returned'
      ? 'desc'
      : 'asc';
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const orders = await trx
      .selectFrom('orders')
      .innerJoin('customers', 'customers.id', 'orders.customer_id')
      .select([
        'orders.id',
        'orders.status',
        'orders.version',
        'orders.created_at as createdAt',
        'orders.updated_at as updatedAt',
        'customers.name as customerName',
        'customers.phone as customerPhone',
      ])
      .where('orders.status', '=', input.status)
      .orderBy('orders.updated_at', dir)
      .orderBy('orders.id', dir)
      .limit(input.limit)
      .offset(input.offset)
      .execute();
    if (orders.length === 0) return [];

    const lines = await trx
      .selectFrom('order_lines')
      .innerJoin(
        'product_units',
        'product_units.id',
        'order_lines.product_unit_id',
      )
      .innerJoin('products', 'products.id', 'product_units.product_id')
      .select([
        'order_lines.order_id as orderId',
        'order_lines.line_no as lineNo',
        'order_lines.qty',
        'product_units.unit_name as unitName',
        'product_units.base_qty as baseQty',
        'products.id as productId',
        'products.sku',
        'products.name as productName',
      ])
      .where(
        'order_lines.order_id',
        'in',
        orders.map((o) => o.id),
      )
      .orderBy('order_lines.line_no')
      .execute();

    const linesByOrder = new Map<
      string,
      Omit<(typeof lines)[number], 'orderId'>[]
    >();
    for (const { orderId, ...line } of lines) {
      const list = linesByOrder.get(orderId) ?? [];
      list.push(line);
      linesByOrder.set(orderId, list);
    }
    return orders.map((o) => ({ ...o, lines: linesByOrder.get(o.id) ?? [] }));
  });
}

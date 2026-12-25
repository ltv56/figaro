import { createHash } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import type { TenantDb } from '../db/tenant-db.js';
import type { Database } from '../db/types.js';
import { IdempotencyKeyMismatchError } from '../orders/approve.js';
import { InvalidOrderEditError } from '../orders/sales-actions.js';
import { OrderConflictError } from '../orders/state-machine.js';

export interface StockMovementResult {
  movementId: string;
  productId: string;
  warehouseId: string;
  qtyDelta: number;
  type: 'receipt' | 'adjust';
  onHand: number;
  reserved: number;
  replayed: boolean;
}

async function resolveWarehouseId(
  trx: Transaction<Database>,
  warehouseId?: string,
): Promise<string> {
  if (warehouseId) {
    const wh = await trx
      .selectFrom('warehouses')
      .select(['id'])
      .where('id', '=', warehouseId)
      .executeTakeFirst();
    if (!wh) {
      throw new InvalidOrderEditError(`Warehouse ${warehouseId} not found`);
    }
    return wh.id;
  }
  const defaultWh = await trx
    .selectFrom('warehouses')
    .select(['id'])
    .where('is_default', '=', true)
    .limit(1)
    .executeTakeFirst();
  if (!defaultWh) {
    throw new OrderConflictError('No default warehouse configured for tenant');
  }
  return defaultWh.id;
}

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function recordStockReceipt(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    productId: string;
    warehouseId?: string;
    qty: number;
    reason?: string;
    idempotencyKey: string;
    actor: string;
  },
): Promise<StockMovementResult> {
  if (!Number.isInteger(input.qty) || input.qty <= 0) {
    throw new InvalidOrderEditError('qty must be a positive integer');
  }

  const scope = `stock_receipt:${input.actor}`;
  const requestHash = hashPayload({
    productId: input.productId,
    warehouseId: input.warehouseId ?? null,
    qty: input.qty,
    reason: input.reason ?? null,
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
        ...(existing.response_body as Omit<StockMovementResult, 'replayed'>),
        replayed: true,
      };
    }

    const warehouseId = await resolveWarehouseId(trx, input.warehouseId);

    const product = await trx
      .selectFrom('products')
      .select(['id'])
      .where('id', '=', input.productId)
      .executeTakeFirst();
    if (!product) {
      throw new InvalidOrderEditError(`Product ${input.productId} not found`);
    }

    const inv = await sql<{ on_hand: number; reserved: number }>`
      INSERT INTO inventory (tenant_id, product_id, warehouse_id, on_hand, reserved)
      VALUES (${input.tenantId}::uuid, ${input.productId}::uuid, ${warehouseId}::uuid, ${input.qty}, 0)
      ON CONFLICT (tenant_id, product_id, warehouse_id)
      DO UPDATE SET on_hand = inventory.on_hand + ${input.qty}
      RETURNING on_hand, reserved
    `.execute(trx);
    const invRow = inv.rows[0]!;

    const movement = await trx
      .insertInto('stock_movements')
      .values({
        tenant_id: input.tenantId,
        product_id: input.productId,
        warehouse_id: warehouseId,
        qty: input.qty,
        type: 'receipt',
        order_id: null,
        reason: input.reason?.trim() || null,
        actor: input.actor,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: null,
        actor: input.actor,
        type: 'stock.receipt',
        payload: {
          movementId: movement.id,
          productId: input.productId,
          warehouseId,
          qty: input.qty,
          onHand: invRow.on_hand,
          reason: input.reason?.trim() || null,
        },
      })
      .execute();

    const responsePayload: Omit<StockMovementResult, 'replayed'> = {
      movementId: movement.id,
      productId: input.productId,
      warehouseId,
      qtyDelta: input.qty,
      type: 'receipt',
      onHand: invRow.on_hand,
      reserved: invRow.reserved,
    };

    await trx
      .updateTable('idempotency_keys')
      .set({ status_code: 201, response_body: responsePayload })
      .where('scope', '=', scope)
      .where('key', '=', input.idempotencyKey)
      .execute();

    return { ...responsePayload, replayed: false };
  });
}

export async function recordStockAdjustment(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    productId: string;
    warehouseId?: string;
    qtyDelta: number;
    reason: string;
    idempotencyKey: string;
    actor: string;
  },
): Promise<StockMovementResult> {
  if (!Number.isInteger(input.qtyDelta) || input.qtyDelta === 0) {
    throw new InvalidOrderEditError('qtyDelta must be a non-zero integer');
  }
  const cleanReason = input.reason.trim();
  if (cleanReason.length === 0) {
    throw new InvalidOrderEditError('Adjustment reason is required');
  }

  const scope = `stock_adjust:${input.actor}`;
  const requestHash = hashPayload({
    productId: input.productId,
    warehouseId: input.warehouseId ?? null,
    qtyDelta: input.qtyDelta,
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
        ...(existing.response_body as Omit<StockMovementResult, 'replayed'>),
        replayed: true,
      };
    }

    const warehouseId = await resolveWarehouseId(trx, input.warehouseId);

    let invRow: { on_hand: number; reserved: number };
    if (input.qtyDelta > 0) {
      const product = await trx
        .selectFrom('products')
        .select(['id'])
        .where('id', '=', input.productId)
        .executeTakeFirst();
      if (!product) {
        throw new InvalidOrderEditError(`Product ${input.productId} not found`);
      }
      const inv = await sql<{ on_hand: number; reserved: number }>`
        INSERT INTO inventory (tenant_id, product_id, warehouse_id, on_hand, reserved)
        VALUES (${input.tenantId}::uuid, ${input.productId}::uuid, ${warehouseId}::uuid, ${input.qtyDelta}, 0)
        ON CONFLICT (tenant_id, product_id, warehouse_id)
        DO UPDATE SET on_hand = inventory.on_hand + ${input.qtyDelta}
        RETURNING on_hand, reserved
      `.execute(trx);
      invRow = inv.rows[0]!;
    } else {
      const updated = await sql<{ on_hand: number; reserved: number }>`
        UPDATE inventory
        SET on_hand = on_hand + ${input.qtyDelta}
        WHERE product_id = ${input.productId}::uuid
          AND warehouse_id = ${warehouseId}::uuid
          AND on_hand + ${input.qtyDelta} >= reserved
        RETURNING on_hand, reserved
      `.execute(trx);
      if (updated.rows.length === 0) {
        throw new OrderConflictError(
          `Adjustment of ${input.qtyDelta} would reduce on_hand below reserved stock for product ${input.productId}`,
        );
      }
      invRow = updated.rows[0]!;
    }

    const movement = await trx
      .insertInto('stock_movements')
      .values({
        tenant_id: input.tenantId,
        product_id: input.productId,
        warehouse_id: warehouseId,
        qty: input.qtyDelta,
        type: 'adjust',
        order_id: null,
        reason: cleanReason,
        actor: input.actor,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: null,
        actor: input.actor,
        type: 'stock.adjusted',
        payload: {
          movementId: movement.id,
          productId: input.productId,
          warehouseId,
          qtyDelta: input.qtyDelta,
          onHand: invRow.on_hand,
          reason: cleanReason,
        },
      })
      .execute();

    const responsePayload: Omit<StockMovementResult, 'replayed'> = {
      movementId: movement.id,
      productId: input.productId,
      warehouseId,
      qtyDelta: input.qtyDelta,
      type: 'adjust',
      onHand: invRow.on_hand,
      reserved: invRow.reserved,
    };

    await trx
      .updateTable('idempotency_keys')
      .set({ status_code: 201, response_body: responsePayload })
      .where('scope', '=', scope)
      .where('key', '=', input.idempotencyKey)
      .execute();

    return { ...responsePayload, replayed: false };
  });
}

export async function listStockMovements(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    productId?: string;
    warehouseId?: string;
    limit: number;
    offset: number;
  },
) {
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    let query = trx
      .selectFrom('stock_movements')
      .innerJoin('products', 'products.id', 'stock_movements.product_id')
      .innerJoin('warehouses', 'warehouses.id', 'stock_movements.warehouse_id')
      .select([
        'stock_movements.id',
        'stock_movements.product_id as productId',
        'products.sku',
        'products.name as productName',
        'stock_movements.warehouse_id as warehouseId',
        'warehouses.name as warehouseName',
        'stock_movements.qty',
        'stock_movements.type',
        'stock_movements.order_id as orderId',
        'stock_movements.reason',
        'stock_movements.actor',
        'stock_movements.created_at as createdAt',
      ])
      .orderBy('stock_movements.created_at', 'desc')
      .orderBy('stock_movements.id', 'desc')
      .limit(input.limit)
      .offset(input.offset);

    if (input.productId) {
      query = query.where('stock_movements.product_id', '=', input.productId);
    }
    if (input.warehouseId) {
      query = query.where(
        'stock_movements.warehouse_id',
        '=',
        input.warehouseId,
      );
    }

    const rows = await query.execute();
    return rows.map((r) => ({
      ...r,
      createdAt: r.createdAt.toISOString(),
    }));
  });
}

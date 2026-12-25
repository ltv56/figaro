import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { fromKysely, type PgBoss } from 'pg-boss';
import { AuthError } from '../api/auth.js';
import { NOTIFY_CUSTOMER_QUEUE } from '../conversation/queue.js';
import type { TenantDb } from '../db/tenant-db.js';
import { InvalidOrderEditError } from './sales-actions.js';
import {
  advanceConversationLastProcessedSeq,
  OrderConflictError,
  transitionOrderStatus,
} from './state-machine.js';

export class IdempotencyKeyMismatchError extends Error {
  public readonly statusCode = 422;
  constructor(message: string) {
    super(message);
    this.name = 'IdempotencyKeyMismatchError';
  }
}

export interface ShortfallItem {
  productId: string;
  warehouseId: string;
  requestedQty: number;
}

export class InsufficientStockError extends Error {
  public readonly statusCode = 409;
  constructor(
    message: string,
    public readonly shortfalls: ShortfallItem[],
  ) {
    super(message);
    this.name = 'InsufficientStockError';
  }
}

export interface CreditLimitDetails {
  customerId: string;
  currentDebtVnd: number;
  committedOrdersVnd: number;
  orderTotalVnd: number;
  projectedExposureVnd: number;
  creditLimitVnd: number;
}

export class CreditLimitExceededError extends Error {
  public readonly statusCode = 409;
  constructor(
    message: string,
    public readonly details: CreditLimitDetails,
  ) {
    super(message);
    this.name = 'CreditLimitExceededError';
  }
}

export interface ApproveOrderInput {
  tenantId: string;
  orderId: string;
  expectedVersion: number;
  idempotencyKey: string;
  actor: string;
  actorRole?: 'sales' | 'admin';
  overrideCreditLimit?: boolean;
  overrideReason?: string;
  boss?: PgBoss;
}

export interface ApproveOrderResult {
  orderId: string;
  status: 'confirmed';
  version: number;
  totalVnd: number;
  reservedItems: Array<{ productId: string; warehouseId: string; qty: number }>;
  replayed: boolean;
}

function hashApproveRequest(
  orderId: string,
  expectedVersion: number,
  overrideCreditLimit: boolean,
  overrideReason: string | null,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        orderId,
        expectedVersion,
        overrideCreditLimit,
        overrideReason,
      }),
    )
    .digest('hex');
}

export async function approveOrder(
  tenantDb: TenantDb,
  input: ApproveOrderInput,
): Promise<ApproveOrderResult> {
  const scope = `approve:${input.actor}`;
  const overrideCreditLimit = Boolean(input.overrideCreditLimit);
  const overrideReason = input.overrideReason?.trim() || null;
  const requestHash = hashApproveRequest(
    input.orderId,
    input.expectedVersion,
    overrideCreditLimit,
    overrideReason,
  );

  return tenantDb.withTenant(input.tenantId, async (trx) => {
    // 1. Claim idempotency key first (Postgres blocks concurrent identical keys until first txn commits/rolls back)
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
        .select(['request_hash', 'status_code', 'response_body'])
        .where('scope', '=', scope)
        .where('key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow();

      if (existing.request_hash !== requestHash) {
        throw new IdempotencyKeyMismatchError(
          `Idempotency-Key "${input.idempotencyKey}" already used with a different request payload`,
        );
      }

      const saved = existing.response_body as Omit<
        ApproveOrderResult,
        'replayed'
      >;
      return {
        ...saved,
        replayed: true,
      };
    }

    // 2. Transition order status FIRST (before locking customer/inventory so losing concurrent approvers never touch stock)
    const updatedOrder = await transitionOrderStatus(trx, {
      orderId: input.orderId,
      from: 'awaiting_review',
      to: 'confirmed',
      expectedVersion: input.expectedVersion,
    });
    await advanceConversationLastProcessedSeq(
      trx,
      updatedOrder.conversation_id,
    );

    // 2b. Enforce customer credit limit under FOR UPDATE row lock (lock order: idempotency -> order -> customer -> inventory)
    let creditLimitOverride: {
      reason: string;
      projectedExposureVnd: number;
      creditLimitVnd: number;
    } | null = null;
    const customerRow = await trx
      .selectFrom('customers')
      .select(['id', 'credit_limit_vnd'])
      .where('id', '=', updatedOrder.customer_id)
      .forUpdate()
      .executeTakeFirstOrThrow();

    if (customerRow.credit_limit_vnd !== null) {
      const debtRes = await sql<{ current_debt: number }>`
        SELECT COALESCE(SUM(amount_vnd), 0)::bigint AS current_debt
        FROM customer_ledger
        WHERE customer_id = ${updatedOrder.customer_id}::uuid
      `.execute(trx);
      const currentDebtVnd = debtRes.rows[0]?.current_debt ?? 0;

      const committedRes = await sql<{ committed: number }>`
        SELECT COALESCE(SUM(total_vnd), 0)::bigint AS committed
        FROM orders
        WHERE customer_id = ${updatedOrder.customer_id}::uuid
          AND status IN ('confirmed', 'shipping')
          AND id <> ${updatedOrder.id}::uuid
      `.execute(trx);
      const committedOrdersVnd = committedRes.rows[0]?.committed ?? 0;

      const projectedExposureVnd =
        currentDebtVnd + committedOrdersVnd + updatedOrder.total_vnd;

      if (projectedExposureVnd > customerRow.credit_limit_vnd) {
        if (overrideCreditLimit) {
          if (input.actorRole !== 'admin') {
            throw new AuthError(
              403,
              'Only admin can override customer credit limit',
            );
          }
          if (!overrideReason) {
            throw new InvalidOrderEditError(
              'overrideReason is required when overriding credit limit',
            );
          }
          creditLimitOverride = {
            reason: overrideReason,
            projectedExposureVnd,
            creditLimitVnd: customerRow.credit_limit_vnd,
          };
        } else {
          throw new CreditLimitExceededError(
            `Customer credit limit exceeded: projected ${projectedExposureVnd} VND > limit ${customerRow.credit_limit_vnd} VND`,
            {
              customerId: updatedOrder.customer_id,
              currentDebtVnd,
              committedOrdersVnd,
              orderTotalVnd: updatedOrder.total_vnd,
              projectedExposureVnd,
              creditLimitVnd: customerRow.credit_limit_vnd,
            },
          );
        }
      }
    }

    // 3. Convert lines to base units, aggregate by (product_id, warehouse_id), sort deterministically
    const defaultWh = await trx
      .selectFrom('warehouses')
      .select(['id'])
      .where('is_default', '=', true)
      .limit(1)
      .executeTakeFirst();

    if (!defaultWh) {
      throw new OrderConflictError(
        'No default warehouse configured for tenant',
      );
    }

    const lines = await trx
      .selectFrom('order_lines')
      .innerJoin(
        'product_units',
        'product_units.id',
        'order_lines.product_unit_id',
      )
      .select([
        'order_lines.qty',
        'product_units.product_id',
        'product_units.base_qty',
      ])
      .where('order_lines.order_id', '=', input.orderId)
      .execute();

    if (lines.length === 0) {
      throw new OrderConflictError(
        `Order ${input.orderId} has no reservable lines`,
      );
    }

    const qtyByPair = new Map<
      string,
      { productId: string; warehouseId: string; qty: number }
    >();
    for (const l of lines) {
      if (l.qty === null || l.qty <= 0) {
        throw new OrderConflictError(
          `Order ${input.orderId} contains a line with invalid qty`,
        );
      }
      const baseNeeded = l.qty * l.base_qty;
      const pairKey = `${l.product_id}::${defaultWh.id}`;
      const existing = qtyByPair.get(pairKey);
      if (existing) {
        existing.qty += baseNeeded;
      } else {
        qtyByPair.set(pairKey, {
          productId: l.product_id,
          warehouseId: defaultWh.id,
          qty: baseNeeded,
        });
      }
    }

    // Strict lock ordering: (product_id ASC, warehouse_id ASC) prevents deadlocks with other approvals & cancels
    const sortedItems = [...qtyByPair.values()].sort((a, b) => {
      const p = a.productId.localeCompare(b.productId);
      return p !== 0 ? p : a.warehouseId.localeCompare(b.warehouseId);
    });

    const shortfalls: ShortfallItem[] = [];
    for (const item of sortedItems) {
      const updatedInv = await sql<{ reserved: number }>`
        UPDATE inventory
        SET reserved = reserved + ${item.qty}
        WHERE product_id = ${item.productId}::uuid
          AND warehouse_id = ${item.warehouseId}::uuid
          AND on_hand - reserved >= ${item.qty}
        RETURNING reserved
      `.execute(trx);

      if (updatedInv.rows.length === 0) {
        shortfalls.push({
          productId: item.productId,
          warehouseId: item.warehouseId,
          requestedQty: item.qty,
        });
      }
    }

    if (shortfalls.length > 0) {
      // Throwing rolls back everything in this transaction, including earlier inventory updates and idempotency_keys
      throw new InsufficientStockError(
        `Insufficient stock for ${shortfalls.length} item(s)`,
        shortfalls,
      );
    }

    // 4. Write stock_reservations (one row per pair), audit_events, outbox job, and persist idempotency response
    for (const item of sortedItems) {
      await trx
        .insertInto('stock_reservations')
        .values({
          tenant_id: input.tenantId,
          order_id: input.orderId,
          product_id: item.productId,
          warehouse_id: item.warehouseId,
          qty: item.qty,
          released_at: null,
        })
        .execute();
    }

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: input.orderId,
        actor: input.actor,
        type: 'order.approved',
        payload: {
          version: updatedOrder.version,
          totalVnd: updatedOrder.total_vnd,
          reservedItems: sortedItems,
          ...(creditLimitOverride ? { creditLimitOverride } : {}),
        },
      })
      .execute();

    if (input.boss && updatedOrder.conversation_id) {
      await input.boss.send(
        NOTIFY_CUSTOMER_QUEUE,
        {
          tenantId: input.tenantId,
          orderId: input.orderId,
          conversationId: updatedOrder.conversation_id,
          event: 'order.approved',
          totalVnd: updatedOrder.total_vnd,
        },
        { db: fromKysely(trx) },
      );
    }

    const responsePayload: Omit<ApproveOrderResult, 'replayed'> = {
      orderId: updatedOrder.id,
      status: 'confirmed',
      version: updatedOrder.version,
      totalVnd: updatedOrder.total_vnd,
      reservedItems: sortedItems,
    };

    await trx
      .updateTable('idempotency_keys')
      .set({
        status_code: 200,
        response_body: responsePayload,
      })
      .where('scope', '=', scope)
      .where('key', '=', input.idempotencyKey)
      .execute();

    return {
      ...responsePayload,
      replayed: false,
    };
  });
}

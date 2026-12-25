import { sql } from 'kysely';
import { fromKysely, type PgBoss } from 'pg-boss';
import { NOTIFY_CUSTOMER_QUEUE } from '../conversation/queue.js';
import type { TenantDb } from '../db/tenant-db.js';
import {
  advanceConversationLastProcessedSeq,
  OrderConflictError,
  OrderNotFoundError,
  transitionOrderStatus,
  type OrderStatus,
} from './state-machine.js';

export type CancelOrderInput =
  | {
      tenantId: string;
      orderId: string;
      actor: string;
      actorRole: 'customer';
      customerId: string;
      reason?: string;
      boss?: PgBoss;
    }
  | {
      tenantId: string;
      orderId: string;
      actor: string;
      actorRole: 'sales';
      reason?: string;
      boss?: PgBoss;
    };

export interface CancelOrderResult {
  orderId: string;
  status: 'cancelled';
  version: number;
  releasedCount: number;
}

const CUSTOMER_CANCELLABLE: readonly OrderStatus[] = [
  'draft',
  'asking',
  'awaiting_customer',
  'awaiting_review',
];

export async function cancelOrder(
  tenantDb: TenantDb,
  input: CancelOrderInput,
): Promise<CancelOrderResult> {
  const outcome = await tenantDb.withTenant(input.tenantId, async (trx) => {
    const order = await trx
      .selectFrom('orders')
      .select(['id', 'customer_id', 'status', 'version', 'total_vnd'])
      .where('id', '=', input.orderId)
      .executeTakeFirst();

    if (!order) {
      throw new OrderNotFoundError(`Order ${input.orderId} not found`);
    }

    if (
      input.actorRole === 'customer' &&
      order.customer_id !== input.customerId
    ) {
      throw new OrderNotFoundError(`Order ${input.orderId} not found`);
    }

    const currentStatus = order.status as OrderStatus;

    if (
      input.actorRole === 'customer' &&
      !CUSTOMER_CANCELLABLE.includes(currentStatus)
    ) {
      await trx
        .insertInto('audit_events')
        .values({
          tenant_id: input.tenantId,
          order_id: order.id,
          actor: input.actor,
          type: 'order.customer_cancel_blocked',
          payload: { currentStatus, reason: input.reason ?? null },
        })
        .execute();

      return {
        blocked: true as const,
        order: {
          id: order.id,
          status: order.status,
          version: order.version,
          totalVnd: order.total_vnd,
        },
      };
    }

    // Transition status FIRST: two concurrent cancels serialize on the orders row; second sees 0 rows -> 409
    const updated = await transitionOrderStatus(trx, {
      orderId: order.id,
      from: currentStatus,
      to: 'cancelled',
    });
    if (currentStatus === 'awaiting_review') {
      await advanceConversationLastProcessedSeq(trx, updated.conversation_id);
    }

    let releasedCount = 0;
    if (currentStatus === 'confirmed') {
      // Same (product_id ASC, warehouse_id ASC) sort order as approveOrder to guarantee zero deadlocks
      const reservations = await trx
        .selectFrom('stock_reservations')
        .select(['product_id', 'warehouse_id', 'qty'])
        .where('order_id', '=', order.id)
        .where('released_at', 'is', null)
        .orderBy('product_id', 'asc')
        .orderBy('warehouse_id', 'asc')
        .execute();

      for (const r of reservations) {
        await sql`
          UPDATE inventory
          SET reserved = reserved - ${r.qty}
          WHERE product_id = ${r.product_id}::uuid
            AND warehouse_id = ${r.warehouse_id}::uuid
        `.execute(trx);
      }

      if (reservations.length > 0) {
        await trx
          .updateTable('stock_reservations')
          .set({ released_at: new Date(), closed_reason: 'cancelled' })
          .where('order_id', '=', order.id)
          .where('released_at', 'is', null)
          .execute();
        releasedCount = reservations.length;
      }
    }

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: updated.id,
        actor: input.actor,
        type: 'order.cancelled',
        payload: {
          previousStatus: currentStatus,
          releasedCount,
          reason: input.reason ?? null,
        },
      })
      .execute();

    if (input.boss && updated.conversation_id) {
      await input.boss.send(
        NOTIFY_CUSTOMER_QUEUE,
        {
          tenantId: input.tenantId,
          orderId: updated.id,
          conversationId: updated.conversation_id,
          event: 'order.cancelled',
          reason: input.reason,
        },
        { db: fromKysely(trx) },
      );
    }

    return {
      blocked: false as const,
      result: {
        orderId: updated.id,
        status: 'cancelled' as const,
        version: updated.version,
        releasedCount,
      },
    };
  });

  if (outcome.blocked) {
    throw new OrderConflictError(
      'Đơn đã chốt không thể tự hủy; vui lòng liên hệ nhân viên sale để được hỗ trợ.',
      outcome.order,
    );
  }

  return outcome.result;
}

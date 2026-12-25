import { randomUUID } from 'node:crypto';
import { fromKysely, type PgBoss } from 'pg-boss';
import { NOTIFY_CUSTOMER_QUEUE } from '../conversation/queue.js';
import type { TenantDb } from '../db/tenant-db.js';
import { recordCustomerAlias } from '../matching/search.js';
import { lookupUnitPriceVnd } from './pricing.js';
import {
  advanceConversationLastProcessedSeq,
  OrderConflictError,
  transitionOrderStatus,
  type OrderStatus,
} from './state-machine.js';

export class InvalidOrderEditError extends Error {
  public readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidOrderEditError';
  }
}

export interface SalesEditLineInput {
  tenantId: string;
  orderId: string;
  lineNo: number;
  expectedVersion: number;
  productId: string;
  productUnitId: string;
  qty: number;
  actor: string;
}

export interface SalesEditLineResult {
  orderId: string;
  status: 'awaiting_customer' | 'awaiting_review';
  version: number;
  totalVnd: number;
  aliasLearned: boolean;
}

export async function salesEditOrderLine(
  tenantDb: TenantDb,
  input: SalesEditLineInput,
): Promise<SalesEditLineResult> {
  if (!Number.isInteger(input.qty) || input.qty <= 0) {
    throw new InvalidOrderEditError('qty must be a positive integer');
  }

  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const order = await trx
      .selectFrom('orders')
      .select(['id', 'conversation_id', 'customer_id', 'status', 'version'])
      .where('id', '=', input.orderId)
      .executeTakeFirst();

    if (!order) {
      throw new OrderConflictError(`Order ${input.orderId} not found`);
    }

    const fromStatus = order.status as OrderStatus;
    if (
      fromStatus !== 'awaiting_review' &&
      fromStatus !== 'awaiting_customer'
    ) {
      throw new OrderConflictError(`Cannot edit order in status ${fromStatus}`);
    }

    const tenant = await trx
      .selectFrom('tenants')
      .select(['settings'])
      .where('id', '=', input.tenantId)
      .executeTakeFirstOrThrow();
    const maxLineQty =
      typeof tenant.settings?.['max_line_qty'] === 'number'
        ? tenant.settings['max_line_qty']
        : 500;
    if (input.qty > maxLineQty) {
      throw new InvalidOrderEditError(
        `Quantity ${input.qty} exceeds the limit of ${maxLineQty}`,
      );
    }

    // Verify product and unit belong to this tenant AND unit belongs to product
    const unit = await trx
      .selectFrom('product_units')
      .innerJoin('products', 'products.id', 'product_units.product_id')
      .select([
        'product_units.id',
        'product_units.product_id',
        'product_units.unit_name',
        'products.name as product_name',
      ])
      .where('product_units.id', '=', input.productUnitId)
      .where('product_units.product_id', '=', input.productId)
      .executeTakeFirst();

    if (!unit) {
      throw new InvalidOrderEditError(
        `Product unit ${input.productUnitId} does not belong to product ${input.productId} in this tenant`,
      );
    }

    const customer = await trx
      .selectFrom('customers')
      .select(['id', 'tier'])
      .where('id', '=', order.customer_id)
      .executeTakeFirstOrThrow();

    const serverPrice = await lookupUnitPriceVnd(trx, {
      productUnitId: unit.id,
      tier: customer.tier,
    });
    if (serverPrice === null) {
      throw new InvalidOrderEditError(
        `No price configured for unit ${unit.id} and tier ${customer.tier}`,
      );
    }

    const existingLine = await trx
      .selectFrom('order_lines')
      .leftJoin(
        'product_units',
        'product_units.id',
        'order_lines.product_unit_id',
      )
      .select([
        'order_lines.line_no',
        'order_lines.raw_text',
        'order_lines.product_query',
        'order_lines.product_unit_id',
        'order_lines.qty',
        'order_lines.unit_price_vnd',
        'product_units.product_id as old_product_id',
      ])
      .where('order_lines.order_id', '=', order.id)
      .where('order_lines.line_no', '=', input.lineNo)
      .executeTakeFirst();

    if (!existingLine) {
      throw new InvalidOrderEditError(`Order line ${input.lineNo} not found`);
    }

    // Update the line with server-computed price
    await trx
      .updateTable('order_lines')
      .set({
        product_unit_id: unit.id,
        qty: input.qty,
        unit_price_vnd: serverPrice,
        match_status: 'sales_edited',
      })
      .where('order_id', '=', order.id)
      .where('line_no', '=', input.lineNo)
      .execute();

    // Recompute integer order total across all lines
    const allLines = await trx
      .selectFrom('order_lines')
      .select(['qty', 'unit_price_vnd'])
      .where('order_id', '=', order.id)
      .execute();
    const totalVnd = allLines.reduce(
      (sum, l) => sum + (l.qty ?? 0) * (l.unit_price_vnd ?? 0),
      0,
    );

    // Chat orders return to awaiting_customer for customer re-confirm; manual orders stay in awaiting_review
    const nextStatus: 'awaiting_customer' | 'awaiting_review' =
      order.conversation_id ? 'awaiting_customer' : 'awaiting_review';
    const updated = await transitionOrderStatus(trx, {
      orderId: order.id,
      from: fromStatus,
      to: nextStatus,
      expectedVersion: input.expectedVersion,
      totalVnd,
    });

    // Learn customer-scoped alias from extracted product_query (falling back to raw_text if absent)
    let aliasLearned = false;
    const aliasPhrase = existingLine.product_query ?? existingLine.raw_text;
    if (
      order.conversation_id &&
      existingLine.old_product_id !== input.productId &&
      aliasPhrase
    ) {
      aliasLearned = await recordCustomerAlias(trx, {
        tenantId: input.tenantId,
        customerId: order.customer_id,
        productId: input.productId,
        rawPhrase: aliasPhrase,
      });
    }

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: order.id,
        actor: input.actor,
        type: 'order.line_edited',
        payload: {
          lineNo: input.lineNo,
          before: {
            productId: existingLine.old_product_id,
            productUnitId: existingLine.product_unit_id,
            qty: existingLine.qty,
            unitPriceVnd: existingLine.unit_price_vnd,
          },
          after: {
            productId: input.productId,
            productUnitId: unit.id,
            qty: input.qty,
            unitPriceVnd: serverPrice,
          },
          newVersion: updated.version,
          totalVnd,
          aliasLearned,
        },
      })
      .execute();

    if (order.conversation_id) {
      await trx
        .insertInto('messages')
        .values({
          tenant_id: input.tenantId,
          conversation_id: order.conversation_id,
          channel: 'system',
          channel_message_id: `sales-edit:${order.id}:v${updated.version}:${randomUUID()}`,
          direction: 'outbound',
          text: `Nhân viên sale vừa cập nhật đơn sang bản v${updated.version} (${unit.product_name} x ${input.qty} ${unit.unit_name}, tổng ${totalVnd.toLocaleString('vi-VN')} đ). Anh/chị vui lòng bấm Xác nhận lại bản mới nhé.`,
        })
        .execute();
    }

    return {
      orderId: updated.id,
      status: nextStatus,
      version: updated.version,
      totalVnd,
      aliasLearned,
    };
  });
}

export async function salesRejectOrder(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    orderId: string;
    expectedVersion: number;
    actor: string;
    reason: string;
    boss?: PgBoss;
  },
): Promise<{ orderId: string; status: 'rejected'; version: number }> {
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const updated = await transitionOrderStatus(trx, {
      orderId: input.orderId,
      from: 'awaiting_review',
      to: 'rejected',
      expectedVersion: input.expectedVersion,
    });
    await advanceConversationLastProcessedSeq(trx, updated.conversation_id);

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: updated.id,
        actor: input.actor,
        type: 'order.rejected',
        payload: { version: updated.version, reason: input.reason },
      })
      .execute();

    if (input.boss && updated.conversation_id) {
      await input.boss.send(
        NOTIFY_CUSTOMER_QUEUE,
        {
          tenantId: input.tenantId,
          orderId: updated.id,
          conversationId: updated.conversation_id,
          event: 'order.rejected',
          reason: input.reason,
        },
        { db: fromKysely(trx) },
      );
    }

    return {
      orderId: updated.id,
      status: 'rejected',
      version: updated.version,
    };
  });
}

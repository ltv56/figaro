import { createHash } from 'node:crypto';
import type { TenantDb } from '../db/tenant-db.js';
import { IdempotencyKeyMismatchError } from './approve.js';
import { lookupUnitPriceVnd } from './pricing.js';
import { InvalidOrderEditError } from './sales-actions.js';
import { OrderNotFoundError } from './state-machine.js';

export interface ManualOrderLineInput {
  productId: string;
  productUnitId: string;
  qty: number;
}

export interface CreateManualOrderInput {
  tenantId: string;
  customerId: string;
  lines: ManualOrderLineInput[];
  idempotencyKey: string;
  actor: string;
  createdByUserId?: string;
}

export interface ManualOrderLineResult {
  lineNo: number;
  productId: string;
  productUnitId: string;
  productName: string;
  unitName: string;
  qty: number;
  unitPriceVnd: number;
}

export interface CreateManualOrderResult {
  orderId: string;
  status: 'awaiting_review';
  source: 'manual';
  version: number;
  totalVnd: number;
  lines: ManualOrderLineResult[];
  replayed: boolean;
}

function hashManualOrderRequest(
  customerId: string,
  lines: ManualOrderLineInput[],
): string {
  return createHash('sha256')
    .update(JSON.stringify({ customerId, lines }))
    .digest('hex');
}

export async function createManualOrder(
  tenantDb: TenantDb,
  input: CreateManualOrderInput,
): Promise<CreateManualOrderResult> {
  if (input.lines.length === 0) {
    throw new InvalidOrderEditError('Order must contain at least one line');
  }

  const scope = `create_order:${input.actor}`;
  const requestHash = hashManualOrderRequest(input.customerId, input.lines);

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

      const saved = existing.response_body as Omit<
        CreateManualOrderResult,
        'replayed'
      >;
      return {
        ...saved,
        replayed: true,
      };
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

    const customer = await trx
      .selectFrom('customers')
      .select(['id', 'tier'])
      .where('id', '=', input.customerId)
      .executeTakeFirst();
    if (!customer) {
      throw new OrderNotFoundError(`Customer ${input.customerId} not found`);
    }

    const resolvedLines: ManualOrderLineResult[] = [];
    let totalVnd = 0;

    for (let i = 0; i < input.lines.length; i += 1) {
      const line = input.lines[i]!;
      if (!Number.isInteger(line.qty) || line.qty <= 0) {
        throw new InvalidOrderEditError(
          `Line ${i + 1}: qty must be a positive integer`,
        );
      }
      if (line.qty > maxLineQty) {
        throw new InvalidOrderEditError(
          `Line ${i + 1}: qty ${line.qty} exceeds tenant max_line_qty (${maxLineQty})`,
        );
      }

      const unit = await trx
        .selectFrom('product_units')
        .innerJoin('products', 'products.id', 'product_units.product_id')
        .select([
          'product_units.id',
          'product_units.product_id',
          'product_units.unit_name',
          'products.name as product_name',
          'products.active as product_active',
        ])
        .where('product_units.id', '=', line.productUnitId)
        .where('product_units.product_id', '=', line.productId)
        .executeTakeFirst();

      if (!unit || !unit.product_active) {
        throw new InvalidOrderEditError(
          `Line ${i + 1}: active product unit ${line.productUnitId} not found for product ${line.productId}`,
        );
      }

      const unitPriceVnd = await lookupUnitPriceVnd(trx, {
        productUnitId: unit.id,
        tier: customer.tier,
      });
      if (unitPriceVnd === null) {
        throw new InvalidOrderEditError(
          `Line ${i + 1}: no price configured for unit ${unit.id} and tier ${customer.tier}`,
        );
      }

      totalVnd += line.qty * unitPriceVnd;
      resolvedLines.push({
        lineNo: i + 1,
        productId: unit.product_id,
        productUnitId: unit.id,
        productName: unit.product_name,
        unitName: unit.unit_name,
        qty: line.qty,
        unitPriceVnd,
      });
    }

    const order = await trx
      .insertInto('orders')
      .values({
        tenant_id: input.tenantId,
        conversation_id: null,
        customer_id: customer.id,
        status: 'awaiting_review',
        source: 'manual',
        created_by: input.createdByUserId ?? null,
        total_vnd: totalVnd,
        idempotency_key: `manual:${input.actor}:${input.idempotencyKey}`,
        version: 1,
      })
      .returning(['id', 'version', 'total_vnd'])
      .executeTakeFirstOrThrow();

    for (const rl of resolvedLines) {
      await trx
        .insertInto('order_lines')
        .values({
          tenant_id: input.tenantId,
          order_id: order.id,
          line_no: rl.lineNo,
          raw_text: null,
          product_query: null,
          product_unit_id: rl.productUnitId,
          qty: rl.qty,
          unit_price_vnd: rl.unitPriceVnd,
          match_status: 'manual',
          match_score: null,
          candidates: null,
        })
        .execute();
    }

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: order.id,
        actor: input.actor,
        type: 'order.manual_created',
        payload: {
          customerId: customer.id,
          lineCount: resolvedLines.length,
          totalVnd,
        },
      })
      .execute();

    const responsePayload: Omit<CreateManualOrderResult, 'replayed'> = {
      orderId: order.id,
      status: 'awaiting_review',
      source: 'manual',
      version: order.version,
      totalVnd: order.total_vnd,
      lines: resolvedLines,
    };

    await trx
      .updateTable('idempotency_keys')
      .set({
        status_code: 201,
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

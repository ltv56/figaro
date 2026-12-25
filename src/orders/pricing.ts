import type { Transaction } from 'kysely';
import type { Database } from '../db/types.js';

export async function lookupUnitPriceVnd(
  trx: Transaction<Database>,
  input: { productUnitId: string; tier: string; at?: Date },
): Promise<number | null> {
  const at = input.at ?? new Date();
  const row = await trx
    .selectFrom('price_list')
    .select(['price_vnd'])
    .where('product_unit_id', '=', input.productUnitId)
    .where('tier', '=', input.tier)
    .where('valid_from', '<=', at)
    .orderBy('valid_from', 'desc')
    .limit(1)
    .executeTakeFirst();

  return row ? row.price_vnd : null;
}

export async function getLastOrderProductIds(
  trx: Transaction<Database>,
  input: { customerId: string },
): Promise<Set<string>> {
  const lastOrder = await trx
    .selectFrom('orders')
    .select(['id'])
    .where('customer_id', '=', input.customerId)
    .where('status', 'in', ['confirmed', 'shipping', 'delivered'])
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();

  if (!lastOrder) return new Set();

  const lines = await trx
    .selectFrom('order_lines')
    .innerJoin(
      'product_units',
      'product_units.id',
      'order_lines.product_unit_id',
    )
    .select(['product_units.product_id'])
    .where('order_lines.order_id', '=', lastOrder.id)
    .execute();

  return new Set(lines.map((l) => l.product_id));
}

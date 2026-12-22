import { sql } from 'kysely';
import type { TenantDb } from '../db/tenant-db.js';
import { OrderNotFoundError } from '../orders/state-machine.js';

export interface CustomerLedgerEntry {
  id: string;
  customerId: string;
  amountVnd: number;
  type: string;
  orderId: string | null;
  idempotencyKey: string;
  note: string | null;
  actor: string;
  createdAt: Date;
}

export interface CustomerLedgerSummary {
  customerId: string;
  creditLimitVnd: number | null;
  balanceVnd: number;
  entries: CustomerLedgerEntry[];
}

export async function getCustomerLedger(
  tenantDb: TenantDb,
  input: { tenantId: string; customerId: string },
): Promise<CustomerLedgerSummary> {
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const customer = await trx
      .selectFrom('customers')
      .select(['id', 'credit_limit_vnd'])
      .where('id', '=', input.customerId)
      .executeTakeFirst();
    if (!customer) {
      throw new OrderNotFoundError(`Customer ${input.customerId} not found`);
    }

    const sumRes = await sql<{ balance: number }>`
      SELECT COALESCE(SUM(amount_vnd), 0)::bigint AS balance
      FROM customer_ledger
      WHERE customer_id = ${input.customerId}::uuid
    `.execute(trx);
    const balanceVnd = sumRes.rows[0]?.balance ?? 0;

    const rows = await trx
      .selectFrom('customer_ledger')
      .select([
        'id',
        'customer_id',
        'amount_vnd',
        'type',
        'order_id',
        'idempotency_key',
        'note',
        'actor',
        'created_at',
      ])
      .where('customer_id', '=', input.customerId)
      .orderBy('created_at', 'asc')
      .execute();

    return {
      customerId: customer.id,
      creditLimitVnd: customer.credit_limit_vnd,
      balanceVnd,
      entries: rows.map((r) => ({
        id: r.id,
        customerId: r.customer_id,
        amountVnd: r.amount_vnd,
        type: r.type,
        orderId: r.order_id,
        idempotencyKey: r.idempotency_key,
        note: r.note,
        actor: r.actor,
        createdAt: r.created_at,
      })),
    };
  });
}

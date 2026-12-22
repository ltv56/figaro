import { sql } from 'kysely';
import type { TenantDb } from '../db/tenant-db.js';
import { IdempotencyKeyMismatchError } from '../orders/approve.js';
import { InvalidOrderEditError } from '../orders/sales-actions.js';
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

export interface RecordPaymentResult {
  entryId: string;
  customerId: string;
  amountVnd: number;
  balanceVnd: number;
  replayed: boolean;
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

export async function recordCustomerPayment(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    customerId: string;
    amountVnd: number;
    idempotencyKey: string;
    note?: string;
    actor: string;
  },
): Promise<RecordPaymentResult> {
  if (!Number.isSafeInteger(input.amountVnd) || input.amountVnd <= 0) {
    throw new InvalidOrderEditError('amountVnd must be a positive integer');
  }

  const ledgerKey = `payment:${input.idempotencyKey}`;
  const signedAmount = -input.amountVnd;

  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const customer = await trx
      .selectFrom('customers')
      .select(['id'])
      .where('id', '=', input.customerId)
      .executeTakeFirst();
    if (!customer) {
      throw new OrderNotFoundError(`Customer ${input.customerId} not found`);
    }

    const inserted = await trx
      .insertInto('customer_ledger')
      .values({
        tenant_id: input.tenantId,
        customer_id: input.customerId,
        amount_vnd: signedAmount,
        type: 'payment',
        order_id: null,
        idempotency_key: ledgerKey,
        note: input.note?.trim() || null,
        actor: input.actor,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'idempotency_key']).doNothing(),
      )
      .returning(['id'])
      .executeTakeFirst();

    let entryId: string;
    let replayed = false;

    if (inserted) {
      entryId = inserted.id;
      await trx
        .insertInto('audit_events')
        .values({
          tenant_id: input.tenantId,
          order_id: null,
          actor: input.actor,
          type: 'customer.payment_recorded',
          payload: {
            entryId,
            customerId: input.customerId,
            amountVnd: input.amountVnd,
            idempotencyKey: input.idempotencyKey,
          },
        })
        .execute();
    } else {
      const existing = await trx
        .selectFrom('customer_ledger')
        .select(['id', 'customer_id', 'amount_vnd'])
        .where('idempotency_key', '=', ledgerKey)
        .executeTakeFirstOrThrow();

      if (
        existing.customer_id !== input.customerId ||
        existing.amount_vnd !== signedAmount
      ) {
        throw new IdempotencyKeyMismatchError(
          `Idempotency-Key "${input.idempotencyKey}" already used with a different payment payload`,
        );
      }
      entryId = existing.id;
      replayed = true;
    }

    const sumRes = await sql<{ balance: number }>`
      SELECT COALESCE(SUM(amount_vnd), 0)::bigint AS balance
      FROM customer_ledger
      WHERE customer_id = ${input.customerId}::uuid
    `.execute(trx);

    return {
      entryId,
      customerId: input.customerId,
      amountVnd: input.amountVnd,
      balanceVnd: sumRes.rows[0]?.balance ?? 0,
      replayed,
    };
  });
}

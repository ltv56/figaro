import type { TenantDb } from '../db/tenant-db.js';
import { OrderNotFoundError } from '../orders/state-machine.js';

export async function listCustomers(
  tenantDb: TenantDb,
  input: { tenantId: string; limit: number; offset: number },
) {
  const rows = await tenantDb.withTenant(input.tenantId, (trx) =>
    trx
      .selectFrom('customers')
      .select(['id', 'name', 'phone', 'tier', 'credit_limit_vnd'])
      .orderBy('name')
      .orderBy('id')
      .limit(input.limit)
      .offset(input.offset)
      .execute(),
  );
  return rows.map(({ credit_limit_vnd, ...row }) => ({
    ...row,
    creditLimitVnd: credit_limit_vnd,
  }));
}

export async function setCreditLimit(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    customerId: string;
    creditLimitVnd: number | null;
    actor: string;
  },
) {
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    // The same lock approval takes, so an approval sees the old limit or the new one
    const customer = await trx
      .selectFrom('customers')
      .select('credit_limit_vnd')
      .where('id', '=', input.customerId)
      .forUpdate()
      .executeTakeFirst();
    if (!customer) {
      throw new OrderNotFoundError(`Customer ${input.customerId} not found`);
    }

    await trx
      .updateTable('customers')
      .set({ credit_limit_vnd: input.creditLimitVnd })
      .where('id', '=', input.customerId)
      .execute();
    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: null,
        actor: input.actor,
        type: 'customer.credit_limit_set',
        payload: {
          customerId: input.customerId,
          before: customer.credit_limit_vnd,
          after: input.creditLimitVnd,
        },
      })
      .execute();

    return {
      customerId: input.customerId,
      creditLimitVnd: input.creditLimitVnd,
    };
  });
}

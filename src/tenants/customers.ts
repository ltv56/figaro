import type { TenantDb } from '../db/tenant-db.js';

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

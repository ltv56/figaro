import { parseArgs } from 'node:util';
import { z } from 'zod';
import { createAppPool } from '../db/pool.js';
import { createTenantDb } from '../db/tenant-db.js';
import { createUser, type StaffUserSummary } from './users.js';

const InputSchema = z.object({
  tenant: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254),
  role: z.enum(['sales', 'warehouse', 'accountant', 'admin']),
  APP_DATABASE_URL: z.string().min(1),
  STAFF_PASSWORD: z.string().min(8).max(256),
});

// The password comes from the environment so it never shows in the process list
export async function runStaffCreate(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<StaffUserSummary> {
  const { values } = parseArgs({
    args: argv,
    options: {
      tenant: { type: 'string' },
      email: { type: 'string' },
      role: { type: 'string' },
    },
  });
  const parsed = InputSchema.safeParse({
    ...values,
    APP_DATABASE_URL: env['APP_DATABASE_URL'],
    STAFF_PASSWORD: env['STAFF_PASSWORD'],
  });
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; '),
    );
  }
  const input = parsed.data;

  const tenantDb = createTenantDb(createAppPool(input.APP_DATABASE_URL));
  try {
    const tenantId = await tenantDb.lookupTenantIdBySlug(input.tenant);
    if (!tenantId) {
      throw new Error(`Tenant ${input.tenant} not found`);
    }
    return await createUser(tenantDb, {
      tenantId,
      email: input.email,
      password: input.STAFF_PASSWORD,
      role: input.role,
      actor: 'cli',
    });
  } finally {
    await tenantDb.close();
  }
}

import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AuthError, signToken, type AuthRole } from '../api/auth.js';
import type { TenantDb } from '../db/tenant-db.js';

const scrypt = promisify(scryptCb);
const SCRYPT_KEYLEN = 64;
const DUMMY_HASH =
  'scrypt$00000000000000000000000000000000$' + '00'.repeat(SCRYPT_KEYLEN);

export type StaffRole = 'sales' | 'warehouse' | 'accountant' | 'admin';

export interface StaffUserSummary {
  id: string;
  tenantId: string;
  email: string;
  role: StaffRole;
  active: boolean;
}

export class StaffEmailTakenError extends Error {
  constructor(email: string) {
    super(`A staff account for ${email} already exists`);
    this.name = 'StaffEmailTakenError';
  }
}

export class StaffUserNotFoundError extends Error {
  constructor(userId: string) {
    super(`Staff account ${userId} not found`);
    this.name = 'StaffUserNotFoundError';
  }
}

export class LastAdminError extends Error {
  constructor() {
    super('At least one active admin account is required');
    this.name = 'LastAdminError';
  }
}

// Postgres 23505: unique violation
function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { code?: unknown }).code === '23505'
  );
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 8 || password.length > 256) {
    throw new Error('Password must be between 8 and 256 characters');
  }
  const salt = randomBytes(16).toString('hex');
  const derived = (await scrypt(password, salt, SCRYPT_KEYLEN)) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, hexHash] = parts as [string, string, string];
  const expected = Buffer.from(hexHash, 'hex');
  if (expected.length !== SCRYPT_KEYLEN) {
    return false;
  }
  const derived = (await scrypt(password, salt, SCRYPT_KEYLEN)) as Buffer;
  return timingSafeEqual(derived, expected);
}

export async function createUser(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    email: string;
    password: string;
    role: StaffRole;
    active?: boolean;
    actor?: string;
  },
): Promise<StaffUserSummary> {
  const email = normalizeEmail(input.email);
  const passwordHash = await hashPassword(input.password);

  const row = await tenantDb
    .withTenant(input.tenantId, async (trx) => {
      const created = await trx
        .insertInto('users')
        .values({
          tenant_id: input.tenantId,
          email,
          password_hash: passwordHash,
          role: input.role,
          active: input.active ?? true,
        })
        .returning(['id', 'tenant_id', 'email', 'role', 'active'])
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('audit_events')
        .values({
          tenant_id: input.tenantId,
          order_id: null,
          actor: input.actor ?? 'system',
          type: 'user.created',
          payload: { userId: created.id, role: created.role },
        })
        .execute();
      return created;
    })
    .catch((error: unknown) => {
      throw isUniqueViolation(error) ? new StaffEmailTakenError(email) : error;
    });

  return {
    id: row.id,
    tenantId: row.tenant_id,
    email: row.email,
    role: row.role as StaffRole,
    active: row.active,
  };
}

export async function listStaffUsers(
  tenantDb: TenantDb,
  tenantId: string,
): Promise<Omit<StaffUserSummary, 'tenantId'>[]> {
  const rows = await tenantDb.withTenant(tenantId, (trx) =>
    trx
      .selectFrom('users')
      .select(['id', 'email', 'role', 'active'])
      .orderBy('email', 'asc')
      .execute(),
  );
  return rows.map((row) => ({ ...row, role: row.role as StaffRole }));
}

export async function updateStaffUser(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    userId: string;
    role?: StaffRole;
    active?: boolean;
    actor: string;
  },
): Promise<Omit<StaffUserSummary, 'tenantId'>> {
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    // Every change locks the admins first, so two changes cannot both take the last one
    const admins = await trx
      .selectFrom('users')
      .select('id')
      .where('role', '=', 'admin')
      .where('active', '=', true)
      .orderBy('id')
      .forUpdate()
      .execute();
    const before = await trx
      .selectFrom('users')
      .select(['id', 'email', 'role', 'active'])
      .where('id', '=', input.userId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) {
      throw new StaffUserNotFoundError(input.userId);
    }

    const role = input.role ?? (before.role as StaffRole);
    const active = input.active ?? before.active;
    const losesAdmin =
      admins.some((a) => a.id === before.id) && (role !== 'admin' || !active);
    if (losesAdmin && admins.length === 1) {
      throw new LastAdminError();
    }

    await trx
      .updateTable('users')
      .set({ role, active, updated_at: new Date() })
      .where('id', '=', before.id)
      .execute();
    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: null,
        actor: input.actor,
        type: 'user.updated',
        payload: {
          userId: before.id,
          before: { role: before.role, active: before.active },
          after: { role, active },
        },
      })
      .execute();

    return { id: before.id, email: before.email, role, active };
  });
}

export async function authenticateUser(
  tenantDb: TenantDb,
  input: {
    tenantSlug: string;
    email: string;
    password: string;
    jwtSecret: string;
    ttlSeconds?: number;
  },
): Promise<{
  token: string;
  expiresInSeconds: number;
  user: StaffUserSummary;
}> {
  const tenantId = await tenantDb.lookupTenantIdBySlug(input.tenantSlug.trim());
  if (!tenantId) {
    // Run dummy scrypt to keep timing uniform without leaking tenant existence
    await verifyPassword(input.password, DUMMY_HASH);
    throw new AuthError(401, 'Invalid email or password');
  }

  const email = normalizeEmail(input.email);
  const user = await tenantDb.withTenant(tenantId, (trx) =>
    trx
      .selectFrom('users')
      .select(['id', 'tenant_id', 'email', 'password_hash', 'role', 'active'])
      .where('email', '=', email)
      .executeTakeFirst(),
  );

  if (!user) {
    await verifyPassword(input.password, DUMMY_HASH);
    throw new AuthError(401, 'Invalid email or password');
  }

  const valid = await verifyPassword(input.password, user.password_hash);
  if (!valid || !user.active) {
    throw new AuthError(401, 'Invalid email or password');
  }

  const ttlSeconds = input.ttlSeconds ?? 3600;
  const token = signToken(
    {
      sub: `user:${user.id}`,
      userId: user.id,
      tenantId: user.tenant_id,
      role: user.role as AuthRole,
    },
    { secret: input.jwtSecret, ttlSeconds },
  );

  await tenantDb.withTenant(tenantId, (trx) =>
    trx
      .insertInto('audit_events')
      .values({
        tenant_id: tenantId,
        order_id: null,
        actor: `user:${user.id}`,
        type: 'user.login',
        payload: { userId: user.id, role: user.role },
      })
      .execute(),
  );

  return {
    token,
    expiresInSeconds: ttlSeconds,
    user: {
      id: user.id,
      tenantId: user.tenant_id,
      email: user.email,
      role: user.role as StaffRole,
      active: user.active,
    },
  };
}

export async function assertActiveStaffUser(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    userId: string;
    allowedRoles: readonly AuthRole[];
  },
): Promise<StaffRole> {
  const user = await tenantDb.withTenant(input.tenantId, (trx) =>
    trx
      .selectFrom('users')
      .select(['active', 'role'])
      .where('id', '=', input.userId)
      .executeTakeFirst(),
  );

  if (!user || !user.active) {
    throw new AuthError(401, 'User account is inactive or revoked');
  }
  if (!input.allowedRoles.includes(user.role as AuthRole)) {
    throw new AuthError(
      403,
      `Role ${user.role} is not permitted for this endpoint`,
    );
  }
  return user.role as StaffRole;
}

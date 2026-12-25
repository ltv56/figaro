import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { LlmProvider } from '../src/agent/llm-provider.js';
import {
  FIGARO_RUNTIME,
  ManagedFigaroRuntime,
} from '../src/api/runtime.service.js';
import { AppModule } from '../src/app.module.js';
import { runStaffCreate } from '../src/auth/staff-create.js';
import { createUser, updateStaffUser } from '../src/auth/users.js';
import {
  bootstrapPgBossOwner,
  createAppBoss,
} from '../src/conversation/queue.js';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { seedTenantA } from '../src/db/seed.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';

describe('Staff administration', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let tenantDb: TenantDb;
  let appBoss: PgBoss;
  let app: INestApplication;
  let baseUrl: string;
  let tenantId: string;
  let appUri: string;
  const jwtSecret = 'test-secret-admin-at-least-32-characters!';

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 8 });
    await runMigrations(ownerPool, { appPassword });
    await bootstrapPgBossOwner(container.getConnectionUri(), ownerPool);

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    appUri = url.toString();
    appPool = createAppPool(appUri, { max: 10 });
    tenantDb = createTenantDb(appPool);
    appBoss = await createAppBoss(appUri);

    const seeded = await seedTenantA(ownerPool);
    tenantId = seeded.tenantId;

    const dummyProvider: LlmProvider = {
      model: 'fake',
      async callStructured() {
        throw new Error('unused');
      },
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ManagedFigaroRuntime)
      .useValue({})
      .overrideProvider(FIGARO_RUNTIME)
      .useValue({
        appPool,
        tenantDb,
        boss: appBoss,
        provider: dummyProvider,
        jwtSecret,
      })
      .compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await appBoss?.stop({ graceful: false });
    await appPool?.end();
    await ownerPool?.end();
    await container?.stop();
  });

  async function login(email: string, password: string, slug = 'minh-an') {
    return fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantSlug: slug, email, password }),
    });
  }

  const cli = (args: string[], password?: string) =>
    runStaffCreate(args, {
      APP_DATABASE_URL: appUri,
      STAFF_PASSWORD: password,
    });

  async function tokenOf(email: string, password: string, slug = 'minh-an') {
    const res = await login(email, password, slug);
    return ((await res.json()) as { token: string }).token;
  }

  const api = (
    method: string,
    path: string,
    token: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const adminToken = () => tokenOf('boss@minhan.local', 'AdminPassword#1');

  test('the command line creates the first admin, who can log in', async () => {
    const args = [
      '--tenant',
      'minh-an',
      '--email',
      'Boss@MinhAn.local',
      '--role',
      'admin',
    ];
    const user = await cli(args, 'AdminPassword#1');
    expect(user).toMatchObject({ email: 'boss@minhan.local', role: 'admin' });
    expect((await login('boss@minhan.local', 'AdminPassword#1')).status).toBe(
      200,
    );

    const audit = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('audit_events')
        .select(['actor', 'payload'])
        .where('type', '=', 'user.created')
        .execute(),
    );
    expect(audit).toEqual([
      { actor: 'cli', payload: { userId: user.id, role: 'admin' } },
    ]);

    await expect(cli(args, 'AdminPassword#1')).rejects.toThrow(
      'already exists',
    );
  });

  test('the command line rejects bad input', async () => {
    const args = (tenant: string, email: string, role: string) => [
      '--tenant',
      tenant,
      '--email',
      email,
      '--role',
      role,
    ];
    const ok = args('minh-an', 'x@minhan.local', 'sales');

    await expect(
      cli(args('nobody', 'x@minhan.local', 'sales'), 'Password#123'),
    ).rejects.toThrow('Tenant nobody not found');
    await expect(
      cli(args('minh-an', 'x@minhan.local', 'root'), 'Password#123'),
    ).rejects.toThrow('role');
    await expect(
      cli(args('minh-an', 'not-an-email', 'sales'), 'Password#123'),
    ).rejects.toThrow('email');
    await expect(cli(ok, 'short')).rejects.toThrow('STAFF_PASSWORD');
    await expect(cli(ok)).rejects.toThrow('STAFF_PASSWORD');
  });

  test('an admin creates and lists staff accounts', async () => {
    const admin = await adminToken();
    const input = {
      email: 'Sale@minhan.local',
      password: 'SalePassword#1',
      role: 'sales',
    };

    const created = await api('POST', '/admin/users', admin, input);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      email: 'sale@minhan.local',
      role: 'sales',
      active: true,
    });
    expect((await api('POST', '/admin/users', admin, input)).status).toBe(409);
    expect(
      (
        await api('POST', '/admin/users', admin, {
          ...input,
          role: 'customer',
        })
      ).status,
    ).toBe(400);

    const listed = await api('GET', '/admin/users', admin);
    expect(listed.status).toBe(200);
    const text = await listed.text();
    expect(text).not.toContain('password');
    expect(text).not.toContain('scrypt$');
    const { users } = JSON.parse(text) as { users: { email: string }[] };
    expect(users.map((u) => u.email)).toEqual([
      'boss@minhan.local',
      'sale@minhan.local',
    ]);

    const sales = await tokenOf('sale@minhan.local', 'SalePassword#1');
    expect((await api('GET', '/admin/users', sales)).status).toBe(403);
    expect((await api('POST', '/admin/users', sales, input)).status).toBe(403);
  });

  const createStaff = (
    email: string,
    role: 'admin' | 'sales',
    tenant = tenantId,
  ) =>
    createUser(tenantDb, {
      tenantId: tenant,
      email,
      password: 'StaffPassword#1',
      role,
    });

  test('locking and role changes apply to the next request', async () => {
    const admin = await adminToken();
    const staff = await createStaff('moving@minhan.local', 'sales');
    const token = await tokenOf(staff.email, 'StaffPassword#1');
    const patch = (body: unknown) =>
      api('PATCH', `/admin/users/${staff.id}`, admin, body);
    const queue = () => api('GET', '/review-queue', token);

    expect((await queue()).status).toBe(200);
    expect((await patch({ role: 'warehouse' })).status).toBe(200);
    expect((await queue()).status).toBe(403);

    const locked = await patch({ active: false });
    expect(await locked.json()).toMatchObject({
      role: 'warehouse',
      active: false,
    });
    expect((await queue()).status).toBe(401);

    expect((await patch({ active: true, role: 'sales' })).status).toBe(200);
    expect((await queue()).status).toBe(200);

    expect((await patch({})).status).toBe(400);
    expect(
      (
        await api('PATCH', `/admin/users/${randomUUID()}`, admin, {
          active: false,
        })
      ).status,
    ).toBe(404);
    expect(
      (await api('PATCH', '/admin/users/abc', admin, { active: false })).status,
    ).toBe(400);
  });

  test('an admin cannot see or change another tenant staff', async () => {
    const other = await ownerPool.query<{ id: string }>(
      `INSERT INTO tenants (slug, name) VALUES ('other', 'Other') RETURNING id`,
    );
    const stranger = await createStaff(
      'stranger@other.local',
      'sales',
      other.rows[0]!.id,
    );
    const admin = await adminToken();

    const res = await api('PATCH', `/admin/users/${stranger.id}`, admin, {
      active: false,
    });
    expect(res.status).toBe(404);
    const listed = await api('GET', '/admin/users', admin);
    expect(await listed.text()).not.toContain('stranger@other.local');
  });

  test('the last active admin cannot be locked or demoted', async () => {
    const admin = await adminToken();
    const { users } = (await (
      await api('GET', '/admin/users', admin)
    ).json()) as { users: { id: string; email: string }[] };
    const boss = users.find((u) => u.email === 'boss@minhan.local')!;

    for (const body of [{ active: false }, { role: 'sales' }]) {
      const res = await api('PATCH', `/admin/users/${boss.id}`, admin, body);
      expect(res.status).toBe(409);
    }
  });

  test('two admins locking each other at once leave one active', async () => {
    const tenant = await ownerPool.query<{ id: string }>(
      `INSERT INTO tenants (slug, name) VALUES ('race', 'Race') RETURNING id`,
    );
    const raceId = tenant.rows[0]!.id;
    const a = await createStaff('a@race.local', 'admin', raceId);
    const b = await createStaff('b@race.local', 'admin', raceId);
    const set = (userId: string, active: boolean) =>
      updateStaffUser(tenantDb, {
        tenantId: raceId,
        userId,
        active,
        actor: 'test',
      });

    for (let round = 0; round < 20; round++) {
      const results = await Promise.allSettled([
        set(a.id, false),
        set(b.id, false),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      await set(a.id, true);
      await set(b.id, true);
    }
  });

  test('admin and accountant can page through customers', async () => {
    const admin = await adminToken();
    await createUser(tenantDb, {
      tenantId,
      email: 'acc@minhan.local',
      password: 'StaffPassword#1',
      role: 'accountant',
    });
    const accountant = await tokenOf('acc@minhan.local', 'StaffPassword#1');
    await ownerPool.query(
      `INSERT INTO customers (tenant_id, name, phone, tier)
       SELECT id, 'Other customer', '0000000001', 'retail'
       FROM tenants WHERE slug = 'other'`,
    );

    const res = await api('GET', '/customers', accountant);
    expect(res.status).toBe(200);
    const { customers } = (await res.json()) as {
      customers: { id: string; name: string; creditLimitVnd: number | null }[];
    };
    expect(customers.length).toBeGreaterThan(1);
    expect(customers.map((c) => c.name)).not.toContain('Other customer');
    expect(customers[0]).toHaveProperty('creditLimitVnd', null);

    const page = await api('GET', '/customers?limit=1&offset=1', admin);
    expect(await page.json()).toEqual({ customers: [customers[1]] });

    for (const query of ['limit=0', 'limit=501', 'offset=-1', 'limit=x']) {
      expect((await api('GET', `/customers?${query}`, admin)).status).toBe(400);
    }
    await createUser(tenantDb, {
      tenantId,
      email: 'wh@minhan.local',
      password: 'StaffPassword#1',
      role: 'warehouse',
    });
    const warehouse = await tokenOf('wh@minhan.local', 'StaffPassword#1');
    expect((await api('GET', '/customers', warehouse)).status).toBe(403);
  });

  test('a credit limit set by an admin blocks approval until removed', async () => {
    const admin = await adminToken();
    const { customers } = (await (
      await api('GET', '/customers', admin)
    ).json()) as { customers: { id: string }[] };
    const customerId = customers[0]!.id;
    const setLimit = (body: unknown, token = admin, id = customerId) =>
      api('PUT', `/admin/customers/${id}/credit-limit`, token, body);

    const { rows } = await ownerPool.query<{
      product_id: string;
      unit_id: string;
    }>(
      `SELECT u.product_id, u.id AS unit_id
       FROM product_units u
       JOIN price_list pl ON pl.product_unit_id = u.id
       JOIN customers c ON c.id = $1 AND c.tier = pl.tier
       JOIN inventory i ON i.product_id = u.product_id AND i.on_hand > i.reserved + u.base_qty
       LIMIT 1`,
      [customerId],
    );
    const order = await api(
      'POST',
      '/orders',
      admin,
      {
        customerId,
        lines: [
          {
            productId: rows[0]!.product_id,
            productUnitId: rows[0]!.unit_id,
            qty: 1,
          },
        ],
      },
      { 'idempotency-key': 'limit-order' },
    );
    const { orderId, version } = (await order.json()) as {
      orderId: string;
      version: number;
    };
    const approve = (key: string) =>
      api('POST', `/orders/${orderId}/approve`, admin, undefined, {
        'idempotency-key': key,
        'if-match': String(version),
      });

    const set = await setLimit({ creditLimitVnd: 0 });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ customerId, creditLimitVnd: 0 });
    expect((await approve('limit-blocked')).status).toBe(409);

    expect((await setLimit({ creditLimitVnd: null })).status).toBe(200);
    expect((await approve('limit-removed')).status).toBe(200);

    const audit = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('audit_events')
        .select('payload')
        .where('type', '=', 'customer.credit_limit_set')
        .orderBy('created_at')
        .execute(),
    );
    expect(audit.map((a) => a.payload)).toEqual([
      { customerId, before: null, after: 0 },
      { customerId, before: 0, after: null },
    ]);

    for (const creditLimitVnd of [-1, 1.5, 1e13, undefined]) {
      expect((await setLimit({ creditLimitVnd })).status).toBe(400);
    }
    const stranger = await ownerPool.query<{ id: string }>(
      `SELECT id FROM customers WHERE name = 'Other customer'`,
    );
    for (const id of [randomUUID(), stranger.rows[0]!.id]) {
      expect((await setLimit({ creditLimitVnd: 1 }, admin, id)).status).toBe(
        404,
      );
    }
    const accountant = await tokenOf('acc@minhan.local', 'StaffPassword#1');
    expect((await setLimit({ creditLimitVnd: 1 }, accountant)).status).toBe(
      403,
    );
  });
});

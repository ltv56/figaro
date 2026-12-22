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
});

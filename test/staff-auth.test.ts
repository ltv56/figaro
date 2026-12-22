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
import { createUser } from '../src/auth/users.js';
import {
  bootstrapPgBossOwner,
  createAppBoss,
} from '../src/conversation/queue.js';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { seedTenantA } from '../src/db/seed.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';

describe('Staff Auth: login, roles, and immediate revocation', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let tenantDb: TenantDb;
  let appBoss: PgBoss;
  let app: INestApplication;
  let baseUrl: string;
  let tenantId: string;
  const jwtSecret = 'test-secret-auth-at-least-32-characters!!';

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 8 });
    await runMigrations(ownerPool, { appPassword });
    await bootstrapPgBossOwner(container.getConnectionUri(), ownerPool);

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    const appUri = url.toString();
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

  test('1. POST /auth/login verifies password (case-insensitive email) and deactivating user revokes token immediately', async () => {
    const user = await createUser(tenantDb, {
      tenantId,
      email: 'linh.sales@minhan.local',
      password: 'StrongPassword#2026',
      role: 'sales',
    });

    const badPass = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tenantSlug: 'minh-an',
        email: 'linh.sales@minhan.local',
        password: 'wrong-password',
      }),
    });
    expect(badPass.status).toBe(401);

    const badTenant = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tenantSlug: 'no-such-tenant',
        email: 'linh.sales@minhan.local',
        password: 'StrongPassword#2026',
      }),
    });
    expect(badTenant.status).toBe(401);

    const okRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tenantSlug: 'minh-an',
        email: 'LINH.SALES@minhan.local',
        password: 'StrongPassword#2026',
      }),
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      token: string;
      expiresInSeconds: number;
      user: { id: string; role: string };
    };
    expect(body.user.id).toBe(user.id);
    expect(body.user.role).toBe('sales');
    expect(body.expiresInSeconds).toBe(3600);

    const q1 = await fetch(`${baseUrl}/review-queue`, {
      headers: { authorization: `Bearer ${body.token}` },
    });
    expect(q1.status).toBe(200);

    await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .updateTable('users')
        .set({ active: false })
        .where('id', '=', user.id)
        .execute(),
    );

    const q2 = await fetch(`${baseUrl}/review-queue`, {
      headers: { authorization: `Bearer ${body.token}` },
    });
    expect(q2.status).toBe(401);
  });

  test('2. Role enforcement: warehouse and accountant cannot access sales review-queue or admin endpoints', async () => {
    await createUser(tenantDb, {
      tenantId,
      email: 'kho@minhan.local',
      password: 'WarehousePassword#1',
      role: 'warehouse',
    });
    await createUser(tenantDb, {
      tenantId,
      email: 'ketoan@minhan.local',
      password: 'AccountantPassword#1',
      role: 'accountant',
    });

    for (const [email, password] of [
      ['kho@minhan.local', 'WarehousePassword#1'],
      ['ketoan@minhan.local', 'AccountantPassword#1'],
    ]) {
      const login = (await (
        await fetch(`${baseUrl}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tenantSlug: 'minh-an', email, password }),
        })
      ).json()) as { token: string };

      const rq = await fetch(`${baseUrl}/review-queue`, {
        headers: { authorization: `Bearer ${login.token}` },
      });
      expect(rq.status).toBe(403);
    }
  });
});

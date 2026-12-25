import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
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
import { getJwtSecret, signToken } from '../src/api/auth.js';
import { configureApp } from '../src/api/configure-app.js';
import { signWebhookPayload } from '../src/api/webhook-signature.js';
import {
  FIGARO_RUNTIME,
  ManagedFigaroRuntime,
  type FigaroRuntime,
} from '../src/api/runtime.service.js';
import { AppModule } from '../src/app.module.js';
import {
  bootstrapPgBossOwner,
  createAppBoss,
} from '../src/conversation/queue.js';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { seedTenantA } from '../src/db/seed.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';

describe('REST API end-to-end (RFC 9457, JWT auth, full order flow)', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let tenantDb: TenantDb;
  let appBoss: PgBoss;
  let app: INestApplication;
  let baseUrl: string;
  let tenantId: string;
  let customerId: string;
  let customerToken: string;
  let salesToken: string;
  let adminToken: string;
  const jwtSecret = 'test-secret-key';

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 8 });
    await runMigrations(ownerPool, { appPassword });
    await bootstrapPgBossOwner(container.getConnectionUri(), ownerPool);

    const seeded = await seedTenantA(ownerPool);
    tenantId = seeded.tenantId;

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    const appUri = url.toString();

    tenantDb = createTenantDb(createAppPool(appUri, { max: 10 }));
    appBoss = await createAppBoss(appUri);

    const cust = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('customers')
        .select(['id'])
        .where('tier', '=', 'wholesale')
        .executeTakeFirstOrThrow(),
    );
    customerId = cust.id;

    customerToken = signToken(
      { sub: `customer:${customerId}`, tenantId, role: 'customer', customerId },
      { secret: jwtSecret },
    );
    salesToken = signToken(
      { sub: 'sales:linh', tenantId, role: 'sales' },
      { secret: jwtSecret },
    );
    adminToken = signToken(
      { sub: 'admin:minh', tenantId, role: 'admin' },
      { secret: jwtSecret },
    );

    const fakeProvider: LlmProvider = {
      model: 'fake-model',
      async callStructured() {
        return {
          model: 'fake-model',
          rawArguments: {
            intent: 'order',
            lines: [
              {
                raw_text: '5 bich tc den',
                product_query: 'tc den',
                qty: 5,
                unit: 'bịch',
                same_as_last_order: false,
              },
            ],
          },
          inputTokens: 100,
          cacheHitTokens: 0,
          outputTokens: 30,
          latencyMs: 5,
          costMicroUsd: 20,
        };
      },
    };

    const runtime: FigaroRuntime = {
      tenantDb,
      boss: appBoss,
      provider: fakeProvider,
      jwtSecret,
    };

    const mod = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(FIGARO_RUNTIME)
      .useValue(runtime)
      .compile();

    // Also attach runtime directly onto AppModule via custom provider
    app = mod.createNestApplication({ rawBody: true });
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    await appBoss?.stop({ graceful: false });
    await tenantDb?.close();
    await ownerPool?.end();
    await container?.stop();
  });

  test('unauthenticated request returns 401 RFC 9457 problem+json', async () => {
    const res = await fetch(`${baseUrl}/review-queue`);
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain(
      'application/problem+json',
    );
    const body = (await res.json()) as { status: number; title: string };
    expect(body.status).toBe(401);
  });

  test('GET /demo/bootstrap returns 404 unless DEMO_MODE=true', async () => {
    const prev = process.env['DEMO_MODE'];
    delete process.env['DEMO_MODE'];
    try {
      const offRes = await fetch(`${baseUrl}/demo/bootstrap?slug=minh-an`);
      expect(offRes.status).toBe(404);

      process.env['DEMO_MODE'] = 'true';
      const onRes = await fetch(`${baseUrl}/demo/bootstrap?slug=minh-an`);
      expect(onRes.status).toBe(200);
      const data = (await onRes.json()) as {
        tenant: { settings: Record<string, unknown> };
        tokens: { sales: string };
      };
      expect(data.tokens.sales.length).toBeGreaterThan(10);
      expect(JSON.stringify(data.tenant.settings)).not.toContain('whsec_');
    } finally {
      if (prev === undefined) delete process.env['DEMO_MODE'];
      else process.env['DEMO_MODE'] = prev;
    }
  });

  test('webhook requires valid per-tenant HMAC-SHA256 signature and fresh timestamp', async () => {
    const payloadStr = JSON.stringify({
      customerId,
      channelMessageId: `wh-${randomUUID()}`,
      text: '5 bich tc den',
    });

    // Missing signature -> 401
    const unsigned = await fetch(`${baseUrl}/webhooks/minh-an/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payloadStr,
    });
    expect(unsigned.status).toBe(401);

    // Wrong secret -> 401
    const nowSec = Math.floor(Date.now() / 1000);
    const badSig = await fetch(`${baseUrl}/webhooks/minh-an/chat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-figaro-timestamp': String(nowSec),
        'x-figaro-signature': signWebhookPayload(
          'wrong-secret',
          nowSec,
          payloadStr,
        ),
      },
      body: payloadStr,
    });
    expect(badSig.status).toBe(401);

    // Expired timestamp (> 5 min old) -> 401
    const oldSec = nowSec - 600;
    const expired = await fetch(`${baseUrl}/webhooks/minh-an/chat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-figaro-timestamp': String(oldSec),
        'x-figaro-signature': signWebhookPayload(
          'whsec_minh_an_dev_fake_secret',
          oldSec,
          payloadStr,
        ),
      },
      body: payloadStr,
    });
    expect(expired.status).toBe(401);

    // Valid signature + fresh timestamp -> 200
    const valid = await fetch(`${baseUrl}/webhooks/minh-an/chat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-figaro-timestamp': String(nowSec),
        'x-figaro-signature': signWebhookPayload(
          'whsec_minh_an_dev_fake_secret',
          nowSec,
          payloadStr,
        ),
      },
      body: payloadStr,
    });
    expect(valid.status).toBe(200);
  });

  test('full HTTP flow: customer message -> draft -> customer confirm -> sales approve -> audit -> cancel', async () => {
    const prevDemo = process.env['DEMO_MODE'];
    process.env['DEMO_MODE'] = 'true';
    try {
      // 1. Customer sends message with processImmediately=true (allowed in DEMO_MODE)
      const msgRes = await fetch(`${baseUrl}/conversations/new/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${customerToken}`,
        },
        body: JSON.stringify({
          text: '5 bich tc den',
          processImmediately: true,
        }),
      });
      expect(msgRes.status).toBe(201);
      const msgData = (await msgRes.json()) as {
        conversationId: string;
        turn: { orderId: string; orderVersion: number };
      };
      const orderId = msgData.turn.orderId;
      expect(orderId).toBeDefined();

      // 2. Customer confirms draft
      const confirmRes = await fetch(
        `${baseUrl}/orders/${orderId}/customer-confirm`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${customerToken}`,
          },
          body: JSON.stringify({ version: msgData.turn.orderVersion }),
        },
      );
      expect(confirmRes.status).toBe(200);
      const confirmData = (await confirmRes.json()) as {
        status: string;
        version: number;
      };
      expect(confirmData.status).toBe('awaiting_review');

      // 3. Sales sees order in review queue
      const queueRes = await fetch(`${baseUrl}/review-queue`, {
        headers: { authorization: `Bearer ${salesToken}` },
      });
      expect(queueRes.status).toBe(200);
      const queueData = (await queueRes.json()) as {
        orders: Array<{ id: string }>;
      };
      expect(queueData.orders.some((o) => o.id === orderId)).toBe(true);

      // 4. Sales approves with Idempotency-Key and If-Match
      const approveRes = await fetch(`${baseUrl}/orders/${orderId}/approve`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${salesToken}`,
          'idempotency-key': `http-appr-${randomUUID()}`,
          'if-match': String(confirmData.version),
        },
      });
      expect(approveRes.status).toBe(200);
      const approveData = (await approveRes.json()) as {
        status: string;
        totalVnd: number;
      };
      expect(approveData.status).toBe('confirmed');
      expect(approveData.totalVnd).toBe(210_000);

      // 5. Customer cancel after confirm returns 409 problem+json
      const custCancelRes = await fetch(`${baseUrl}/orders/${orderId}/cancel`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${customerToken}`,
        },
        body: JSON.stringify({ reason: 'doi y' }),
      });
      expect(custCancelRes.status).toBe(409);
      expect(custCancelRes.headers.get('content-type')).toContain(
        'application/problem+json',
      );

      // 6. Sales can inspect audit log and cancel
      const auditRes = await fetch(`${baseUrl}/orders/${orderId}/audit`, {
        headers: { authorization: `Bearer ${salesToken}` },
      });
      expect(auditRes.status).toBe(200);
      const auditData = (await auditRes.json()) as {
        events: Array<{ type: string }>;
      };
      expect(auditData.events.some((e) => e.type === 'order.approved')).toBe(
        true,
      );

      const salesCancelRes = await fetch(
        `${baseUrl}/orders/${orderId}/cancel`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${salesToken}`,
          },
          body: JSON.stringify({ reason: 'khach bao huy qua dien thoai' }),
        },
      );
      expect(salesCancelRes.status).toBe(200);

      // 7. Admin settings update works under column-level UPDATE(settings) grant & search debug works
      const settingsRes = await fetch(`${baseUrl}/admin/settings`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ debounce_seconds: 6 }),
      });
      expect(settingsRes.status).toBe(200);

      const searchRes = await fetch(`${baseUrl}/products/search?q=tc+den`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(searchRes.status).toBe(200);
      const searchData = (await searchRes.json()) as {
        results: Array<{ sku: string }>;
      };
      expect(searchData.results[0]?.sku).toBe('TC-DEN-1KG');
    } finally {
      if (prevDemo === undefined) delete process.env['DEMO_MODE'];
      else process.env['DEMO_MODE'] = prevDemo;
    }
  });

  test('public API ignores customer-supplied processImmediately and debounceSeconds when DEMO_MODE is off', async () => {
    const prevDemo = process.env['DEMO_MODE'];
    delete process.env['DEMO_MODE'];
    try {
      const msgRes = await fetch(`${baseUrl}/conversations/new/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${customerToken}`,
        },
        body: JSON.stringify({
          text: '5 bich tc den',
          processImmediately: true,
          debounceSeconds: 0,
        }),
      });
      expect(msgRes.status).toBe(201);
      const data = (await msgRes.json()) as {
        conversationId: string;
        enqueued: boolean;
        turn?: unknown;
      };
      expect(data.enqueued).toBe(true);
      expect(data.turn).toBeUndefined();
    } finally {
      if (prevDemo === undefined) delete process.env['DEMO_MODE'];
      else process.env['DEMO_MODE'] = prevDemo;
    }
  });

  test('customer B cannot confirm or cancel customer A order (404 at orders layer and HTTP)', async () => {
    const prevDemo = process.env['DEMO_MODE'];
    process.env['DEMO_MODE'] = 'true';
    try {
      const otherCust = await tenantDb.withTenant(tenantId, (trx) =>
        trx
          .insertInto('customers')
          .values({
            tenant_id: tenantId,
            name: 'Other Shop',
            phone: '0900099999',
            tier: 'wholesale',
          })
          .returning(['id'])
          .executeTakeFirstOrThrow(),
      );
      const otherToken = signToken(
        {
          sub: `customer:${otherCust.id}`,
          tenantId,
          role: 'customer',
          customerId: otherCust.id,
        },
        { secret: jwtSecret },
      );

      const msgRes = await fetch(`${baseUrl}/conversations/new/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${customerToken}`,
        },
        body: JSON.stringify({
          text: '5 bich tc den',
          processImmediately: true,
        }),
      });
      expect(msgRes.status).toBe(201);
      const msgData = (await msgRes.json()) as {
        turn: { orderId: string; orderVersion: number };
      };

      const confirmRes = await fetch(
        `${baseUrl}/orders/${msgData.turn.orderId}/customer-confirm`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${otherToken}`,
          },
          body: JSON.stringify({ version: msgData.turn.orderVersion }),
        },
      );
      expect(confirmRes.status).toBe(404);

      const cancelRes = await fetch(
        `${baseUrl}/orders/${msgData.turn.orderId}/cancel`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${otherToken}`,
          },
          body: JSON.stringify({}),
        },
      );
      expect(cancelRes.status).toBe(404);

      const orderRow = await tenantDb.withTenant(tenantId, (trx) =>
        trx
          .selectFrom('orders')
          .select(['status'])
          .where('id', '=', msgData.turn.orderId)
          .executeTakeFirstOrThrow(),
      );
      expect(orderRow.status).toBe('awaiting_customer');
    } finally {
      if (prevDemo === undefined) delete process.env['DEMO_MODE'];
      else process.env['DEMO_MODE'] = prevDemo;
    }
  });

  test('missing or short JWT_SECRET fails fast at startup and .env.example leaves it empty', async () => {
    const envExample = await readFile(
      path.join(process.cwd(), '.env.example'),
      'utf8',
    );
    expect(envExample).toMatch(/^JWT_SECRET=\s*$/m);

    const prevSecret = process.env['JWT_SECRET'];
    const prevDb = process.env['APP_DATABASE_URL'];
    try {
      delete process.env['JWT_SECRET'];
      expect(() => getJwtSecret()).toThrow(/JWT_SECRET/);

      process.env['JWT_SECRET'] = 'only-24-characters-long!';
      expect(() => getJwtSecret()).toThrow(/JWT_SECRET/);

      process.env['APP_DATABASE_URL'] =
        'postgresql://unused:unused@127.0.0.1:5432/unused';
      const managed = new ManagedFigaroRuntime();
      await expect(managed.onModuleInit()).rejects.toThrow(/JWT_SECRET/);

      process.env['JWT_SECRET'] = 'a-strong-random-secret-at-least-32-chars';
      expect(getJwtSecret()).toBe('a-strong-random-secret-at-least-32-chars');
    } finally {
      if (prevSecret === undefined) delete process.env['JWT_SECRET'];
      else process.env['JWT_SECRET'] = prevSecret;
      if (prevDb === undefined) delete process.env['APP_DATABASE_URL'];
      else process.env['APP_DATABASE_URL'] = prevDb;
    }
  });

  test('PUT /admin/settings rejects ask_threshold >= auto_accept_threshold and preserves concurrent updates', async () => {
    const badRes = await fetch(`${baseUrl}/admin/settings`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        ask_threshold: 0.92,
        auto_accept_threshold: 0.9,
      }),
    });
    expect(badRes.status).toBe(400);

    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/admin/settings`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ debounce_seconds: 9 }),
      }),
      fetch(`${baseUrl}/admin/settings`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ max_line_qty: 777 }),
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const stored = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('tenants')
        .select(['settings'])
        .where('id', '=', tenantId)
        .executeTakeFirstOrThrow(),
    );
    expect(stored.settings['debounce_seconds']).toBe(9);
    expect(stored.settings['max_line_qty']).toBe(777);
  });

  test('takeover and release return 404 for a non-existent conversation', async () => {
    const unknownId = randomUUID();
    const takeRes = await fetch(
      `${baseUrl}/conversations/${unknownId}/takeover`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${salesToken}` },
      },
    );
    expect(takeRes.status).toBe(404);

    const relRes = await fetch(
      `${baseUrl}/conversations/${unknownId}/release`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${salesToken}` },
      },
    );
    expect(relRes.status).toBe(404);
  });

  test('customer-confirm honors Idempotency-Key replay and review-queue flags unseen customer messages', async () => {
    const prevDemo = process.env['DEMO_MODE'];
    process.env['DEMO_MODE'] = 'true';
    try {
      const cust = await tenantDb.withTenant(tenantId, (trx) =>
        trx
          .insertInto('customers')
          .values({
            tenant_id: tenantId,
            name: 'Queue Indicator Shop',
            phone: '0900077777',
            tier: 'wholesale',
          })
          .returning(['id'])
          .executeTakeFirstOrThrow(),
      );
      const token = signToken(
        {
          sub: `customer:${cust.id}`,
          tenantId,
          role: 'customer',
          customerId: cust.id,
        },
        { secret: jwtSecret },
      );

      const msgRes = await fetch(`${baseUrl}/conversations/new/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          text: '5 bich tc den',
          processImmediately: true,
        }),
      });
      expect(msgRes.status).toBe(201);
      const msgData = (await msgRes.json()) as {
        conversationId: string;
        turn: { orderId: string; orderVersion: number };
      };

      const idemKey = `confirm-idem-${randomUUID()}`;
      const c1 = await fetch(
        `${baseUrl}/orders/${msgData.turn.orderId}/customer-confirm`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            'idempotency-key': idemKey,
          },
          body: JSON.stringify({ version: msgData.turn.orderVersion }),
        },
      );
      expect(c1.status).toBe(200);
      const b1 = (await c1.json()) as { version: number; status: string };

      // Replay with same Idempotency-Key -> 200 identical response instead of 409
      const c2 = await fetch(
        `${baseUrl}/orders/${msgData.turn.orderId}/customer-confirm`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            'idempotency-key': idemKey,
          },
          body: JSON.stringify({ version: msgData.turn.orderVersion }),
        },
      );
      expect(c2.status).toBe(200);
      expect(await c2.json()).toEqual(b1);

      // Customer sends a follow-up message while order is awaiting_review
      await fetch(
        `${baseUrl}/conversations/${msgData.conversationId}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ text: 'giao truoc 10h sang nha shop' }),
        },
      );

      const qRes = await fetch(`${baseUrl}/review-queue`, {
        headers: { authorization: `Bearer ${salesToken}` },
      });
      expect(qRes.status).toBe(200);
      const qData = (await qRes.json()) as {
        orders: Array<{ id: string; unseen_customer_messages_count: number }>;
      };
      const queued = qData.orders.find((o) => o.id === msgData.turn.orderId);
      expect(queued?.unseen_customer_messages_count).toBe(1);
    } finally {
      if (prevDemo === undefined) delete process.env['DEMO_MODE'];
      else process.env['DEMO_MODE'] = prevDemo;
    }
  });

  test('webhook rate limiter returns 429 problem+json when threshold is exceeded', async () => {
    const prevLimit = process.env['WEBHOOK_RATE_LIMIT_PER_MIN'];
    process.env['WEBHOOK_RATE_LIMIT_PER_MIN'] = '2';
    try {
      const sendUnsigned = () =>
        fetch(`${baseUrl}/webhooks/rate-limit-test-slug/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
      const r1 = await sendUnsigned();
      const r2 = await sendUnsigned();
      const r3 = await sendUnsigned();
      expect(r1.status).toBe(404);
      expect(r2.status).toBe(404);
      expect(r3.status).toBe(429);
      expect(r3.headers.get('content-type')).toContain(
        'application/problem+json',
      );
    } finally {
      if (prevLimit === undefined) {
        delete process.env['WEBHOOK_RATE_LIMIT_PER_MIN'];
      } else {
        process.env['WEBHOOK_RATE_LIMIT_PER_MIN'] = prevLimit;
      }
    }
  });

  test('console API: GET /products, GET /audit, sku on conversation order lines, and demo customerTokens', async () => {
    // 1. Customer role is forbidden on GET /products and GET /audit
    const custProd = await fetch(`${baseUrl}/products`, {
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(custProd.status).toBe(403);

    const custAudit = await fetch(`${baseUrl}/audit`, {
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(custAudit.status).toBe(403);

    // 2. Sales can list active products with units and current tier prices
    const prodRes = await fetch(`${baseUrl}/products`, {
      headers: { authorization: `Bearer ${salesToken}` },
    });
    expect(prodRes.status).toBe(200);
    const prodBody = (await prodRes.json()) as {
      products: Array<{
        id: string;
        sku: string;
        name: string;
        units: Array<{
          id: string;
          unitName: string;
          baseQty: number;
          isDefault: boolean;
          pricesByTier: Record<string, number>;
        }>;
      }>;
    };
    expect(prodBody.products.length).toBeGreaterThanOrEqual(10);
    const tcDen = prodBody.products.find((p) => p.sku.length > 0);
    expect(tcDen).toBeDefined();
    expect(tcDen?.units.length).toBeGreaterThan(0);
    expect(
      Object.keys(tcDen?.units[0]?.pricesByTier ?? {}).length,
    ).toBeGreaterThan(0);

    // 3. Seed one live message + draft order so audit, conversations, and line sku are always populated
    const prevDemo = process.env['DEMO_MODE'];
    process.env['DEMO_MODE'] = 'true';
    try {
      const msgRes = await fetch(`${baseUrl}/conversations/new/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${customerToken}`,
        },
        body: JSON.stringify({
          text: '5 bich tc den',
          processImmediately: true,
        }),
      });
      expect(msgRes.status).toBe(201);
      const created = (await msgRes.json()) as { conversationId: string };

      // 4. Sales can read tenant-wide audit feed
      const auditRes = await fetch(`${baseUrl}/audit`, {
        headers: { authorization: `Bearer ${salesToken}` },
      });
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as {
        events: Array<{
          id: string;
          order_id: string | null;
          customer_name: string | null;
          actor: string;
          type: string;
          payload: Record<string, unknown>;
          created_at: string;
        }>;
      };
      expect(auditBody.events.length).toBeGreaterThan(0);

      // 5. Demo bootstrap exposes per-customer tokens and lastMessage, and conversation messages expose line sku
      const bootRes = await fetch(`${baseUrl}/demo/bootstrap?slug=minh-an`);
      expect(bootRes.status).toBe(200);
      const boot = (await bootRes.json()) as {
        customers: Array<{ id: string }>;
        conversations: Array<{
          id: string;
          last_processed_seq: number;
          lastMessage: {
            text: string;
            created_at: string;
            direction: string;
          } | null;
        }>;
        tokens: {
          customer: string | null;
          customerByCustomerId: Record<string, string>;
        };
      };
      expect(Object.keys(boot.tokens.customerByCustomerId)).toHaveLength(
        boot.customers.length,
      );
      const convEntry = boot.conversations.find(
        (c) => c.id === created.conversationId,
      );
      expect(convEntry?.lastMessage?.text).toBeTruthy();

      const convRes = await fetch(
        `${baseUrl}/conversations/${created.conversationId}/messages`,
        {
          headers: { authorization: `Bearer ${salesToken}` },
        },
      );
      expect(convRes.status).toBe(200);
      const convBody = (await convRes.json()) as {
        latestOrder: { lines: Array<{ sku?: string | null }> } | null;
      };
      expect(convBody.latestOrder?.lines.length).toBeGreaterThan(0);
      expect(typeof convBody.latestOrder?.lines[0]?.sku).toBe('string');
      expect(convBody.latestOrder?.lines[0]?.sku?.length).toBeGreaterThan(0);
    } finally {
      if (prevDemo === undefined) delete process.env['DEMO_MODE'];
      else process.env['DEMO_MODE'] = prevDemo;
    }
  });

  test('unsigned webhook calls do not use up the quota of signed ones', async () => {
    const prev = process.env['WEBHOOK_RATE_LIMIT_PER_MIN'];
    process.env['WEBHOOK_RATE_LIMIT_PER_MIN'] = '20';
    try {
      const body = JSON.stringify({
        customerId,
        channelMessageId: `wh-${randomUUID()}`,
        text: '5 bich tc den',
      });
      const send = (localAddress: string, headers: Record<string, string>) =>
        new Promise<number>((resolve, reject) => {
          const req = request(
            `${baseUrl}/webhooks/minh-an/chat`,
            {
              method: 'POST',
              localAddress,
              headers: { 'content-type': 'application/json', ...headers },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on('error', reject);
          req.end(body);
        });
      for (let i = 0; i < 25; i++) await send('127.0.0.2', {});
      expect(await send('127.0.0.2', {})).toBe(429);

      const { secret } = await tenantDb.withTenant(tenantId, (trx) =>
        trx
          .selectFrom('tenant_webhook_secrets')
          .select(['secret'])
          .executeTakeFirstOrThrow(),
      );
      const nowSec = Math.floor(Date.now() / 1000);
      const signed = await send('127.0.0.3', {
        'x-figaro-timestamp': String(nowSec),
        'x-figaro-signature': signWebhookPayload(secret, nowSec, body),
      });
      expect(signed).toBe(200);
    } finally {
      if (prev === undefined) delete process.env['WEBHOOK_RATE_LIMIT_PER_MIN'];
      else process.env['WEBHOOK_RATE_LIMIT_PER_MIN'] = prev;
    }
  });

  test('bad logins from one address do not lock out another', async () => {
    const prev = process.env['LOGIN_RATE_LIMIT_PER_MIN'];
    process.env['LOGIN_RATE_LIMIT_PER_MIN'] = '3';
    const login = (localAddress: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          `${baseUrl}/auth/login`,
          {
            method: 'POST',
            localAddress,
            headers: { 'content-type': 'application/json' },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end(
          JSON.stringify({
            tenantSlug: 'minh-an',
            email: 'target@example.test',
            password: 'wrong-password',
          }),
        );
      });
    try {
      for (let i = 0; i < 3; i++) expect(await login('127.0.0.2')).toBe(401);
      expect(await login('127.0.0.2')).toBe(429);
      expect(await login('127.0.0.3')).toBe(401);
      // Changing address does not give unlimited guesses on one account
      const statuses: number[] = [];
      for (let i = 4; i < 25; i++) {
        statuses.push(await login(`127.0.0.${i}`));
      }
      expect(statuses).toContain(429);
    } finally {
      if (prev === undefined) delete process.env['LOGIN_RATE_LIMIT_PER_MIN'];
      else process.env['LOGIN_RATE_LIMIT_PER_MIN'] = prev;
    }
  });

  test('bad ids are rejected without leaking database messages', async () => {
    const headers = {
      authorization: `Bearer ${salesToken}`,
      'content-type': 'application/json',
    };
    const badId = await fetch(`${baseUrl}/orders/abc/audit`, { headers });
    expect(badId.status).toBe(400);
    expect(await badId.text()).not.toContain('uuid:');

    const unknown = await fetch(
      `${baseUrl}/conversations/${randomUUID()}/messages`,
      { method: 'POST', headers, body: JSON.stringify({ text: 'chao' }) },
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).not.toContain('constraint');
  });

  test('catalog import takes the sample file and reports bad rows', async () => {
    const importCsv = (csvText: string) =>
      fetch(`${baseUrl}/admin/catalog/import`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ csvText }),
      });
    const csv = await readFile(
      path.join(import.meta.dirname, '../data/tenant-a-catalog.csv'),
      'utf8',
    );
    expect((await importCsv(csv)).status).toBe(200);

    const bad = await importCsv(`${csv.split('\n')[0]}\nonly-one-cell\n`);
    expect(bad.status).toBe(400);
    const body = (await bad.json()) as { errors?: unknown[] };
    expect(body.errors?.length).toBeGreaterThan(0);
  });
});

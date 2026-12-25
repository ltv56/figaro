import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Kysely, PostgresDialect } from 'kysely';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { LlmProvider } from '../src/agent/llm-provider.js';
import {
  FIGARO_RUNTIME,
  ManagedFigaroRuntime,
} from '../src/api/runtime.service.js';
import { signToken } from '../src/api/auth.js';
import { AppModule } from '../src/app.module.js';
import { createUser } from '../src/auth/users.js';
import {
  bootstrapPgBossOwner,
  createAppBoss,
} from '../src/conversation/queue.js';
import { processConversationTurn } from '../src/conversation/worker.js';
import { ingestInboundMessage } from '../src/conversation/ingest.js';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { seedTenantA } from '../src/db/seed.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';
import type { Database } from '../src/db/types.js';
import { createManualOrder } from '../src/orders/manual-order.js';

describe('Manual Orders: POST /orders without chat conversation', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let ownerDb: Kysely<Database>;
  let tenantDb: TenantDb;
  let appBoss: PgBoss;
  let app: INestApplication;
  let baseUrl: string;
  let tenantId: string;
  let customerId: string;
  let productId: string;
  let unitId: string;
  let expectedUnitPrice: number;
  let salesToken: string;
  const jwtSecret = 'test-secret-manual-orders-32-chars-min!!';

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 8 });
    await runMigrations(ownerPool, { appPassword });
    await bootstrapPgBossOwner(container.getConnectionUri(), ownerPool);
    ownerDb = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: ownerPool }),
    });

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    const appUri = url.toString();
    appPool = createAppPool(appUri, { max: 10 });
    tenantDb = createTenantDb(appPool);
    appBoss = await createAppBoss(appUri);

    const seeded = await seedTenantA(ownerPool);
    tenantId = seeded.tenantId;

    const customer = await ownerDb
      .selectFrom('customers')
      .select(['id', 'tier'])
      .where('tenant_id', '=', tenantId)
      .limit(1)
      .executeTakeFirstOrThrow();
    customerId = customer.id;

    const unit = await ownerDb
      .selectFrom('product_units')
      .innerJoin('products', 'products.id', 'product_units.product_id')
      .innerJoin('price_list', 'price_list.product_unit_id', 'product_units.id')
      .select([
        'products.id as product_id',
        'product_units.id as unit_id',
        'price_list.price_vnd',
      ])
      .where('product_units.tenant_id', '=', tenantId)
      .where('price_list.tier', '=', customer.tier)
      .limit(1)
      .executeTakeFirstOrThrow();
    productId = unit.product_id;
    unitId = unit.unit_id;
    expectedUnitPrice = Number(unit.price_vnd);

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

    await createUser(tenantDb, {
      tenantId,
      email: 'sales@minhan.local',
      password: 'SalesPassword#123',
      role: 'sales',
    });
    const login = (await (
      await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tenantSlug: 'minh-an',
          email: 'sales@minhan.local',
          password: 'SalesPassword#123',
        }),
      })
    ).json()) as { token: string };
    salesToken = login.token;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await appBoss?.stop({ graceful: false });
    await appPool?.end();
    await ownerDb?.destroy();
    await container?.stop();
  });

  test('1. POST /orders creates manual order with server pricing, idempotency replay/mismatch, edit, approve, and cancel', async () => {
    expect(typeof createManualOrder).toBe('function');

    const idemKey = `manual-${randomUUID()}`;
    const createRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${salesToken}`,
        'content-type': 'application/json',
        'idempotency-key': idemKey,
      },
      body: JSON.stringify({
        customerId,
        lines: [{ productId, productUnitId: unitId, qty: 3 }],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      orderId: string;
      status: string;
      source: string;
      version: number;
      totalVnd: number;
      replayed: boolean;
    };
    expect(created.status).toBe('awaiting_review');
    expect(created.source).toBe('manual');
    expect(created.version).toBe(1);
    expect(created.totalVnd).toBe(expectedUnitPrice * 3);
    expect(created.replayed).toBe(false);

    // Replay same key -> same orderId, replayed=true
    const replayRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${salesToken}`,
        'content-type': 'application/json',
        'idempotency-key': idemKey,
      },
      body: JSON.stringify({
        customerId,
        lines: [{ productId, productUnitId: unitId, qty: 3 }],
      }),
    });
    expect(replayRes.status).toBe(201);
    const replayed = (await replayRes.json()) as {
      orderId: string;
      replayed: boolean;
    };
    expect(replayed.orderId).toBe(created.orderId);
    expect(replayed.replayed).toBe(true);

    // Same key + different payload -> 422
    const mismatchRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${salesToken}`,
        'content-type': 'application/json',
        'idempotency-key': idemKey,
      },
      body: JSON.stringify({
        customerId,
        lines: [{ productId, productUnitId: unitId, qty: 8 }],
      }),
    });
    expect(mismatchRes.status).toBe(422);

    // Review queue handles null conversation_id cleanly
    const rqRes = await fetch(`${baseUrl}/review-queue`, {
      headers: { authorization: `Bearer ${salesToken}` },
    });
    expect(rqRes.status).toBe(200);
    const rqBody = (await rqRes.json()) as {
      orders: Array<{
        id: string;
        conversation_id: string | null;
        source: string;
      }>;
    };
    const found = rqBody.orders.find((o) => o.id === created.orderId);
    expect(found).toBeDefined();
    expect(found?.conversation_id).toBeNull();
    expect(found?.source).toBe('manual');

    // Editing a manual order line keeps status=awaiting_review and bumps version
    const editRes = await fetch(
      `${baseUrl}/orders/${created.orderId}/lines/1`,
      {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${salesToken}`,
          'content-type': 'application/json',
          'if-match': '1',
        },
        body: JSON.stringify({ productId, productUnitId: unitId, qty: 5 }),
      },
    );
    expect(editRes.status).toBe(200);
    const edited = (await editRes.json()) as {
      status: string;
      version: number;
      totalVnd: number;
    };
    expect(edited.status).toBe('awaiting_review');
    expect(edited.version).toBe(2);
    expect(edited.totalVnd).toBe(expectedUnitPrice * 5);

    // Approve manual order (no conversation_id) reserves stock
    const approveRes = await fetch(
      `${baseUrl}/orders/${created.orderId}/approve`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${salesToken}`,
          'idempotency-key': `approve-${randomUUID()}`,
          'if-match': '2',
        },
      },
    );
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as {
      status: string;
      version: number;
    };
    expect(approved.status).toBe('confirmed');
    expect(approved.version).toBe(3);

    // Cancel manual order releases stock without needing conversation_id
    const cancelRes = await fetch(
      `${baseUrl}/orders/${created.orderId}/cancel`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${salesToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason: 'khách hủy' }),
      },
    );
    expect(cancelRes.status).toBe(200);
    const cancelled = (await cancelRes.json()) as {
      status: string;
      releasedCount: number;
    };
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.releasedCount).toBe(1);
  });

  test('2. Rejecting a manual order works without conversation_id and schema rejects chat order with null conversation_id', async () => {
    const createRes = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${salesToken}`,
        'content-type': 'application/json',
        'idempotency-key': `manual-rej-${randomUUID()}`,
      },
      body: JSON.stringify({
        customerId,
        lines: [{ productId, productUnitId: unitId, qty: 1 }],
      }),
    });
    expect(createRes.status).toBe(201);
    const { orderId } = (await createRes.json()) as { orderId: string };

    const rejectRes = await fetch(`${baseUrl}/orders/${orderId}/reject`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${salesToken}`,
        'content-type': 'application/json',
        'if-match': '1',
      },
      body: JSON.stringify({ reason: 'sai khách' }),
    });
    expect(rejectRes.status).toBe(200);

    await expect(
      ownerPool.query(
        `INSERT INTO orders (tenant_id, conversation_id, customer_id, status, source, idempotency_key)
         VALUES ($1, NULL, $2, 'draft', 'chat', $3)`,
        [tenantId, customerId, `bad-chat-${randomUUID()}`],
      ),
    ).rejects.toThrow(/orders_chat_requires_conversation_chk|check/i);
  });

  test('3. Admin disabling ai_enabled skips LLM on inbound chat while manual orders still work', async () => {
    await createUser(tenantDb, {
      tenantId,
      email: 'admin@minhan.local',
      password: 'AdminPassword#123',
      role: 'admin',
    });
    const adminLogin = (await (
      await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tenantSlug: 'minh-an',
          email: 'admin@minhan.local',
          password: 'AdminPassword#123',
        }),
      })
    ).json()) as { token: string };

    const settingsRes = await fetch(`${baseUrl}/admin/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${adminLogin.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ai_enabled: false }),
    });
    expect(settingsRes.status).toBe(200);

    const convId = await tenantDb.withTenant(tenantId, async (trx) => {
      const conv = await trx
        .insertInto('conversations')
        .values({
          tenant_id: tenantId,
          customer_id: customerId,
          state: 'receiving',
          bot_paused: false,
          last_processed_seq: 0,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('messages')
        .values({
          tenant_id: tenantId,
          conversation_id: conv.id,
          channel: 'web',
          channel_message_id: `ai-off-${randomUUID()}`,
          direction: 'inbound',
          text: 'cho 5 bich tc den',
        })
        .execute();
      return conv.id;
    });

    let llmCalls = 0;
    const turn = await processConversationTurn(
      tenantDb,
      {
        model: 'fake',
        async callStructured() {
          llmCalls += 1;
          throw new Error('must not call LLM');
        },
      },
      { tenantId, conversationId: convId },
    );

    expect(turn.status).toBe('skipped');
    expect(turn.reason).toBe('ai_disabled');
    expect(llmCalls).toBe(0);
  });

  test('4. Messages handled by staff while AI was off are not ordered again when it is back on', async () => {
    const admin = await createUser(tenantDb, {
      tenantId,
      email: 'toggle@minhan.local',
      password: 'AdminPassword#123',
      role: 'admin',
    });
    const token = signToken(
      {
        sub: `user:${admin.id}`,
        userId: admin.id,
        tenantId,
        role: 'admin',
      },
      { secret: jwtSecret },
    );
    const setAi = async (enabled: boolean) => {
      const res = await fetch(`${baseUrl}/admin/settings`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ai_enabled: enabled }),
      });
      expect(res.status).toBe(200);
    };
    const customer = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .insertInto('customers')
        .values({
          tenant_id: tenantId,
          name: 'Quán Bật Tắt AI',
          phone: `097${randomUUID().slice(0, 7)}`,
          tier: 'wholesale',
        })
        .returning(['id'])
        .executeTakeFirstOrThrow(),
    );
    const say = (text: string) =>
      ingestInboundMessage(tenantDb, appBoss, {
        tenantId,
        customerId: customer.id,
        channel: 'web',
        channelMessageId: `toggle-${randomUUID()}`,
        text,
        debounceSeconds: 60,
      });
    const prompts: string[] = [];
    const provider: LlmProvider = {
      model: 'fake',
      async callStructured(req) {
        prompts.push(req.messages.map((m) => m.content).join('\n'));
        return {
          model: 'fake',
          rawArguments: { intent: 'non_order', lines: [] },
          inputTokens: 1,
          cacheHitTokens: 0,
          outputTokens: 1,
          latencyMs: 1,
          costMicroUsd: 0,
        };
      },
    };

    await setAi(false);
    const { conversationId } = await say('cho 5 bich tc den');
    const whileOff = await processConversationTurn(tenantDb, provider, {
      tenantId,
      conversationId,
    });
    expect(whileOff.reason).toBe('ai_disabled');

    // Changing another setting while AI stays off must not skip anything
    await setAi(false);
    const waiting = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('conversations')
        .select(['last_processed_seq'])
        .where('id', '=', conversationId)
        .executeTakeFirstOrThrow(),
    );
    expect(waiting.last_processed_seq).toBe(0);

    await setAi(true);
    await say('cam on em nhe');
    await processConversationTurn(tenantDb, provider, {
      tenantId,
      conversationId,
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('cam on em nhe');
    expect(prompts[0]).not.toContain('cho 5 bich tc den');
  });
});

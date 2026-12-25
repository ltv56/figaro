import { randomUUID } from 'node:crypto';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  LlmHttpError,
  TransientLlmError,
  type LlmJsonCallRequest,
  type LlmJsonCallResponse,
  type LlmProvider,
} from '../src/agent/llm-provider.js';
import { ingestInboundMessage } from '../src/conversation/ingest.js';
import {
  bootstrapPgBossOwner,
  createAppBoss,
  PROCESS_TURN_DLQ,
  PROCESS_TURN_QUEUE,
  type ProcessTurnPayload,
} from '../src/conversation/queue.js';
import {
  customerConfirmOrder,
  handleProcessTurnDeadLetter,
  processConversationTurn,
  setConversationBotPaused,
} from '../src/conversation/worker.js';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { seedTenantA } from '../src/db/seed.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';
import { searchProducts } from '../src/matching/search.js';
import { approveOrder } from '../src/orders/approve.js';
import { cancelOrder } from '../src/orders/cancel.js';
import { salesEditOrderLine } from '../src/orders/sales-actions.js';
import { OrderConflictError } from '../src/orders/state-machine.js';

function createDeferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeControlledProvider(
  fn: (req: LlmJsonCallRequest, callNo: number) => unknown,
): LlmProvider & { callCount: number } {
  let callCount = 0;
  return {
    model: 'fake-model',
    get callCount() {
      return callCount;
    },
    async callStructured(
      req: LlmJsonCallRequest,
    ): Promise<LlmJsonCallResponse> {
      callCount += 1;
      const rawArguments = await fn(req, callCount);
      return {
        model: 'fake-model',
        rawArguments,
        inputTokens: 100,
        cacheHitTokens: 0,
        outputTokens: 40,
        latencyMs: 5,
        costMicroUsd: 20,
      };
    },
  };
}

describe('Conversation, pg-boss stately debounce, and draft locking', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let tenantDb: TenantDb;
  let appBoss: PgBoss;
  let tenantId: string;

  async function createCustomer(phoneSuffix: string): Promise<string> {
    return tenantDb.withTenant(tenantId, async (trx) => {
      const c = await trx
        .insertInto('customers')
        .values({
          tenant_id: tenantId,
          name: `Cust ${phoneSuffix}`,
          phone: `099000${phoneSuffix}`,
          tier: 'wholesale',
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      return c.id;
    });
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 10 });
    await runMigrations(ownerPool, { appPassword });
    await bootstrapPgBossOwner(container.getConnectionUri(), ownerPool, {
      retryLimit: 1,
      retryDelay: 0,
      retryBackoff: false,
      expireInSeconds: 60,
    });

    const seeded = await seedTenantA(ownerPool);
    tenantId = seeded.tenantId;

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    const appUri = url.toString();

    tenantDb = createTenantDb(createAppPool(appUri, { max: 20 }));
    appBoss = await createAppBoss(appUri);
  });

  afterAll(async () => {
    await appBoss?.stop({ graceful: false });
    await tenantDb?.close();
    await ownerPool?.end();
    await container?.stop();
  });

  test('1. 20 parallel identical webhooks produce exactly 1 message row and 1 queued job', async () => {
    const customerId = await createCustomer('0001');
    const channelMessageId = `dup-${randomUUID()}`;

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        ingestInboundMessage(tenantDb, appBoss, {
          tenantId,
          customerId,
          channel: 'web',
          channelMessageId,
          text: '5 bich tc den',
          debounceSeconds: 0,
        }),
      ),
    );

    const inserted = results.filter((r) => !r.duplicate);
    expect(inserted).toHaveLength(1);
    const conversationId = inserted[0]!.conversationId;

    const messages = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('messages')
        .select(['id'])
        .where('conversation_id', '=', conversationId)
        .where('direction', '=', 'inbound')
        .execute(),
    );
    expect(messages).toHaveLength(1);

    // Process the queued job via app role (also proves figaro_app can fetch/complete pgboss jobs)
    const provider = makeControlledProvider(() => ({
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
    }));

    const jobs = await appBoss.fetch<ProcessTurnPayload>(PROCESS_TURN_QUEUE, {
      batchSize: 10,
    });
    const convJobs = jobs.filter(
      (j) => j.data.conversationId === conversationId,
    );
    expect(convJobs).toHaveLength(1);

    const turnRes = await processConversationTurn(
      tenantDb,
      provider,
      convJobs[0]!.data,
    );
    await appBoss.complete(PROCESS_TURN_QUEUE, convJobs[0]!.id);
    expect(turnRes.status).toBe('processed');
    expect(provider.callCount).toBe(1);
  });

  test('2. two concurrent workers processing the same turn create at most one draft order', async () => {
    const customerId = await createCustomer('0002');
    const ing = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId,
      channel: 'web',
      channelMessageId: `race-${randomUUID()}`,
      text: '3 bich tc den',
      debounceSeconds: 60,
    });

    const provider = makeControlledProvider(() => ({
      intent: 'order',
      lines: [
        {
          raw_text: '3 bich tc den',
          product_query: 'tc den',
          qty: 3,
          unit: 'bịch',
          same_as_last_order: false,
        },
      ],
    }));

    const [r1, r2] = await Promise.all([
      processConversationTurn(tenantDb, provider, {
        tenantId,
        conversationId: ing.conversationId,
      }),
      processConversationTurn(tenantDb, provider, {
        tenantId,
        conversationId: ing.conversationId,
      }),
    ]);

    const processedCount = [r1, r2].filter(
      (r) => r.status === 'processed',
    ).length;
    expect(processedCount).toBe(1);

    const orders = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('orders')
        .select(['id', 'total_vnd'])
        .where('conversation_id', '=', ing.conversationId)
        .execute(),
    );
    expect(orders).toHaveLength(1);
    expect(orders[0]?.total_vnd).toBe(126_000);
  });

  test('3. new message arriving while AI is running discards stale batch and stately queue processes full batch', async () => {
    const customerId = await createCustomer('0003');
    const firstIng = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId,
      channel: 'web',
      channelMessageId: `m1-${randomUUID()}`,
      text: '5 bich tc den',
      debounceSeconds: 0,
    });
    const conversationId = firstIng.conversationId;

    // Fetch first job so it is ACTIVE in stately queue
    const activeJobs = await appBoss.fetch<ProcessTurnPayload>(
      PROCESS_TURN_QUEUE,
      { batchSize: 10 },
    );
    const firstJob = activeJobs.find(
      (j) => j.data.conversationId === conversationId,
    );
    expect(firstJob).toBeDefined();

    const aiStarted = createDeferred();
    const allowFirstAiFinish = createDeferred();

    const provider = makeControlledProvider(async (req, callNo) => {
      const payload = JSON.parse(req.messages[1]!.content) as {
        customer_messages: string[];
      };
      if (callNo === 1) {
        aiStarted.resolve();
        await allowFirstAiFinish.promise;
        return {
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
        };
      }
      // Second run must see BOTH messages!
      expect(payload.customer_messages).toHaveLength(2);
      return {
        intent: 'order',
        lines: [
          {
            raw_text: '5 bich tc den',
            product_query: 'tc den',
            qty: 5,
            unit: 'bịch',
            same_as_last_order: false,
          },
          {
            raw_text: '2 hu mut dau',
            product_query: 'mut dau',
            qty: 2,
            unit: 'hũ',
            same_as_last_order: false,
          },
        ],
      };
    });

    const firstTurnPromise = processConversationTurn(tenantDb, provider, {
      tenantId,
      conversationId,
    });
    await aiStarted.promise;

    // Customer sends message #2 while first AI job is ACTIVE!
    // Under stately policy, this MUST enqueue a new created job (not dropped!)
    const secondIng = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId,
      channel: 'web',
      channelMessageId: `m2-${randomUUID()}`,
      text: 'vs 2 hu mut dau',
      debounceSeconds: 0,
    });
    expect(secondIng.enqueued).toBe(true);

    // Let first AI finish -> Phase 3 must discard stale result
    allowFirstAiFinish.resolve();
    const firstTurnRes = await firstTurnPromise;
    await appBoss.complete(PROCESS_TURN_QUEUE, firstJob!.id);

    expect(firstTurnRes.status).toBe('discarded');
    expect(firstTurnRes.reason).toBe('newer_messages_arrived');

    // No draft created from partial first batch
    const midOrders = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('orders')
        .select(['id'])
        .where('conversation_id', '=', conversationId)
        .execute(),
    );
    expect(midOrders).toHaveLength(0);

    // Now the queued stately job becomes fetchable and processes BOTH messages
    const nextJobs = await appBoss.fetch<ProcessTurnPayload>(
      PROCESS_TURN_QUEUE,
      { batchSize: 10 },
    );
    const secondJob = nextJobs.find(
      (j) => j.data.conversationId === conversationId,
    );
    expect(secondJob).toBeDefined();

    const secondTurnRes = await processConversationTurn(
      tenantDb,
      provider,
      secondJob!.data,
    );
    await appBoss.complete(PROCESS_TURN_QUEUE, secondJob!.id);
    expect(secondTurnRes.status).toBe('processed');

    const finalLines = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('order_lines')
        .select(['line_no', 'qty'])
        .where('order_id', '=', secondTurnRes.orderId!)
        .execute(),
    );
    expect(finalLines).toHaveLength(2);
  });

  test('4. salesperson takeover while AI is running silences the bot completely', async () => {
    const customerId = await createCustomer('0004');
    const ing = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId,
      channel: 'web',
      channelMessageId: `tk-${randomUUID()}`,
      text: '5 bich tc den',
      debounceSeconds: 60,
    });

    const aiStarted = createDeferred();
    const allowFinish = createDeferred();
    const provider = makeControlledProvider(async () => {
      aiStarted.resolve();
      await allowFinish.promise;
      return {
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
      };
    });

    const turnPromise = processConversationTurn(tenantDb, provider, {
      tenantId,
      conversationId: ing.conversationId,
    });
    await aiStarted.promise;

    await setConversationBotPaused(tenantDb, {
      tenantId,
      conversationId: ing.conversationId,
      paused: true,
      actor: 'sales:linh',
    });

    allowFinish.resolve();
    const turnRes = await turnPromise;
    expect(turnRes.status).toBe('discarded');
    expect(turnRes.reason).toBe('bot_paused');

    const outbound = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('messages')
        .select(['id'])
        .where('conversation_id', '=', ing.conversationId)
        .where('direction', '=', 'outbound')
        .execute(),
    );
    expect(outbound).toHaveLength(0);
  });

  test('5. customer editing draft increments version; confirming with old version returns 409 with latest draft', async () => {
    const customerId = await createCustomer('0005');
    const ing1 = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId,
      channel: 'web',
      channelMessageId: `v1-${randomUUID()}`,
      text: '5 bich tc den',
      debounceSeconds: 60,
    });

    const providerV1 = makeControlledProvider(() => ({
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
    }));

    const turn1 = await processConversationTurn(tenantDb, providerV1, {
      tenantId,
      conversationId: ing1.conversationId,
    });
    expect(turn1.status).toBe('processed');
    expect(turn1.orderVersion).toBe(1);

    // Customer sends edit while awaiting_customer -> updates same order to version 2
    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId,
      channel: 'web',
      channelMessageId: `v2-${randomUUID()}`,
      text: 'doi thanh 8 bich tc den nha',
      debounceSeconds: 60,
    });

    const providerV2 = makeControlledProvider(() => ({
      intent: 'order',
      lines: [
        {
          raw_text: '8 bich tc den',
          product_query: 'tc den',
          qty: 8,
          unit: 'bịch',
          same_as_last_order: false,
        },
      ],
    }));

    const turn2 = await processConversationTurn(tenantDb, providerV2, {
      tenantId,
      conversationId: ing1.conversationId,
    });
    expect(turn2.status).toBe('processed');
    expect(turn2.orderId).toBe(turn1.orderId);
    expect(turn2.orderVersion).toBe(2);

    // Confirming with stale version 1 -> 409 Conflict carrying latest version 2
    await expect(
      customerConfirmOrder(tenantDb, {
        tenantId,
        orderId: turn1.orderId!,
        expectedVersion: 1,
        customerId,
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      latestOrder: expect.objectContaining({ version: 2, totalVnd: 336_000 }),
    });

    // Confirming with current version 2 succeeds -> awaiting_review (version 3)
    const confirmed = await customerConfirmOrder(tenantDb, {
      tenantId,
      orderId: turn1.orderId!,
      expectedVersion: 2,
      customerId,
    });
    expect(confirmed.status).toBe('awaiting_review');
    expect(confirmed.version).toBe(3);
  });

  test('6. dead-letter handler pauses bot and hands conversation off to sales when retries exhaust', async () => {
    const customerId = await createCustomer('0006');
    const ing = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId,
      channel: 'web',
      channelMessageId: `dlq-${randomUUID()}`,
      text: '5 bich tc den',
      debounceSeconds: 0,
    });

    const jobs = await appBoss.fetch<ProcessTurnPayload>(PROCESS_TURN_QUEUE, {
      batchSize: 10,
    });
    const job = jobs.find((j) => j.data.conversationId === ing.conversationId);
    expect(job).toBeDefined();

    // Exhaust retries (retryLimit = 1 -> 2 failures move job to DLQ)
    await appBoss.fail(PROCESS_TURN_QUEUE, job!.id, { error: 'boom-1' });
    const retryJobs = await appBoss.fetch<ProcessTurnPayload>(
      PROCESS_TURN_QUEUE,
      { batchSize: 10 },
    );
    const retryJob = retryJobs.find(
      (j) => j.data.conversationId === ing.conversationId,
    );
    expect(retryJob).toBeDefined();
    await appBoss.fail(PROCESS_TURN_QUEUE, retryJob!.id, { error: 'boom-2' });

    const dlqJobs = await appBoss.fetch<ProcessTurnPayload>(PROCESS_TURN_DLQ, {
      batchSize: 10,
    });
    const dlqJob = dlqJobs.find(
      (j) => j.data.conversationId === ing.conversationId,
    );
    expect(dlqJob).toBeDefined();

    await handleProcessTurnDeadLetter(tenantDb, {
      tenantId: dlqJob!.data.tenantId,
      conversationId: dlqJob!.data.conversationId,
      reason: 'retries_exhausted',
    });
    await appBoss.complete(PROCESS_TURN_DLQ, dlqJob!.id);

    const conv = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('conversations')
        .select(['bot_paused', 'state'])
        .where('id', '=', ing.conversationId)
        .executeTakeFirstOrThrow(),
    );
    expect(conv.bot_paused).toBe(true);
    expect(conv.state).toBe('handoff_sales');
  });

  test('7. OrderConflictError is exported cleanly', () => {
    const err = new OrderConflictError('stale');
    expect(err.statusCode).toBe(409);
  });

  test('8. messages sent during takeover or while awaiting_review are not re-processed after release or approval', async () => {
    const custA = await createCustomer('0008');
    const first = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custA,
      channel: 'web',
      channelMessageId: `rel-1-${randomUUID()}`,
      text: 'chao shop',
      debounceSeconds: 60,
    });
    await setConversationBotPaused(tenantDb, {
      tenantId,
      conversationId: first.conversationId,
      paused: true,
      actor: 'sales:linh',
    });
    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custA,
      channel: 'web',
      channelMessageId: `rel-2-${randomUUID()}`,
      text: 'SALES HANDLED 20 thung',
      debounceSeconds: 60,
    });
    await setConversationBotPaused(tenantDb, {
      tenantId,
      conversationId: first.conversationId,
      paused: false,
      actor: 'sales:linh',
    });
    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custA,
      channel: 'web',
      channelMessageId: `rel-3-${randomUUID()}`,
      text: '5 bich tc den',
      debounceSeconds: 60,
    });

    let seenAfterRelease = '';
    const turn1 = await processConversationTurn(
      tenantDb,
      makeControlledProvider((req) => {
        seenAfterRelease += JSON.stringify(req.messages);
        return {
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
        };
      }),
      { tenantId, conversationId: first.conversationId },
    );
    expect(seenAfterRelease).toContain('5 bich tc den');
    expect(seenAfterRelease).not.toContain('SALES HANDLED');

    // Customer confirms -> awaiting_review, then sends a message while in awaiting_review
    const confirmed = await customerConfirmOrder(tenantDb, {
      tenantId,
      orderId: turn1.orderId!,
      expectedVersion: turn1.orderVersion!,
      customerId: custA,
    });
    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custA,
      channel: 'web',
      channelMessageId: `rev-1-${randomUUID()}`,
      text: 'DURING REVIEW MESSAGE',
      debounceSeconds: 60,
    });
    await approveOrder(tenantDb, {
      tenantId,
      orderId: confirmed.id,
      expectedVersion: confirmed.version,
      idempotencyKey: `rev-appr-${randomUUID()}`,
      actor: 'sales:linh',
    });

    // Next message after approval must NOT replay DURING REVIEW MESSAGE
    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custA,
      channel: 'web',
      channelMessageId: `rev-2-${randomUUID()}`,
      text: '2 hu mut dau',
      debounceSeconds: 60,
    });
    let seenAfterApprove = '';
    await processConversationTurn(
      tenantDb,
      makeControlledProvider((req) => {
        seenAfterApprove += JSON.stringify(req.messages);
        return {
          intent: 'order',
          lines: [
            {
              raw_text: '2 hu mut dau',
              product_query: 'mut dau',
              qty: 2,
              unit: 'hũ',
              same_as_last_order: false,
            },
          ],
        };
      }),
      { tenantId, conversationId: first.conversationId },
    );
    expect(seenAfterApprove).toContain('2 hu mut dau');
    expect(seenAfterApprove).not.toContain('DURING REVIEW MESSAGE');
  });

  test('9. cancelling or sales-editing open order while AI runs discards stale result (no zombie order, no overwrite)', async () => {
    const custCancel = await createCustomer('0009');
    const ing1 = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custCancel,
      channel: 'web',
      channelMessageId: `midc-1-${randomUUID()}`,
      text: '5 bich tc den',
      debounceSeconds: 60,
    });
    const baseProvider = makeControlledProvider(() => ({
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
    }));
    const draft1 = await processConversationTurn(tenantDb, baseProvider, {
      tenantId,
      conversationId: ing1.conversationId,
    });

    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custCancel,
      channel: 'web',
      channelMessageId: `midc-2-${randomUUID()}`,
      text: 'doi thanh 8 bich tc den',
      debounceSeconds: 60,
    });

    const cancelDuringAi = await processConversationTurn(
      tenantDb,
      makeControlledProvider(async () => {
        await cancelOrder(tenantDb, {
          tenantId,
          orderId: draft1.orderId!,
          actor: `customer:${custCancel}`,
          actorRole: 'customer',
          customerId: custCancel,
        });
        return {
          intent: 'order',
          lines: [
            {
              raw_text: '8 bich tc den',
              product_query: 'tc den',
              qty: 8,
              unit: 'bịch',
              same_as_last_order: false,
            },
          ],
        };
      }),
      { tenantId, conversationId: ing1.conversationId, boss: appBoss },
    );
    expect(cancelDuringAi.status).toBe('discarded');
    expect(cancelDuringAi.reason).toBe('open_order_cancelled');

    const statusesAfterCancel = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('orders')
        .select(['status'])
        .where('conversation_id', '=', ing1.conversationId)
        .execute(),
    );
    expect(statusesAfterCancel.map((s) => s.status)).toEqual(['cancelled']);

    // Case 2: Sales edits open order while AI is running -> edit preserved & follow-up job queued
    const custEdit = await createCustomer('0010');
    const ing2 = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custEdit,
      channel: 'web',
      channelMessageId: `mide-1-${randomUUID()}`,
      text: '5 bich tc den',
      debounceSeconds: 60,
    });
    const draft2 = await processConversationTurn(tenantDb, baseProvider, {
      tenantId,
      conversationId: ing2.conversationId,
    });
    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custEdit,
      channel: 'web',
      channelMessageId: `mide-2-${randomUUID()}`,
      text: 'them 1 bich nha',
      debounceSeconds: 60,
    });

    const unitRow = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('product_units')
        .select(['id', 'product_id'])
        .where('unit_name', '=', 'bịch')
        .limit(1)
        .executeTakeFirstOrThrow(),
    );

    const editDuringAi = await processConversationTurn(
      tenantDb,
      makeControlledProvider(async () => {
        await salesEditOrderLine(tenantDb, {
          tenantId,
          orderId: draft2.orderId!,
          lineNo: 1,
          expectedVersion: draft2.orderVersion!,
          productId: unitRow.product_id,
          productUnitId: unitRow.id,
          qty: 9,
          actor: 'sales:linh',
        });
        return {
          intent: 'order',
          lines: [
            {
              raw_text: '6 bich tc den',
              product_query: 'tc den',
              qty: 6,
              unit: 'bịch',
              same_as_last_order: false,
            },
          ],
        };
      }),
      { tenantId, conversationId: ing2.conversationId, boss: appBoss },
    );
    expect(editDuringAi.status).toBe('discarded');
    expect(editDuringAi.reason).toBe('open_order_changed');

    const lineQty = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('order_lines')
        .select(['qty'])
        .where('order_id', '=', draft2.orderId!)
        .where('line_no', '=', 1)
        .executeTakeFirstOrThrow(),
    );
    expect(lineQty.qty).toBe(9);
  });

  test('10. transient LLM outage (503) throws for pg-boss retry without pausing bot; 400 still hands off to sales', async () => {
    const custRetry = await createCustomer('0011');
    const ing = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custRetry,
      channel: 'web',
      channelMessageId: `llm503-${randomUUID()}`,
      text: '5 bich tc den',
      debounceSeconds: 60,
    });

    const outageProvider: LlmProvider = {
      model: 'fake-model',
      async callStructured() {
        throw new LlmHttpError(503, 'service unavailable');
      },
    };

    await expect(
      processConversationTurn(tenantDb, outageProvider, {
        tenantId,
        conversationId: ing.conversationId,
      }),
    ).rejects.toBeInstanceOf(TransientLlmError);

    const convAfter503 = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('conversations')
        .select(['bot_paused'])
        .where('id', '=', ing.conversationId)
        .executeTakeFirstOrThrow(),
    );
    expect(convAfter503.bot_paused).toBe(false);

    // Non-retryable 400 still hands off to sales immediately
    const badReqProvider: LlmProvider = {
      model: 'fake-model',
      async callStructured() {
        throw new LlmHttpError(400, 'bad request');
      },
    };
    const res400 = await processConversationTurn(tenantDb, badReqProvider, {
      tenantId,
      conversationId: ing.conversationId,
    });
    expect(res400.status).toBe('processed');

    const convAfter400 = await tenantDb.withTenant(tenantId, (trx) =>
      trx
        .selectFrom('conversations')
        .select(['bot_paused', 'state'])
        .where('id', '=', ing.conversationId)
        .executeTakeFirstOrThrow(),
    );
    expect(convAfter400.bot_paused).toBe(true);
    expect(convAfter400.state).toBe('handoff_sales');
  });

  test('11. Phase 3 locks conversation with FOR NO KEY UPDATE so concurrent order lock + message insert never deadlocks', async () => {
    const cust = await createCustomer('0012');
    const ing1 = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: cust,
      channel: 'web',
      channelMessageId: `r5-1-${randomUUID()}`,
      text: '5 bich tc den',
      debounceSeconds: 60,
    });
    const baseProvider = makeControlledProvider(async () => ({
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
    }));
    const draft = await processConversationTurn(tenantDb, baseProvider, {
      tenantId,
      conversationId: ing1.conversationId,
    });
    expect(draft.status).toBe('processed');

    // Second message triggers a turn that will UPDATE the existing open order in Phase 3
    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: cust,
      channel: 'web',
      channelMessageId: `r5-2-${randomUUID()}`,
      text: 'them 1 bich nua',
      debounceSeconds: 60,
    });

    const orderLocked = createDeferred();
    const aiDone = createDeferred();

    // Transaction B (mirrors salesEditOrderLine): locks orders FOR UPDATE, then inserts into messages
    // (which takes FOR KEY SHARE on conversations via FK) once worker Phase 3 is waiting on orders.
    const txB = tenantDb.withTenant(tenantId, async (trx) => {
      await trx
        .selectFrom('orders')
        .select(['id'])
        .where('id', '=', draft.orderId!)
        .forUpdate()
        .executeTakeFirstOrThrow();
      orderLocked.resolve();

      await aiDone.promise;
      // Give worker Phase 3 a brief window to lock conversations and hit the orders lock
      await new Promise((r) => setTimeout(r, 150));

      await trx
        .insertInto('messages')
        .values({
          tenant_id: tenantId,
          conversation_id: ing1.conversationId,
          channel: 'system',
          channel_message_id: `sales-note:${randomUUID()}`,
          direction: 'outbound',
          text: 'Nhân viên đang cập nhật đơn',
        })
        .execute();
    });

    await orderLocked.promise;

    const txA = processConversationTurn(
      tenantDb,
      makeControlledProvider(async () => {
        aiDone.resolve();
        return {
          intent: 'order',
          lines: [
            {
              raw_text: '6 bich tc den',
              product_query: 'tc den',
              qty: 6,
              unit: 'bịch',
              same_as_last_order: false,
            },
          ],
        };
      }),
      { tenantId, conversationId: ing1.conversationId },
    );

    const [resA] = await Promise.all([txA, txB]);
    expect(resA.status).toBe('processed');
  });

  test('12. alias learned from a chat-drafted line matches on the next product search', async () => {
    const cust = await createCustomer('0013');
    const ing = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: cust,
      channel: 'web',
      channelMessageId: `alias-chat-${randomUUID()}`,
      text: 'lấy em 5 bịch tc đen',
      debounceSeconds: 60,
    });
    const draft = await processConversationTurn(
      tenantDb,
      makeControlledProvider(async () => ({
        intent: 'order',
        lines: [
          {
            raw_text: 'lấy em 5 bịch tc đen',
            product_query: 'tc den',
            qty: 5,
            unit: 'bịch',
            same_as_last_order: false,
          },
        ],
      })),
      { tenantId, conversationId: ing.conversationId },
    );
    expect(draft.status).toBe('processed');

    const other = await ownerPool.query<{ product_id: string; id: string }>(
      `SELECT u.product_id, u.id FROM product_units u
       JOIN price_list pl ON pl.product_unit_id = u.id AND pl.tier = 'wholesale'
       WHERE u.tenant_id = $1 AND u.product_id NOT IN (
         SELECT pu.product_id FROM order_lines l JOIN product_units pu ON pu.id = l.product_unit_id
         WHERE l.order_id = $2
       ) LIMIT 1`,
      [tenantId, draft.orderId],
    );
    const target = other.rows[0]!;
    await salesEditOrderLine(tenantDb, {
      tenantId,
      orderId: draft.orderId!,
      lineNo: 1,
      expectedVersion: draft.orderVersion!,
      productId: target.product_id,
      productUnitId: target.id,
      qty: 5,
      actor: 'sales:linh',
    });

    const found = await tenantDb.withTenant(tenantId, (trx) =>
      searchProducts(trx, { tenantId, customerId: cust, query: 'tc den' }),
    );
    expect(found[0]?.productId).toBe(target.product_id);
    expect(found[0]?.aliasMatchType).toBe('customer_exact');
  });

  test('13. multi-turn edits preserve untouched open lines even when AI omits them, support remove, and merge clarifications', async () => {
    const cust = await createCustomer('0014');
    const ing1 = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: cust,
      channel: 'web',
      channelMessageId: `mt-1-${randomUUID()}`,
      text: '5 bich tc den',
      debounceSeconds: 60,
    });
    const turn1 = await processConversationTurn(
      tenantDb,
      makeControlledProvider(() => ({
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
      })),
      { tenantId, conversationId: ing1.conversationId },
    );
    expect(turn1.status).toBe('processed');

    // Turn 2: customer adds a new item; fake AI forgets line 1 and returns ONLY the new item
    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: cust,
      channel: 'web',
      channelMessageId: `mt-2-${randomUUID()}`,
      text: 'them 2 hu mut dau',
      debounceSeconds: 60,
    });
    const turn2 = await processConversationTurn(
      tenantDb,
      makeControlledProvider(() => ({
        intent: 'order',
        lines: [
          {
            raw_text: '2 hu mut dau',
            product_query: 'mut dau',
            qty: 2,
            unit: 'hũ',
            same_as_last_order: false,
            operation: 'add',
          },
        ],
      })),
      { tenantId, conversationId: ing1.conversationId },
    );
    expect(turn2.status).toBe('processed');
    expect(turn2.orderId).toBe(turn1.orderId);

    const afterAdd = await tenantDb.withTenant(tenantId, async (trx) => {
      const ord = await trx
        .selectFrom('orders')
        .select(['status', 'total_vnd'])
        .where('id', '=', turn1.orderId!)
        .executeTakeFirstOrThrow();
      const lines = await trx
        .selectFrom('order_lines')
        .innerJoin(
          'product_units',
          'product_units.id',
          'order_lines.product_unit_id',
        )
        .innerJoin('products', 'products.id', 'product_units.product_id')
        .select(['order_lines.line_no', 'products.sku', 'order_lines.qty'])
        .where('order_lines.order_id', '=', turn1.orderId!)
        .orderBy('order_lines.line_no', 'asc')
        .execute();
      return { ord, lines };
    });
    expect(afterAdd.ord.status).toBe('awaiting_customer');
    expect(afterAdd.lines.map((l) => `${l.sku}x${l.qty}`)).toEqual([
      'TC-DEN-1KGx5',
      'MUT-DAU-1.2KGx2',
    ]);
    expect(afterAdd.ord.total_vnd).toBe(5 * 42_000 + 2 * 90_000);

    // Turn 3: customer removes line 1
    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: cust,
      channel: 'web',
      channelMessageId: `mt-3-${randomUUID()}`,
      text: 'bo tc den giup em',
      debounceSeconds: 60,
    });
    const turn3 = await processConversationTurn(
      tenantDb,
      makeControlledProvider(() => ({
        intent: 'order',
        lines: [
          {
            raw_text: 'bo tc den',
            qty: null,
            unit: null,
            same_as_last_order: false,
            operation: 'remove',
            target_line_no: 1,
          },
        ],
      })),
      { tenantId, conversationId: ing1.conversationId },
    );
    expect(turn3.status).toBe('processed');

    const afterRemove = await tenantDb.withTenant(tenantId, async (trx) => {
      const ord = await trx
        .selectFrom('orders')
        .select(['total_vnd'])
        .where('id', '=', turn1.orderId!)
        .executeTakeFirstOrThrow();
      const lines = await trx
        .selectFrom('order_lines')
        .innerJoin(
          'product_units',
          'product_units.id',
          'order_lines.product_unit_id',
        )
        .innerJoin('products', 'products.id', 'product_units.product_id')
        .select(['products.sku', 'order_lines.qty'])
        .where('order_lines.order_id', '=', turn1.orderId!)
        .orderBy('order_lines.line_no', 'asc')
        .execute();
      return { ord, lines };
    });
    expect(afterRemove.lines.map((l) => `${l.sku}x${l.qty}`)).toEqual([
      'MUT-DAU-1.2KGx2',
    ]);
    expect(afterRemove.ord.total_vnd).toBe(2 * 90_000);

    // Case 2: clarification turn where AI omits already-resolved line 1 and only resolves asking line 2
    const custClarify = await createCustomer('0915');
    const cIng1 = await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custClarify,
      channel: 'web',
      channelMessageId: `cl-1-${randomUUID()}`,
      text: '5 bich tc den va them siro',
      debounceSeconds: 60,
    });
    const cTurn1 = await processConversationTurn(
      tenantDb,
      makeControlledProvider((req) => {
        if (req.purpose === 'extract') {
          return {
            intent: 'order',
            lines: [
              {
                raw_text: '5 bich tc den',
                product_query: 'tc den',
                qty: 5,
                unit: 'bịch',
                same_as_last_order: false,
              },
              {
                raw_text: 'them siro',
                product_query: 'siro',
                qty: null,
                unit: null,
                same_as_last_order: false,
              },
            ],
          };
        }
        return { selections: [{ line_no: 2, selected_product_id: null }] };
      }),
      { tenantId, conversationId: cIng1.conversationId },
    );
    expect(cTurn1.status).toBe('processed');

    await ingestInboundMessage(tenantDb, appBoss, {
      tenantId,
      customerId: custClarify,
      channel: 'web',
      channelMessageId: `cl-2-${randomUUID()}`,
      text: 'siro dao 3 chai',
      debounceSeconds: 60,
    });
    const cTurn2 = await processConversationTurn(
      tenantDb,
      makeControlledProvider((req) => {
        if (req.purpose === 'extract') {
          return {
            intent: 'order',
            lines: [
              {
                raw_text: 'siro dao 3 chai',
                product_query: 'siro dao',
                qty: 3,
                unit: 'chai',
                same_as_last_order: false,
                operation: 'update',
                target_line_no: 2,
              },
            ],
          };
        }
        const payload = JSON.parse(req.messages[1]!.content) as {
          lines: Array<{
            line_no: number;
            candidates: Array<{ id: string; name: string }>;
          }>;
        };
        const peach = payload.lines[0]!.candidates.find((c) =>
          c.name.toLowerCase().includes('đào'),
        );
        return {
          selections: [
            {
              line_no: payload.lines[0]!.line_no,
              selected_product_id: peach?.id ?? null,
            },
          ],
        };
      }),
      { tenantId, conversationId: cIng1.conversationId },
    );
    expect(cTurn2.status).toBe('processed');

    const clarified = await tenantDb.withTenant(tenantId, async (trx) => {
      const ord = await trx
        .selectFrom('orders')
        .select(['status'])
        .where('id', '=', cTurn1.orderId!)
        .executeTakeFirstOrThrow();
      const lines = await trx
        .selectFrom('order_lines')
        .innerJoin(
          'product_units',
          'product_units.id',
          'order_lines.product_unit_id',
        )
        .innerJoin('products', 'products.id', 'product_units.product_id')
        .select(['products.sku', 'order_lines.qty'])
        .where('order_lines.order_id', '=', cTurn1.orderId!)
        .orderBy('order_lines.line_no', 'asc')
        .execute();
      return { ord, lines };
    });
    expect(clarified.ord.status).toBe('awaiting_customer');
    expect(clarified.lines).toHaveLength(2);
    expect(clarified.lines[0]?.sku).toBe('TC-DEN-1KG');
    expect(clarified.lines[0]?.qty).toBe(5);
    expect(clarified.lines[1]?.qty).toBe(3);
  });

  test('14. "add N more" sums with the open line, whether the AI returns the delta or the total', async () => {
    const cust = await createCustomer('7315');
    let conversationId = '';
    async function turn(text: string, line: Record<string, unknown>) {
      const ing = await ingestInboundMessage(tenantDb, appBoss, {
        tenantId,
        customerId: cust,
        channel: 'web',
        channelMessageId: `more-${randomUUID()}`,
        text,
        debounceSeconds: 60,
      });
      conversationId = ing.conversationId;
      const res = await processConversationTurn(
        tenantDb,
        makeControlledProvider(() => ({
          intent: 'order',
          lines: [
            {
              product_query: 'tc den',
              unit: 'bịch',
              same_as_last_order: false,
              ...line,
            },
          ],
        })),
        { tenantId, conversationId },
      );
      const lines = await tenantDb.withTenant(tenantId, (trx) =>
        trx
          .selectFrom('order_lines')
          .select(['qty'])
          .where('order_id', '=', res.orderId!)
          .orderBy('line_no', 'asc')
          .execute(),
      );
      return lines.map((l) => l.qty);
    }

    await turn('5 bich tc den', { raw_text: '5 bich tc den', qty: 5 });
    expect(
      await turn('them 2 bich tc den nua', {
        raw_text: 'them 2 bich tc den nua',
        qty: 2,
        operation: 'add',
      }),
    ).toEqual([7]);
    // The AI already added it up itself
    expect(
      await turn('thêm 2 bịch nữa', {
        raw_text: 'thêm 2 bịch nữa',
        qty: 9,
        operation: 'update',
        target_line_no: 1,
      }),
    ).toEqual([9]);
    // The number may be written as a word
    expect(
      await turn('cho thêm hai bịch', {
        raw_text: 'thêm hai bịch',
        qty: 2,
        operation: 'add',
      }),
    ).toEqual([11]);
    // An old line echoed by the AI is not added a second time
    expect(
      await turn('giao buoi sang nhe', {
        raw_text: 'them 2 bich tc den nua',
        qty: 2,
        operation: 'update',
        target_line_no: 1,
      }),
    ).toEqual([2]);
  });
});

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  DEFAULT_LLM_MAX_RETRIES,
  DEFAULT_LLM_TIMEOUT_MS,
} from '../src/agent/llm-provider.js';
import { ManagedFigaroRuntime } from '../src/api/runtime.service.js';
import {
  processNotifyCustomerJob,
  type NotifyCustomerPayload,
} from '../src/conversation/notifier.js';
import {
  bootstrapPgBossOwner,
  createAppBoss,
  DEFAULT_TURN_EXPIRE_SECONDS,
  DEFAULT_TURN_RETRY_DELAY_SECONDS,
  DEFAULT_TURN_RETRY_LIMIT,
  NOTIFY_CUSTOMER_QUEUE,
  PROCESS_TURN_QUEUE,
  type ProcessTurnPayload,
} from '../src/conversation/queue.js';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { seedTenantA } from '../src/db/seed.js';
import { createTenantDb } from '../src/db/tenant-db.js';
import { approveOrder } from '../src/orders/approve.js';
import { cancelOrder } from '../src/orders/cancel.js';
import { salesRejectOrder } from '../src/orders/sales-actions.js';

describe('pg-boss operational reliability', () => {
  let container: StartedPostgreSqlContainer;
  let ownerPool: pg.Pool;
  let appBoss: PgBoss;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const appPassword = `app_${randomUUID().replaceAll('-', '')}`;
    ownerPool = createOwnerPool(container.getConnectionUri(), { max: 5 });
    await runMigrations(ownerPool, { appPassword });
    await bootstrapPgBossOwner(container.getConnectionUri(), ownerPool, {
      retryLimit: 1,
      retryDelay: 0,
      expireInSeconds: 1,
    });

    const url = new URL(container.getConnectionUri());
    url.username = 'figaro_app';
    url.password = appPassword;
    appBoss = await createAppBoss(url.toString());
  });

  afterAll(async () => {
    await appBoss?.stop({ graceful: false });
    await ownerPool?.end();
    await container?.stop();
  });

  test('app PgBoss runs with supervise enabled and reclaims expired active jobs from crashed workers', async () => {
    const convId = randomUUID();
    const tenantId = randomUUID();

    await appBoss.upsert(
      PROCESS_TURN_QUEUE,
      { tenantId, conversationId: convId } satisfies ProcessTurnPayload,
      { singletonKey: convId, startAfter: 0 },
    );

    const first = await appBoss.fetch<ProcessTurnPayload>(PROCESS_TURN_QUEUE);
    expect(first).toHaveLength(1);
    const jobId = first[0]!.id;

    // Simulate worker crash after job exceeded expire_seconds without sleeping
    await ownerPool.query(
      `UPDATE pgboss.job SET started_on = now() - interval '10 seconds' WHERE id = $1`,
      [jobId],
    );

    // Before supervise runs, stately blocks refetching the crashed job
    const beforeSupervise =
      await appBoss.fetch<ProcessTurnPayload>(PROCESS_TURN_QUEUE);
    expect(beforeSupervise).toHaveLength(0);

    // Supervise runs under figaro_app and moves expired active job back to retry
    await appBoss.supervise(PROCESS_TURN_QUEUE);

    // Job is now in 'retry' state; clear backoff start_after to fetch immediately without sleep
    const jobRow = await ownerPool.query<{ state: string }>(
      `SELECT state FROM pgboss.job WHERE id = $1`,
      [jobId],
    );
    expect(jobRow.rows[0]?.state).toBe('retry');
    await ownerPool.query(
      `UPDATE pgboss.job SET start_after = now() - interval '1 second' WHERE id = $1`,
      [jobId],
    );

    const reclaimed =
      await appBoss.fetch<ProcessTurnPayload>(PROCESS_TURN_QUEUE);
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]?.id).toBe(jobId);
    await appBoss.complete(PROCESS_TURN_QUEUE, jobId);
  });

  test('pg.Pool and PgBoss attach error listeners so transient DB errors do not crash the process', async () => {
    const appPool = createAppPool(container.getConnectionUri(), { max: 1 });
    try {
      expect(ownerPool.listenerCount('error')).toBeGreaterThanOrEqual(1);
      expect(appPool.listenerCount('error')).toBeGreaterThanOrEqual(1);
      expect(appBoss.listenerCount('error')).toBeGreaterThanOrEqual(1);

      expect(() =>
        appPool.emit(
          'error',
          new Error('simulated pool blip'),
          {} as pg.PoolClient,
        ),
      ).not.toThrow();
      expect(() =>
        appBoss.emit('error', new Error('simulated boss blip')),
      ).not.toThrow();
    } finally {
      await appPool.end();
    }
  });

  test('DEFAULT_TURN_EXPIRE_SECONDS and retry defaults cover LLM outages with exponential backoff', async () => {
    const worstCaseSeconds =
      (2 * 2 * (DEFAULT_LLM_MAX_RETRIES + 1) * DEFAULT_LLM_TIMEOUT_MS) / 1000 +
      10;
    expect(DEFAULT_TURN_EXPIRE_SECONDS).toBeGreaterThan(worstCaseSeconds);
    expect(DEFAULT_TURN_RETRY_LIMIT).toBeGreaterThanOrEqual(5);
    expect(DEFAULT_TURN_RETRY_DELAY_SECONDS).toBeGreaterThanOrEqual(5);

    const q = await appBoss.getQueue(PROCESS_TURN_QUEUE);
    expect(q?.retryBackoff).toBe(true);
  });

  test('notify-customer jobs are enqueued on approve, cancel, and reject and delivered idempotently', async () => {
    const seeded = await seedTenantA(ownerPool);
    const url = new URL(container.getConnectionUri());
    const pw = `app_${randomUUID().replaceAll('-', '')}`;
    await runMigrations(ownerPool, { appPassword: pw });
    url.username = 'figaro_app';
    url.password = pw;
    const tenantDb = createTenantDb(createAppPool(url.toString(), { max: 4 }));

    try {
      const setup = await tenantDb.withTenant(seeded.tenantId, async (trx) => {
        const cust = await trx
          .selectFrom('customers')
          .select(['id'])
          .limit(1)
          .executeTakeFirstOrThrow();
        const unit = await trx
          .selectFrom('product_units')
          .select(['id'])
          .limit(1)
          .executeTakeFirstOrThrow();

        const mkOrder = async () => {
          const conv = await trx
            .insertInto('conversations')
            .values({
              tenant_id: seeded.tenantId,
              customer_id: cust.id,
              state: 'awaiting_review',
            })
            .returning(['id'])
            .executeTakeFirstOrThrow();
          const ord = await trx
            .insertInto('orders')
            .values({
              tenant_id: seeded.tenantId,
              conversation_id: conv.id,
              customer_id: cust.id,
              status: 'awaiting_review',
              total_vnd: 42_000,
              idempotency_key: `${conv.id}:1`,
              version: 1,
            })
            .returning(['id', 'version'])
            .executeTakeFirstOrThrow();
          await trx
            .insertInto('order_lines')
            .values({
              tenant_id: seeded.tenantId,
              order_id: ord.id,
              line_no: 1,
              raw_text: '1 bich',
              product_unit_id: unit.id,
              qty: 1,
              unit_price_vnd: 42_000,
              match_status: 'auto_accept',
              match_score: 1,
              candidates: null,
            })
            .execute();
          return { convId: conv.id, orderId: ord.id, version: ord.version };
        };

        return { oApproveCancel: await mkOrder(), oReject: await mkOrder() };
      });

      await approveOrder(tenantDb, {
        tenantId: seeded.tenantId,
        orderId: setup.oApproveCancel.orderId,
        expectedVersion: setup.oApproveCancel.version,
        idempotencyKey: `ntf-appr-${randomUUID()}`,
        actor: 'sales:linh',
        boss: appBoss,
      });

      await cancelOrder(tenantDb, {
        tenantId: seeded.tenantId,
        orderId: setup.oApproveCancel.orderId,
        actor: 'sales:linh',
        actorRole: 'sales',
        reason: 'khach doi y',
        boss: appBoss,
      });

      await salesRejectOrder(tenantDb, {
        tenantId: seeded.tenantId,
        orderId: setup.oReject.orderId,
        expectedVersion: setup.oReject.version,
        actor: 'sales:linh',
        reason: 'het hang tam thoi',
        boss: appBoss,
      });

      const jobs = await appBoss.fetch<NotifyCustomerPayload>(
        NOTIFY_CUSTOMER_QUEUE,
        { batchSize: 10 },
      );
      const events = jobs.map((j) => j.data.event).sort();
      expect(events).toEqual([
        'order.approved',
        'order.cancelled',
        'order.rejected',
      ]);

      for (const job of jobs) {
        const first = await processNotifyCustomerJob(tenantDb, job.data);
        const dup = await processNotifyCustomerJob(tenantDb, job.data);
        expect(first.delivered).toBe(true);
        expect(dup.delivered).toBe(false);
        await appBoss.complete(NOTIFY_CUSTOMER_QUEUE, job.id);
      }

      const msgs = await tenantDb.withTenant(seeded.tenantId, (trx) =>
        trx
          .selectFrom('messages')
          .select(['channel_message_id'])
          .where('direction', '=', 'outbound')
          .execute(),
      );
      expect(msgs).toHaveLength(3);
    } finally {
      await tenantDb.close();
    }
  });

  test('shutdown enables Nest shutdown hooks and stops PgBoss gracefully', async () => {
    const mainSource = await readFile(
      path.join(process.cwd(), 'src', 'main.ts'),
      'utf8',
    );
    expect(mainSource).toContain('app.enableShutdownHooks()');

    const stopSpy = vi
      .fn<(opts?: { graceful?: boolean; timeout?: number }) => Promise<void>>()
      .mockResolvedValue(undefined);
    const closeSpy = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const runtime = new ManagedFigaroRuntime() as unknown as {
      boss: { stop: typeof stopSpy } | null;
      tenantDb: { close: typeof closeSpy } | null;
      onModuleDestroy(): Promise<void>;
    };
    runtime.boss = { stop: stopSpy };
    runtime.tenantDb = { close: closeSpy };

    await runtime.onModuleDestroy();
    expect(stopSpy).toHaveBeenCalledWith({ graceful: true, timeout: 30_000 });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

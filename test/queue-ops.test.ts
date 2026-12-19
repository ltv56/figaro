import { randomUUID } from 'node:crypto';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  DEFAULT_LLM_MAX_RETRIES,
  DEFAULT_LLM_TIMEOUT_MS,
} from '../src/agent/llm-provider.js';
import {
  bootstrapPgBossOwner,
  createAppBoss,
  DEFAULT_TURN_EXPIRE_SECONDS,
  DEFAULT_TURN_RETRY_DELAY_SECONDS,
  DEFAULT_TURN_RETRY_LIMIT,
  PROCESS_TURN_QUEUE,
  type ProcessTurnPayload,
} from '../src/conversation/queue.js';
import { runMigrations } from '../src/db/migrate.js';
import { createOwnerPool } from '../src/db/pool.js';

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
});

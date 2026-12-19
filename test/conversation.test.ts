import { randomUUID } from 'node:crypto';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { ingestInboundMessage } from '../src/conversation/ingest.js';
import {
  bootstrapPgBossOwner,
  createAppBoss,
  PROCESS_TURN_QUEUE,
  type ProcessTurnPayload,
} from '../src/conversation/queue.js';
import { runMigrations } from '../src/db/migrate.js';
import { createAppPool, createOwnerPool } from '../src/db/pool.js';
import { seedTenantA } from '../src/db/seed.js';
import { createTenantDb, type TenantDb } from '../src/db/tenant-db.js';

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

    const jobs = await appBoss.fetch<ProcessTurnPayload>(PROCESS_TURN_QUEUE, {
      batchSize: 10,
    });
    const convJobs = jobs.filter(
      (j) => j.data.conversationId === conversationId,
    );
    expect(convJobs).toHaveLength(1);
    await appBoss.complete(PROCESS_TURN_QUEUE, convJobs[0]!.id);
  });
});

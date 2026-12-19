import { PgBoss } from 'pg-boss';
import type { Pool } from 'pg';

export const PROCESS_TURN_QUEUE = 'process-turn';
export const PROCESS_TURN_DLQ = 'process-turn-dlq';
export const NOTIFY_CUSTOMER_QUEUE = 'notify-customer';

export interface ProcessTurnPayload {
  tenantId: string;
  conversationId: string;
}

export async function bootstrapPgBossOwner(
  ownerConnectionString: string,
  ownerPool: Pool,
  options?: {
    retryLimit?: number;
    retryDelay?: number;
    expireInSeconds?: number;
  },
): Promise<void> {
  const boss = new PgBoss({
    connectionString: ownerConnectionString,
    supervise: false,
    schedule: false,
  });

  await boss.start();
  try {
    await boss.createQueue(PROCESS_TURN_DLQ, {
      policy: 'standard',
      retryLimit: 0,
    });

    await boss.createQueue(PROCESS_TURN_QUEUE, {
      policy: 'stately',
      retryLimit: options?.retryLimit ?? 2,
      retryDelay: options?.retryDelay ?? 2,
      expireInSeconds: options?.expireInSeconds ?? 120,
      deadLetter: PROCESS_TURN_DLQ,
    });

    await boss.createQueue(NOTIFY_CUSTOMER_QUEUE, {
      policy: 'standard',
      retryLimit: 3,
      retryDelay: 2,
    });
  } finally {
    await boss.stop({ graceful: false });
  }

  // Grant figaro_app access to pgboss schema & tables (including queue partitions)
  await ownerPool.query(`
    GRANT USAGE ON SCHEMA pgboss TO figaro_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO figaro_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO figaro_app;
  `);
}

export async function createAppBoss(
  appConnectionString: string,
): Promise<PgBoss> {
  const boss = new PgBoss({
    connectionString: appConnectionString,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
  });
  await boss.start();
  return boss;
}

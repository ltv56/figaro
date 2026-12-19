import { PgBoss } from 'pg-boss';
import type { Pool } from 'pg';

export const PROCESS_TURN_QUEUE = 'process-turn';
export const PROCESS_TURN_DLQ = 'process-turn-dlq';
export const NOTIFY_CUSTOMER_QUEUE = 'notify-customer';

// Worst-case single turn: 2 LLM calls * 2 schema attempts * 3 HTTP tries * 20s + backoff ≈ 245s
export const DEFAULT_TURN_EXPIRE_SECONDS = 300;
export const DEFAULT_TURN_RETRY_LIMIT = 5;
export const DEFAULT_TURN_RETRY_DELAY_SECONDS = 5;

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
    retryBackoff?: boolean;
    expireInSeconds?: number;
  },
): Promise<void> {
  const boss = new PgBoss({
    connectionString: ownerConnectionString,
    supervise: false,
    schedule: false,
  });
  boss.on('error', (err) => {
    console.error(
      '[pg-boss:owner] error:',
      err instanceof Error ? err.message : String(err),
    );
  });

  await boss.start();
  try {
    await boss.createQueue(PROCESS_TURN_DLQ, {
      policy: 'standard',
      retryLimit: 0,
    });

    await boss.createQueue(PROCESS_TURN_QUEUE, {
      policy: 'stately',
      retryLimit: options?.retryLimit ?? DEFAULT_TURN_RETRY_LIMIT,
      retryDelay: options?.retryDelay ?? DEFAULT_TURN_RETRY_DELAY_SECONDS,
      retryBackoff: options?.retryBackoff ?? true,
      expireInSeconds: options?.expireInSeconds ?? DEFAULT_TURN_EXPIRE_SECONDS,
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

  // Grant figaro_app access to pgboss schema, tables, sequences, and functions (including supervise)
  await ownerPool.query(`
    GRANT USAGE ON SCHEMA pgboss TO figaro_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO figaro_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO figaro_app;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO figaro_app;
  `);
}

export async function createAppBoss(
  appConnectionString: string,
  options?: { superviseIntervalSeconds?: number },
): Promise<PgBoss> {
  const boss = new PgBoss({
    connectionString: appConnectionString,
    migrate: false,
    createSchema: false,
    supervise: true,
    reindex: false,
    schedule: false,
    superviseIntervalSeconds: options?.superviseIntervalSeconds ?? 30,
  });
  boss.on('error', (err) => {
    console.error(
      '[pg-boss:app] error:',
      err instanceof Error ? err.message : String(err),
    );
  });
  await boss.start();
  return boss;
}

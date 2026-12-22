import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { PgBoss } from 'pg-boss';
import {
  createDeepSeekProviderFromEnv,
  type LlmProvider,
} from '../agent/llm-provider.js';
import {
  processNotifyCustomerJob,
  type NotifyCustomerPayload,
} from '../conversation/notifier.js';
import {
  createAppBoss,
  NOTIFY_CUSTOMER_QUEUE,
  PROCESS_TURN_DLQ,
  PROCESS_TURN_QUEUE,
  type ProcessTurnPayload,
} from '../conversation/queue.js';
import {
  handleProcessTurnDeadLetter,
  processConversationTurn,
} from '../conversation/worker.js';
import { createAppPool } from '../db/pool.js';
import { createTenantDb, type TenantDb } from '../db/tenant-db.js';
import { getJwtSecret } from './auth.js';

export const FIGARO_RUNTIME = Symbol('FIGARO_RUNTIME');

export interface FigaroRuntime {
  tenantDb: TenantDb;
  boss: PgBoss;
  provider: LlmProvider;
  jwtSecret?: string;
}

@Injectable()
export class ManagedFigaroRuntime implements OnModuleInit, OnModuleDestroy {
  private tenantDb: TenantDb | null = null;
  private boss: PgBoss | null = null;
  private provider: LlmProvider | null = null;

  async onModuleInit(): Promise<void> {
    const appDbUrl = process.env['APP_DATABASE_URL'];
    if (!appDbUrl) {
      if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
        console.warn(
          '[figaro] APP_DATABASE_URL is not set; database and background workers are disabled',
        );
      }
      return;
    }
    // Fail fast at startup if JWT_SECRET is missing or weak
    getJwtSecret();
    this.tenantDb = createTenantDb(createAppPool(appDbUrl, { max: 20 }));
    this.boss = await createAppBoss(appDbUrl);
    if (process.env['LLM_API_KEY']) {
      this.provider = createDeepSeekProviderFromEnv();
    } else if (process.env['DISABLE_WORKER'] !== 'true') {
      console.warn(
        '[figaro] LLM_API_KEY is not set; process-turn AI worker is disabled',
      );
    }

    if (process.env['DISABLE_WORKER'] !== 'true') {
      const tenantDb = this.tenantDb;
      await this.boss.work<NotifyCustomerPayload>(
        NOTIFY_CUSTOMER_QUEUE,
        async (jobs) => {
          for (const job of jobs) {
            await processNotifyCustomerJob(tenantDb, job.data);
          }
        },
      );
    }

    if (this.provider && process.env['DISABLE_WORKER'] !== 'true') {
      const tenantDb = this.tenantDb;
      const provider = this.provider;
      const boss = this.boss;
      await this.boss.work<ProcessTurnPayload>(
        PROCESS_TURN_QUEUE,
        async (jobs) => {
          for (const job of jobs) {
            await processConversationTurn(tenantDb, provider, {
              ...job.data,
              boss,
            });
          }
        },
      );
      await this.boss.work<ProcessTurnPayload>(
        PROCESS_TURN_DLQ,
        async (jobs) => {
          for (const job of jobs) {
            await handleProcessTurnDeadLetter(tenantDb, {
              tenantId: job.data.tenantId,
              conversationId: job.data.conversationId,
              reason: 'retries_exhausted',
            });
          }
        },
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.boss) {
      await this.boss.stop({ graceful: true, timeout: 30_000 });
      this.boss = null;
    }
    if (this.tenantDb) {
      await this.tenantDb.close();
      this.tenantDb = null;
    }
  }

  getRuntime(): FigaroRuntime {
    if (!this.tenantDb || !this.boss) {
      throw new Error('Database runtime not configured (set APP_DATABASE_URL)');
    }
    return {
      tenantDb: this.tenantDb,
      boss: this.boss,
      provider:
        this.provider ??
        ({
          model: 'unconfigured',
          async callStructured() {
            throw new Error('LLM_API_KEY is not configured');
          },
        } satisfies LlmProvider),
    };
  }
}

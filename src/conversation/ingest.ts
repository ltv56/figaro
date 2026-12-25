import { sql } from 'kysely';
import { fromKysely, type PgBoss } from 'pg-boss';
import type { TenantDb } from '../db/tenant-db.js';
import { PROCESS_TURN_QUEUE, type ProcessTurnPayload } from './queue.js';

export interface IngestMessageInput {
  tenantId: string;
  customerId: string;
  channel: string;
  channelMessageId: string;
  text: string;
  debounceSeconds?: number;
}

export interface IngestMessageResult {
  duplicate: boolean;
  conversationId: string;
  messageId: string | null;
  seq: number | null;
  enqueued: boolean;
}

export async function ingestInboundMessage(
  tenantDb: TenantDb,
  boss: PgBoss,
  input: IngestMessageInput,
): Promise<IngestMessageResult> {
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    // Serialize conversation lookup/creation per customer within this short transaction
    const lockKey = `conv:${input.tenantId}:${input.customerId}`;
    await sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`.execute(trx);

    let conv = await trx
      .selectFrom('conversations')
      .select(['id', 'bot_paused', 'state'])
      .where('customer_id', '=', input.customerId)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (!conv) {
      conv = await trx
        .insertInto('conversations')
        .values({
          tenant_id: input.tenantId,
          customer_id: input.customerId,
          state: 'receiving',
          bot_paused: false,
          last_processed_seq: 0,
        })
        .returning(['id', 'bot_paused', 'state'])
        .executeTakeFirstOrThrow();
    }

    const inserted = await trx
      .insertInto('messages')
      .values({
        tenant_id: input.tenantId,
        conversation_id: conv.id,
        channel: input.channel,
        channel_message_id: input.channelMessageId,
        direction: 'inbound',
        text: input.text,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'channel', 'channel_message_id']).doNothing(),
      )
      .returning(['id', 'seq'])
      .executeTakeFirst();

    if (!inserted) {
      return {
        duplicate: true,
        conversationId: conv.id,
        messageId: null,
        seq: null,
        enqueued: false,
      };
    }

    // If bot is paused or an open order is already awaiting sales review, forward to sales without waking bot
    const openReviewOrder = await trx
      .selectFrom('orders')
      .select(['id'])
      .where('conversation_id', '=', conv.id)
      .where('status', '=', 'awaiting_review')
      .executeTakeFirst();

    if (conv.bot_paused || openReviewOrder) {
      return {
        duplicate: false,
        conversationId: conv.id,
        messageId: inserted.id,
        seq: inserted.seq,
        enqueued: false,
      };
    }

    let debounceSeconds = input.debounceSeconds;
    if (debounceSeconds === undefined) {
      const tenant = await trx
        .selectFrom('tenants')
        .select(['settings'])
        .where('id', '=', input.tenantId)
        .executeTakeFirst();
      const rawDebounce = tenant?.settings?.['debounce_seconds'];
      debounceSeconds =
        typeof rawDebounce === 'number' && rawDebounce >= 0 ? rawDebounce : 8;
    }

    const payload: ProcessTurnPayload = {
      tenantId: input.tenantId,
      conversationId: conv.id,
    };

    const upsertRes = await boss.upsert(PROCESS_TURN_QUEUE, payload, {
      singletonKey: conv.id,
      startAfter: debounceSeconds,
      db: fromKysely(trx),
    });

    return {
      duplicate: false,
      conversationId: conv.id,
      messageId: inserted.id,
      seq: inserted.seq,
      enqueued: upsertRes !== null,
    };
  });
}

import { createHash, randomUUID } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { fromKysely, type PgBoss } from 'pg-boss';
import type { LlmProvider } from '../agent/llm-provider.js';
import {
  runMatchingPipeline,
  type OpenOrderContextLine,
  type ProcessedOrderLine,
  type TenantMatchingSettings,
} from '../agent/pipeline.js';
import type { TenantDb } from '../db/tenant-db.js';
import type { Database } from '../db/types.js';
import { IdempotencyKeyMismatchError } from '../orders/approve.js';
import {
  advanceConversationLastProcessedSeq,
  OrderNotFoundError,
  transitionOrderStatus,
  type OrderStatus,
} from '../orders/state-machine.js';
import { PROCESS_TURN_QUEUE } from './queue.js';

export class ConversationNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = 'ConversationNotFoundError';
  }
}

export interface ProcessTurnResult {
  status: 'processed' | 'skipped' | 'discarded';
  reason?: string;
  orderId?: string;
  orderVersion?: number;
}

const OPEN_BOT_STATUSES: readonly OrderStatus[] = [
  'draft',
  'asking',
  'awaiting_customer',
];

function parseTenantSettings(
  raw: Record<string, unknown> | undefined,
): TenantMatchingSettings {
  const autoAccept =
    typeof raw?.['auto_accept_threshold'] === 'number'
      ? raw['auto_accept_threshold']
      : 0.9;
  const ask =
    typeof raw?.['ask_threshold'] === 'number' ? raw['ask_threshold'] : 0.5;
  const maxQty =
    typeof raw?.['max_line_qty'] === 'number' ? raw['max_line_qty'] : 500;
  const rawAbbrev = raw?.['abbreviations'];
  const abbreviations: Record<string, string> = {};
  if (rawAbbrev && typeof rawAbbrev === 'object' && !Array.isArray(rawAbbrev)) {
    for (const [k, v] of Object.entries(rawAbbrev)) {
      if (typeof v === 'string') abbreviations[k] = v;
    }
  }
  return {
    autoAcceptThreshold: autoAccept,
    askThreshold: ask,
    maxLineQty: maxQty,
    abbreviations,
  };
}

function formatVnd(amount: number): string {
  return `${amount.toLocaleString('vi-VN')} đ`;
}

function formatDraftReply(
  lines: ProcessedOrderLine[],
  totalVnd: number,
  version: number,
): string {
  const rows = lines.map(
    (l, i) =>
      `${i + 1}. ${l.productName ?? l.productQuery} x ${l.qty} ${l.unitName ?? ''} (${formatVnd((l.unitPriceVnd ?? 0) * (l.qty ?? 0))})`,
  );
  return [
    `Dạ em lên đơn nháp (bản v${version}):`,
    ...rows,
    `Tạm tính theo bảng giá cấp của anh/chị: ${formatVnd(totalVnd)}`,
    'Anh/chị bấm Xác nhận để em chuyển sang sale duyệt và giữ hàng nha.',
  ].join('\n');
}

function formatAskReply(lines: ProcessedOrderLine[]): string {
  const questions: string[] = [];
  for (const l of lines) {
    if (l.decision === 'auto_accept') continue;
    if (l.reasons.includes('missing_qty') && l.productName) {
      questions.push(
        `- Món "${l.productName}": anh/chị lấy mấy ${l.unitName ?? 'đơn vị'} ạ?`,
      );
    } else if (l.reasons.includes('unit_mismatch') && l.productName) {
      const validUnits =
        l.topChoices[0]?.units.map((u) => u.unitName).join(', ') ?? '';
      questions.push(
        `- Món "${l.productName}" không bán theo "${l.unitName ?? ''}", bên em có đơn vị: ${validUnits}. Anh/chị chọn giúp em nhé.`,
      );
    } else if (l.reasons.includes('spec_mismatch') && l.productName) {
      questions.push(
        `- Món "${l.rawText}": bên em hiện có "${l.productName}" (khác quy cách). Anh/chị xác nhận giúp em có lấy loại này không ạ?`,
      );
    } else if (l.decision === 'ask_choices' && l.topChoices.length > 0) {
      const opts = l.topChoices
        .map((c, idx) => `${idx + 1}. ${c.name}`)
        .join('  ');
      questions.push(
        `- Món "${l.rawText}": anh/chị chọn giúp em loại nào và số lượng ạ?\n  ${opts}`,
      );
    } else {
      questions.push(
        `- Món "${l.rawText}": anh/chị cho em xin tên cụ thể và số lượng ạ?`,
      );
    }
  }
  return ['Dạ em cần anh/chị làm rõ thêm mấy món sau:', ...questions].join(
    '\n',
  );
}

export async function processConversationTurn(
  tenantDb: TenantDb,
  provider: LlmProvider,
  input: { tenantId: string; conversationId: string; boss?: PgBoss },
): Promise<ProcessTurnResult> {
  // Phase 1: short transaction to read conversation, open order, and unprocessed messages
  const snapshot = await tenantDb.withTenant(input.tenantId, async (trx) => {
    const conv = await trx
      .selectFrom('conversations')
      .select([
        'id',
        'customer_id',
        'state',
        'bot_paused',
        'last_processed_seq',
      ])
      .where('id', '=', input.conversationId)
      .executeTakeFirst();

    if (!conv || conv.bot_paused) {
      return null;
    }

    const openReview = await trx
      .selectFrom('orders')
      .select(['id'])
      .where('conversation_id', '=', conv.id)
      .where('status', '=', 'awaiting_review')
      .executeTakeFirst();
    if (openReview) {
      return null;
    }

    const newMessages = await trx
      .selectFrom('messages')
      .select(['seq', 'text'])
      .where('conversation_id', '=', conv.id)
      .where('direction', '=', 'inbound')
      .where('seq', '>', conv.last_processed_seq)
      .orderBy('seq', 'asc')
      .execute();

    if (newMessages.length === 0) {
      return null;
    }

    const customer = await trx
      .selectFrom('customers')
      .select(['id', 'tier'])
      .where('id', '=', conv.customer_id)
      .executeTakeFirstOrThrow();

    const tenant = await trx
      .selectFrom('tenants')
      .select(['settings'])
      .where('id', '=', input.tenantId)
      .executeTakeFirstOrThrow();

    if (tenant.settings?.['ai_enabled'] === false) {
      return { aiDisabled: true as const };
    }

    const openOrder = await trx
      .selectFrom('orders')
      .select(['id', 'status', 'version'])
      .where('conversation_id', '=', conv.id)
      .where('status', 'in', [...OPEN_BOT_STATUSES])
      .executeTakeFirst();

    const openOrderLines: OpenOrderContextLine[] = [];
    if (openOrder) {
      const existingLines = await trx
        .selectFrom('order_lines')
        .leftJoin(
          'product_units',
          'product_units.id',
          'order_lines.product_unit_id',
        )
        .leftJoin('products', 'products.id', 'product_units.product_id')
        .select([
          'order_lines.line_no',
          'order_lines.raw_text',
          'order_lines.product_query',
          'order_lines.match_status',
          'order_lines.match_score',
          'order_lines.qty',
          'order_lines.product_unit_id',
          'order_lines.unit_price_vnd',
          'order_lines.candidates',
          'product_units.unit_name',
          'products.id as product_id',
          'products.name as product_name',
        ])
        .where('order_lines.order_id', '=', openOrder.id)
        .orderBy('order_lines.line_no', 'asc')
        .execute();

      for (const l of existingLines) {
        const rawCands = Array.isArray(l.candidates) ? l.candidates : [];
        const choices = rawCands
          .filter(
            (c): c is { productId: string; name: string } =>
              c !== null &&
              typeof c === 'object' &&
              'productId' in c &&
              'name' in c,
          )
          .map((c, idx) => ({
            index: idx + 1,
            productId: c.productId,
            name: c.name,
          }));
        openOrderLines.push({
          lineNo: l.line_no,
          rawText: l.raw_text ?? '',
          productQuery: l.product_query,
          status: l.match_status,
          productId: l.product_id,
          productUnitId: l.product_unit_id,
          unitPriceVnd: l.unit_price_vnd,
          score: l.match_score,
          selectedProductName: l.product_name ?? undefined,
          qty: l.qty,
          unitName: l.unit_name ?? null,
          candidateChoices: choices.length > 0 ? choices : undefined,
        });
      }
    }

    const upto = newMessages[newMessages.length - 1]!.seq;
    return {
      aiDisabled: false as const,
      customerId: customer.id,
      customerTier: customer.tier,
      settings: parseTenantSettings(tenant.settings),
      expectedLastProcessedSeq: conv.last_processed_seq,
      upto,
      messages: newMessages.map((m) => m.text),
      openOrderLines,
      openOrderId: openOrder?.id ?? null,
      openOrderVersion: openOrder?.version ?? null,
    };
  });

  if (!snapshot) {
    return { status: 'skipped', reason: 'no_new_messages_or_paused' };
  }
  if (snapshot.aiDisabled) {
    return { status: 'skipped', reason: 'ai_disabled' };
  }

  // Phase 2: AI + matching OUTSIDE any held DB transaction
  const pipelineResult = await runMatchingPipeline({
    tenantDb,
    tenantId: input.tenantId,
    customerId: snapshot.customerId,
    customerTier: snapshot.customerTier,
    conversationId: input.conversationId,
    messages: snapshot.messages,
    settings: snapshot.settings,
    openOrderLines: snapshot.openOrderLines,
    provider,
  });

  // Phase 3: short transaction with SELECT ... FOR NO KEY UPDATE (allows FK KEY SHARE on messages) and full re-check
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const conv = await trx
      .selectFrom('conversations')
      .select([
        'id',
        'customer_id',
        'state',
        'bot_paused',
        'last_processed_seq',
      ])
      .where('id', '=', input.conversationId)
      .forNoKeyUpdate()
      .executeTakeFirst();

    if (!conv) {
      return { status: 'discarded', reason: 'conversation_missing' };
    }
    if (conv.bot_paused) {
      return { status: 'discarded', reason: 'bot_paused' };
    }
    if (conv.last_processed_seq !== snapshot.expectedLastProcessedSeq) {
      return { status: 'discarded', reason: 'already_processed' };
    }

    const openReview = await trx
      .selectFrom('orders')
      .select(['id'])
      .where('conversation_id', '=', conv.id)
      .where('status', '=', 'awaiting_review')
      .executeTakeFirst();
    if (openReview) {
      return { status: 'discarded', reason: 'awaiting_review' };
    }

    const maxSeqRes = await sql<{ max_seq: number | null }>`
      SELECT MAX(seq) AS max_seq
      FROM messages
      WHERE conversation_id = ${conv.id}::uuid
        AND direction = 'inbound'
    `.execute(trx);
    const latestSeq = maxSeqRes.rows[0]?.max_seq ?? 0;
    if (latestSeq > snapshot.upto) {
      // Newer message arrived during AI call -> discard stale result, queued stately job handles full batch
      return { status: 'discarded', reason: 'newer_messages_arrived' };
    }

    // Re-check open order snapshot: do not revive a cancelled order or overwrite a sales edit
    if (snapshot.openOrderId !== null) {
      const prevOrder = await trx
        .selectFrom('orders')
        .select(['id', 'status', 'version'])
        .where('id', '=', snapshot.openOrderId)
        .executeTakeFirst();

      if (
        !prevOrder ||
        prevOrder.status === 'cancelled' ||
        prevOrder.status === 'rejected' ||
        prevOrder.status === 'confirmed'
      ) {
        await trx
          .updateTable('conversations')
          .set({
            last_processed_seq: snapshot.upto,
            updated_at: new Date(),
          })
          .where('id', '=', conv.id)
          .execute();
        await trx
          .insertInto('audit_events')
          .values({
            tenant_id: input.tenantId,
            order_id: snapshot.openOrderId,
            actor: 'agent',
            type: 'order.turn_discarded_cancelled',
            payload: {
              upto: snapshot.upto,
              currentStatus: prevOrder?.status ?? 'missing',
            },
          })
          .execute();
        return { status: 'discarded', reason: 'open_order_cancelled' };
      }

      if (prevOrder.version !== snapshot.openOrderVersion) {
        if (input.boss) {
          await input.boss.upsert(
            PROCESS_TURN_QUEUE,
            { tenantId: input.tenantId, conversationId: conv.id },
            { singletonKey: conv.id, startAfter: 0, db: fromKysely(trx) },
          );
        }
        return { status: 'discarded', reason: 'open_order_changed' };
      }
    } else {
      const appearedOpen = await trx
        .selectFrom('orders')
        .select(['id'])
        .where('conversation_id', '=', conv.id)
        .where('status', 'in', [...OPEN_BOT_STATUSES])
        .executeTakeFirst();
      if (appearedOpen) {
        if (input.boss) {
          await input.boss.upsert(
            PROCESS_TURN_QUEUE,
            { tenantId: input.tenantId, conversationId: conv.id },
            { singletonKey: conv.id, startAfter: 0, db: fromKysely(trx) },
          );
        }
        return { status: 'discarded', reason: 'open_order_changed' };
      }
    }

    if (pipelineResult.outcome === 'handoff_sales') {
      await trx
        .updateTable('conversations')
        .set({
          bot_paused: true,
          state: 'handoff_sales',
          last_processed_seq: snapshot.upto,
          updated_at: new Date(),
        })
        .where('id', '=', conv.id)
        .execute();

      await trx
        .insertInto('messages')
        .values({
          tenant_id: input.tenantId,
          conversation_id: conv.id,
          channel: 'system',
          channel_message_id: `bot-handoff:${conv.id}:${snapshot.upto}`,
          direction: 'outbound',
          text: 'Dạ em xin phép chuyển cuộc trao đổi này sang nhân viên sale hỗ trợ anh/chị ngay ạ.',
        })
        .onConflict((oc) =>
          oc
            .columns(['tenant_id', 'channel', 'channel_message_id'])
            .doNothing(),
        )
        .execute();

      await trx
        .insertInto('audit_events')
        .values({
          tenant_id: input.tenantId,
          order_id: null,
          actor: 'agent',
          type: 'conversation.handoff_sales',
          payload: {
            conversationId: conv.id,
            reason: pipelineResult.reason,
            upto: snapshot.upto,
          },
        })
        .execute();

      return { status: 'processed', reason: pipelineResult.reason };
    }

    const targetStatus: OrderStatus =
      pipelineResult.outcome === 'draft_ready' ? 'awaiting_customer' : 'asking';
    const totalVnd =
      pipelineResult.outcome === 'draft_ready' ? pipelineResult.totalVnd : 0;
    const idempotencyKey = `${conv.id}:${snapshot.upto}`;

    const existingOpen = await trx
      .selectFrom('orders')
      .select(['id', 'status', 'version'])
      .where('conversation_id', '=', conv.id)
      .where('status', 'in', [...OPEN_BOT_STATUSES])
      .executeTakeFirst();

    let orderId: string;
    let orderVersion: number;

    if (existingOpen) {
      const updated = await transitionOrderStatus(trx, {
        orderId: existingOpen.id,
        from: existingOpen.status as OrderStatus,
        to: targetStatus,
        expectedVersion: existingOpen.version,
        totalVnd,
        idempotencyKey,
      });
      orderId = updated.id;
      orderVersion = updated.version;

      await trx
        .deleteFrom('order_lines')
        .where('order_id', '=', orderId)
        .execute();
    } else {
      const inserted = await trx
        .insertInto('orders')
        .values({
          tenant_id: input.tenantId,
          conversation_id: conv.id,
          customer_id: conv.customer_id,
          status: targetStatus,
          total_vnd: totalVnd,
          idempotency_key: idempotencyKey,
          version: 1,
        })
        .returning(['id', 'version'])
        .executeTakeFirstOrThrow();
      orderId = inserted.id;
      orderVersion = inserted.version;
    }

    for (const line of pipelineResult.lines) {
      await trx
        .insertInto('order_lines')
        .values({
          tenant_id: input.tenantId,
          order_id: orderId,
          line_no: line.lineNo,
          raw_text: line.rawText,
          product_query: line.productQuery,
          product_unit_id: line.productUnitId,
          qty: line.qty,
          unit_price_vnd: line.unitPriceVnd,
          match_status: line.decision,
          match_score: line.score,
          candidates: JSON.stringify(
            line.topChoices.map((c) => ({
              productId: c.productId,
              sku: c.sku,
              name: c.name,
              score: c.wordSimilarity,
            })),
          ),
        })
        .execute();
    }

    const replyText =
      pipelineResult.outcome === 'draft_ready'
        ? formatDraftReply(pipelineResult.lines, totalVnd, orderVersion)
        : formatAskReply(pipelineResult.lines);

    await trx
      .insertInto('messages')
      .values({
        tenant_id: input.tenantId,
        conversation_id: conv.id,
        channel: 'system',
        channel_message_id: `bot-reply:${conv.id}:${snapshot.upto}`,
        direction: 'outbound',
        text: replyText,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'channel', 'channel_message_id']).doNothing(),
      )
      .execute();

    await trx
      .updateTable('conversations')
      .set({
        state: targetStatus,
        last_processed_seq: snapshot.upto,
        updated_at: new Date(),
      })
      .where('id', '=', conv.id)
      .execute();

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: orderId,
        actor: 'agent',
        type:
          targetStatus === 'awaiting_customer'
            ? 'order.draft_proposed'
            : 'order.clarification_asked',
        payload: { version: orderVersion, totalVnd, upto: snapshot.upto },
      })
      .execute();

    return {
      status: 'processed',
      orderId,
      orderVersion,
    };
  });
}

export async function handleProcessTurnDeadLetter(
  tenantDb: TenantDb,
  input: { tenantId: string; conversationId: string; reason?: string },
): Promise<void> {
  await tenantDb.withTenant(input.tenantId, async (trx) => {
    await trx
      .updateTable('conversations')
      .set({
        bot_paused: true,
        state: 'handoff_sales',
        updated_at: new Date(),
      })
      .where('id', '=', input.conversationId)
      .execute();

    await trx
      .insertInto('messages')
      .values({
        tenant_id: input.tenantId,
        conversation_id: input.conversationId,
        channel: 'system',
        channel_message_id: `bot-dlq:${input.conversationId}:${randomUUID()}`,
        direction: 'outbound',
        text: 'Dạ hệ thống đang bận, em đã chuyển tin nhắn cho nhân viên sale hỗ trợ anh/chị trực tiếp ạ.',
      })
      .execute();

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: null,
        actor: 'system',
        type: 'conversation.dlq_handoff',
        payload: {
          conversationId: input.conversationId,
          reason: input.reason ?? 'retries_exhausted',
        },
      })
      .execute();
  });
}

export async function customerConfirmOrder(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    orderId: string;
    expectedVersion: number;
    customerId: string;
    idempotencyKey?: string;
  },
): Promise<{ id: string; status: string; version: number; totalVnd: number }> {
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const scope = `customer_confirm:${input.customerId}`;
    const requestHash = input.idempotencyKey
      ? createHash('sha256')
          .update(
            JSON.stringify({
              orderId: input.orderId,
              expectedVersion: input.expectedVersion,
            }),
          )
          .digest('hex')
      : null;

    if (input.idempotencyKey && requestHash) {
      const insertedKey = await trx
        .insertInto('idempotency_keys')
        .values({
          tenant_id: input.tenantId,
          scope,
          key: input.idempotencyKey,
          request_hash: requestHash,
          status_code: null,
          response_body: null,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'scope', 'key']).doNothing(),
        )
        .returning(['key'])
        .executeTakeFirst();

      if (!insertedKey) {
        const existingKey = await trx
          .selectFrom('idempotency_keys')
          .select(['request_hash', 'response_body'])
          .where('scope', '=', scope)
          .where('key', '=', input.idempotencyKey)
          .executeTakeFirstOrThrow();

        if (existingKey.request_hash !== requestHash) {
          throw new IdempotencyKeyMismatchError(
            'Idempotency-Key reused with different order or version',
          );
        }
        return existingKey.response_body as {
          id: string;
          status: string;
          version: number;
          totalVnd: number;
        };
      }
    }

    const existing = await trx
      .selectFrom('orders')
      .select(['id', 'customer_id'])
      .where('id', '=', input.orderId)
      .executeTakeFirst();
    if (!existing || existing.customer_id !== input.customerId) {
      throw new OrderNotFoundError(`Order ${input.orderId} not found`);
    }

    const updated = await transitionOrderStatus(trx, {
      orderId: input.orderId,
      from: 'awaiting_customer',
      to: 'awaiting_review',
      expectedVersion: input.expectedVersion,
    });

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: updated.id,
        actor: 'customer',
        type: 'order.customer_confirmed',
        payload: { version: updated.version, totalVnd: updated.total_vnd },
      })
      .execute();

    const response = {
      id: updated.id,
      status: updated.status,
      version: updated.version,
      totalVnd: updated.total_vnd,
    };

    if (input.idempotencyKey) {
      await trx
        .updateTable('idempotency_keys')
        .set({
          status_code: 200,
          response_body: response,
        })
        .where('scope', '=', scope)
        .where('key', '=', input.idempotencyKey)
        .execute();
    }

    return response;
  });
}

export async function setConversationBotPaused(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    conversationId: string;
    paused: boolean;
    actor: string;
  },
): Promise<void> {
  await tenantDb.withTenant(input.tenantId, async (trx) => {
    const updated = await trx
      .updateTable('conversations')
      .set({
        bot_paused: input.paused,
        updated_at: new Date(),
      })
      .where('id', '=', input.conversationId)
      .returning(['id'])
      .executeTakeFirst();

    if (!updated) {
      throw new ConversationNotFoundError(
        `Conversation ${input.conversationId} not found`,
      );
    }

    // Advance seq watermark on release so messages handled by sales during takeover are not re-ordered by bot
    if (!input.paused) {
      await advanceConversationLastProcessedSeq(trx, input.conversationId);
    }

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: null,
        actor: input.actor,
        type: input.paused ? 'conversation.takeover' : 'conversation.release',
        payload: {
          conversationId: input.conversationId,
          botPaused: input.paused,
        },
      })
      .execute();
  });
}

// Staff handled what came in while AI was off, so the bot must not order it again.
// Orders in review keep their marker: it drives the unread count in the review queue.
export async function skipMessagesFromAiOffPeriod(
  trx: Transaction<Database>,
): Promise<void> {
  await sql`
    UPDATE conversations c
    SET last_processed_seq = m.max_seq, updated_at = now()
    FROM (
      SELECT conversation_id, MAX(seq) AS max_seq
      FROM messages
      WHERE direction = 'inbound'
      GROUP BY conversation_id
    ) m
    WHERE m.conversation_id = c.id
      AND m.max_seq > c.last_processed_seq
      AND NOT EXISTS (
        SELECT 1 FROM orders o
        WHERE o.conversation_id = c.id AND o.status = 'awaiting_review'
      )
  `.execute(trx);
}

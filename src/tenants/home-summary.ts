import { sql } from 'kysely';
import type { TenantDb } from '../db/tenant-db.js';

export type StaffRole = 'sales' | 'warehouse' | 'accountant' | 'admin';

export async function listConversations(
  tenantDb: TenantDb,
  input: { tenantId: string; limit: number; offset: number },
) {
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const rows = await trx
      .selectFrom('conversations')
      .innerJoin('customers', 'customers.id', 'conversations.customer_id')
      .select([
        'conversations.id',
        'conversations.customer_id as customerId',
        'customers.name as customerName',
        'customers.tier as customerTier',
        'conversations.state',
        'conversations.bot_paused as botPaused',
        'conversations.last_processed_seq as lastProcessedSeq',
        'conversations.updated_at as updatedAt',
      ])
      .orderBy('conversations.updated_at', 'desc')
      .orderBy('conversations.id', 'desc')
      .limit(input.limit)
      .offset(input.offset)
      .execute();

    if (rows.length === 0) return [];

    const convIds = rows.map((r) => r.id);
    const lastMsgs = await sql<{
      conversation_id: string;
      text: string;
      direction: string;
      channel: string;
      created_at: Date;
    }>`
      SELECT DISTINCT ON (conversation_id)
        conversation_id, text, direction, channel, created_at
      FROM messages
      WHERE conversation_id = ANY(${convIds}::uuid[])
      ORDER BY conversation_id, seq DESC
    `.execute(trx);

    const lastByConv = new Map(
      lastMsgs.rows.map((m) => [
        m.conversation_id,
        {
          text: m.text,
          direction: m.direction,
          channel: m.channel,
          createdAt: m.created_at.toISOString(),
        },
      ]),
    );

    return rows.map((r) => ({
      ...r,
      updatedAt: r.updatedAt.toISOString(),
      lastMessage: lastByConv.get(r.id) ?? null,
    }));
  });
}

export async function getRoleHomeSummary(
  tenantDb: TenantDb,
  input: { tenantId: string; role: StaffRole; demoMode: boolean },
) {
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    if (input.role === 'sales') {
      const res = await sql<{
        awaiting_review: number;
        confirmed: number;
        open_convs: number;
      }>`
        SELECT
          (SELECT COUNT(*)::bigint FROM orders WHERE status = 'awaiting_review') AS awaiting_review,
          (SELECT COUNT(*)::bigint FROM orders WHERE status = 'confirmed') AS confirmed,
          (SELECT COUNT(*)::bigint FROM conversations WHERE state <> 'closed') AS open_convs
      `.execute(trx);
      const row = res.rows[0]!;
      return {
        role: 'sales' as const,
        demoMode: input.demoMode,
        metrics: {
          awaitingReviewOrders: row.awaiting_review,
          openConversations: row.open_convs,
          confirmedOrders: row.confirmed,
        },
      };
    }

    if (input.role === 'warehouse') {
      const vnDate = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());

      const defaultWh = await trx
        .selectFrom('warehouses')
        .select(['id'])
        .where('is_default', '=', true)
        .limit(1)
        .executeTakeFirst();

      const res = await sql<{
        confirmed: number;
        shipping: number;
        pending_counts: number;
        unchecked_today: number;
      }>`
        SELECT
          (SELECT COUNT(*)::bigint FROM orders WHERE status = 'confirmed') AS confirmed,
          (SELECT COUNT(*)::bigint FROM orders WHERE status = 'shipping') AS shipping,
          (SELECT COUNT(*)::bigint FROM stock_counts WHERE status = 'pending') AS pending_counts,
          (
            SELECT COUNT(*)::bigint
            FROM products p
            WHERE p.active = true
              AND NOT EXISTS (
                SELECT 1 FROM stock_counts sc
                WHERE sc.product_id = p.id
                  AND (${defaultWh?.id ?? null}::uuid IS NULL OR sc.warehouse_id = ${defaultWh?.id ?? null}::uuid)
                  AND sc.status <> 'voided'
                  AND sc.counted_at >= (${vnDate}::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
                  AND sc.counted_at < ((${vnDate}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
              )
          ) AS unchecked_today
      `.execute(trx);
      const row = res.rows[0]!;
      return {
        role: 'warehouse' as const,
        demoMode: input.demoMode,
        metrics: {
          confirmedOrders: row.confirmed,
          shippingOrders: row.shipping,
          pendingStockCounts: row.pending_counts,
          uncheckedToday: row.unchecked_today,
        },
      };
    }

    if (input.role === 'accountant') {
      const res = await sql<{
        total_debt_vnd: number;
        customers_with_debt: number;
        customers_near_limit: number;
      }>`
        WITH balances AS (
          SELECT
            c.id,
            c.credit_limit_vnd,
            COALESCE(SUM(l.amount_vnd), 0)::bigint AS balance_vnd
          FROM customers c
          LEFT JOIN customer_ledger l
            ON l.tenant_id = c.tenant_id AND l.customer_id = c.id
          GROUP BY c.id, c.credit_limit_vnd
        )
        SELECT
          COALESCE(SUM(balance_vnd), 0)::bigint AS total_debt_vnd,
          COUNT(*) FILTER (WHERE balance_vnd > 0)::bigint AS customers_with_debt,
          COUNT(*) FILTER (
            WHERE credit_limit_vnd IS NOT NULL
              AND balance_vnd * 10 >= credit_limit_vnd * 8
              AND balance_vnd > 0
          )::bigint AS customers_near_limit
        FROM balances
      `.execute(trx);
      const row = res.rows[0]!;
      return {
        role: 'accountant' as const,
        demoMode: input.demoMode,
        metrics: {
          totalDebtVnd: row.total_debt_vnd,
          customersWithDebt: row.customers_with_debt,
          customersNearLimit: row.customers_near_limit,
        },
      };
    }

    // admin
    const tenant = await trx
      .selectFrom('tenants')
      .select(['settings'])
      .where('id', '=', input.tenantId)
      .executeTakeFirstOrThrow();

    const res = await sql<{
      awaiting_review: number;
      pending_counts: number;
      active_staff: number;
      total_debt_vnd: number;
    }>`
      SELECT
        (SELECT COUNT(*)::bigint FROM orders WHERE status = 'awaiting_review') AS awaiting_review,
        (SELECT COUNT(*)::bigint FROM stock_counts WHERE status = 'pending') AS pending_counts,
        (SELECT COUNT(*)::bigint FROM users WHERE active = true) AS active_staff,
        (SELECT COALESCE(SUM(amount_vnd), 0)::bigint FROM customer_ledger) AS total_debt_vnd
    `.execute(trx);
    const row = res.rows[0]!;
    return {
      role: 'admin' as const,
      demoMode: input.demoMode,
      metrics: {
        awaitingReviewOrders: row.awaiting_review,
        pendingStockCounts: row.pending_counts,
        activeStaff: row.active_staff,
        totalDebtVnd: row.total_debt_vnd,
        aiEnabled: tenant.settings['ai_enabled'] !== false,
      },
    };
  });
}

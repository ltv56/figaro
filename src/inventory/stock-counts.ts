import { createHash } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import { AuthError } from '../api/auth.js';
import type { TenantDb } from '../db/tenant-db.js';
import type { Database } from '../db/types.js';
import { IdempotencyKeyMismatchError } from '../orders/approve.js';
import { InvalidOrderEditError } from '../orders/sales-actions.js';
import { OrderConflictError } from '../orders/state-machine.js';

export class StockCountNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StockCountNotFoundError';
  }
}

export class StockCountConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StockCountConflictError';
  }
}

export interface ReservingOrderInfo {
  orderId: string;
  orderStatus: string;
  reservedQty: number;
}

export class StockCountBelowReservedError extends Error {
  constructor(
    message: string,
    public readonly details: {
      productId: string;
      warehouseId: string;
      currentOnHand: number;
      reserved: number;
      delta: number;
      reservingOrders: ReservingOrderInfo[];
    },
  ) {
    super(message);
    this.name = 'StockCountBelowReservedError';
  }
}

export interface StockCountRecord {
  id: string;
  productId: string;
  warehouseId: string;
  bookQty: number;
  countedQty: number;
  delta: number;
  status: 'matched' | 'pending' | 'voided' | 'posted';
  cause: string | null;
  countedBy: string;
  countedAt: string;
  resolvedBy: string | null;
  resolvedAt: string | null;
  movementId: string | null;
  question: string | null;
}

export interface StockCountWriteResult extends StockCountRecord {
  replayed: boolean;
}

export interface MovementSinceCount {
  id: string;
  qty: number;
  type: string;
  orderId: string | null;
  reason: string | null;
  actor: string;
  createdAt: string;
}

export interface DailyStockCountsResult {
  date: string;
  warehouseId: string;
  summary: {
    matched: number;
    discrepant: number;
    unchecked: number;
  };
  counts: Array<
    StockCountRecord & {
      sku: string;
      productName: string;
      movementsSinceCount: MovementSinceCount[];
    }
  >;
  unchecked: Array<{
    productId: string;
    sku: string;
    name: string;
    onHand: number;
    reserved: number;
  }>;
}

const VN_TZ = 'Asia/Ho_Chi_Minh';
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function formatVnDate(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function parseVnDate(input?: string): string {
  if (!input) return formatVnDate(new Date());
  const match = DATE_RE.exec(input.trim());
  if (!match) {
    throw new InvalidOrderEditError('date must be in YYYY-MM-DD format');
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d
  ) {
    throw new InvalidOrderEditError(`Invalid calendar date: ${input}`);
  }
  return input.trim();
}

export function buildDiscrepancyQuestion(input: {
  countedAt: Date;
  productName: string;
  sku: string;
  bookQty: number;
  countedQty: number;
  delta: number;
}): string | null {
  if (input.delta === 0) return null;
  const dateVn = formatVnDate(input.countedAt);
  const signedDelta = input.delta > 0 ? `+${input.delta}` : String(input.delta);
  const checkHint =
    input.delta < 0
      ? 'còn đơn xuất kho chưa bấm xuất hoặc hàng hỏng/mất chưa ghi nhận không?'
      : 'còn phiếu nhập kho hoặc đơn trả hàng chưa ghi sổ không?';
  return `Ngày ${dateVn}, sản phẩm "${input.productName}" (${input.sku}): sổ ghi ${input.bookQty}, kiểm đếm ${input.countedQty} (lệch ${signedDelta}). Kiểm tra trước: ${checkHint}`;
}

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Error && (err as Error & { code?: unknown }).code === '23505'
  );
}

async function resolveWarehouseId(
  trx: Transaction<Database>,
  warehouseId?: string,
): Promise<string> {
  if (warehouseId) {
    const wh = await trx
      .selectFrom('warehouses')
      .select(['id'])
      .where('id', '=', warehouseId)
      .executeTakeFirst();
    if (!wh) {
      throw new InvalidOrderEditError(`Warehouse ${warehouseId} not found`);
    }
    return wh.id;
  }
  const defaultWh = await trx
    .selectFrom('warehouses')
    .select(['id'])
    .where('is_default', '=', true)
    .limit(1)
    .executeTakeFirst();
  if (!defaultWh) {
    throw new OrderConflictError('No default warehouse configured for tenant');
  }
  return defaultWh.id;
}

export async function recordStockCount(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    productId: string;
    warehouseId?: string;
    countedQty: number;
    idempotencyKey: string;
    actor: string;
  },
): Promise<StockCountWriteResult> {
  if (!Number.isInteger(input.countedQty) || input.countedQty < 0) {
    throw new InvalidOrderEditError(
      'countedQty must be a non-negative integer',
    );
  }

  const scope = `stock_count_create:${input.actor}`;
  const requestHash = hashPayload({
    productId: input.productId,
    warehouseId: input.warehouseId ?? null,
    countedQty: input.countedQty,
  });

  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const claimed = await trx
      .insertInto('idempotency_keys')
      .values({
        tenant_id: input.tenantId,
        scope,
        key: input.idempotencyKey,
        request_hash: requestHash,
        status_code: null,
        response_body: null,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'scope', 'key']).doNothing())
      .returning(['key'])
      .executeTakeFirst();

    if (!claimed) {
      const existing = await trx
        .selectFrom('idempotency_keys')
        .select(['request_hash', 'response_body'])
        .where('scope', '=', scope)
        .where('key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow();
      if (existing.request_hash !== requestHash) {
        throw new IdempotencyKeyMismatchError(
          `Idempotency-Key "${input.idempotencyKey}" already used with a different request payload`,
        );
      }
      return {
        ...(existing.response_body as unknown as StockCountRecord),
        replayed: true,
      };
    }

    const warehouseId = await resolveWarehouseId(trx, input.warehouseId);

    const product = await trx
      .selectFrom('products')
      .select(['id', 'sku', 'name'])
      .where('id', '=', input.productId)
      .executeTakeFirst();
    if (!product) {
      throw new InvalidOrderEditError(`Product ${input.productId} not found`);
    }

    const openPending = await trx
      .selectFrom('stock_counts')
      .select(['id'])
      .where('product_id', '=', input.productId)
      .where('warehouse_id', '=', warehouseId)
      .where('status', '=', 'pending')
      .limit(1)
      .executeTakeFirst();
    if (openPending) {
      throw new StockCountConflictError(
        `A pending stock count already exists for product ${input.productId} in warehouse ${warehouseId}`,
      );
    }

    const inv = await trx
      .selectFrom('inventory')
      .select(['on_hand'])
      .where('product_id', '=', input.productId)
      .where('warehouse_id', '=', warehouseId)
      .executeTakeFirst();

    const bookQty = inv?.on_hand ?? 0;
    const delta = input.countedQty - bookQty;
    const status: 'matched' | 'pending' = delta === 0 ? 'matched' : 'pending';

    let inserted: {
      id: string;
      counted_at: Date;
    };
    try {
      inserted = await trx
        .insertInto('stock_counts')
        .values({
          tenant_id: input.tenantId,
          product_id: input.productId,
          warehouse_id: warehouseId,
          book_qty: bookQty,
          counted_qty: input.countedQty,
          delta,
          status,
          cause: null,
          counted_by: input.actor,
          resolved_by: null,
          resolved_at: null,
          movement_id: null,
        })
        .returning(['id', 'counted_at'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new StockCountConflictError(
          `A pending stock count already exists for product ${input.productId} in warehouse ${warehouseId}`,
        );
      }
      throw err;
    }

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: null,
        actor: input.actor,
        type: 'stock_count.recorded',
        payload: {
          countId: inserted.id,
          productId: input.productId,
          warehouseId,
          bookQty,
          countedQty: input.countedQty,
          delta,
          status,
        },
      })
      .execute();

    const record: StockCountRecord = {
      id: inserted.id,
      productId: input.productId,
      warehouseId,
      bookQty,
      countedQty: input.countedQty,
      delta,
      status,
      cause: null,
      countedBy: input.actor,
      countedAt: inserted.counted_at.toISOString(),
      resolvedBy: null,
      resolvedAt: null,
      movementId: null,
      question: buildDiscrepancyQuestion({
        countedAt: inserted.counted_at,
        productName: product.name,
        sku: product.sku,
        bookQty,
        countedQty: input.countedQty,
        delta,
      }),
    };

    await trx
      .updateTable('idempotency_keys')
      .set({
        status_code: 201,
        response_body: record as unknown as Record<string, unknown>,
      })
      .where('scope', '=', scope)
      .where('key', '=', input.idempotencyKey)
      .execute();

    return { ...record, replayed: false };
  });
}

export async function voidStockCount(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    countId: string;
    cause: string;
    actor: string;
  },
): Promise<StockCountRecord> {
  const cleanCause = input.cause.trim();
  if (cleanCause.length === 0) {
    throw new InvalidOrderEditError('Void cause is required');
  }

  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const locked = await sql<{
      id: string;
      product_id: string;
      warehouse_id: string;
      book_qty: number;
      counted_qty: number;
      delta: number;
      status: string;
      counted_by: string;
      counted_at: Date;
    }>`
      SELECT id, product_id, warehouse_id, book_qty, counted_qty, delta, status, counted_by, counted_at
      FROM stock_counts
      WHERE id = ${input.countId}::uuid
      FOR UPDATE
    `.execute(trx);

    const row = locked.rows[0];
    if (!row) {
      throw new StockCountNotFoundError(
        `Stock count ${input.countId} not found`,
      );
    }
    if (row.status !== 'pending') {
      throw new StockCountConflictError(
        `Stock count ${input.countId} is ${row.status}, only pending counts can be voided`,
      );
    }

    const updated = await trx
      .updateTable('stock_counts')
      .set({
        status: 'voided',
        cause: cleanCause,
        resolved_by: input.actor,
        resolved_at: new Date(),
      })
      .where('id', '=', row.id)
      .returning(['resolved_at'])
      .executeTakeFirstOrThrow();

    const product = await trx
      .selectFrom('products')
      .select(['sku', 'name'])
      .where('id', '=', row.product_id)
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: null,
        actor: input.actor,
        type: 'stock_count.voided',
        payload: {
          countId: row.id,
          productId: row.product_id,
          warehouseId: row.warehouse_id,
          delta: row.delta,
          cause: cleanCause,
        },
      })
      .execute();

    return {
      id: row.id,
      productId: row.product_id,
      warehouseId: row.warehouse_id,
      bookQty: row.book_qty,
      countedQty: row.counted_qty,
      delta: row.delta,
      status: 'voided',
      cause: cleanCause,
      countedBy: row.counted_by,
      countedAt: row.counted_at.toISOString(),
      resolvedBy: input.actor,
      resolvedAt: updated.resolved_at?.toISOString() ?? null,
      movementId: null,
      question: buildDiscrepancyQuestion({
        countedAt: row.counted_at,
        productName: product.name,
        sku: product.sku,
        bookQty: row.book_qty,
        countedQty: row.counted_qty,
        delta: row.delta,
      }),
    };
  });
}

export async function approveStockCount(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    countId: string;
    cause?: string;
    idempotencyKey: string;
    actor: string;
  },
): Promise<StockCountWriteResult> {
  const cleanCause = input.cause?.trim() || null;
  const scope = `stock_count_approve:${input.actor}`;
  const requestHash = hashPayload({
    countId: input.countId,
    cause: cleanCause,
  });

  // Lock order: idempotency_keys -> stock_counts -> inventory
  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const claimed = await trx
      .insertInto('idempotency_keys')
      .values({
        tenant_id: input.tenantId,
        scope,
        key: input.idempotencyKey,
        request_hash: requestHash,
        status_code: null,
        response_body: null,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'scope', 'key']).doNothing())
      .returning(['key'])
      .executeTakeFirst();

    if (!claimed) {
      const existing = await trx
        .selectFrom('idempotency_keys')
        .select(['request_hash', 'response_body'])
        .where('scope', '=', scope)
        .where('key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow();
      if (existing.request_hash !== requestHash) {
        throw new IdempotencyKeyMismatchError(
          `Idempotency-Key "${input.idempotencyKey}" already used with a different request payload`,
        );
      }
      return {
        ...(existing.response_body as unknown as StockCountRecord),
        replayed: true,
      };
    }

    const locked = await sql<{
      id: string;
      product_id: string;
      warehouse_id: string;
      book_qty: number;
      counted_qty: number;
      delta: number;
      status: string;
      cause: string | null;
      counted_by: string;
      counted_at: Date;
    }>`
      SELECT id, product_id, warehouse_id, book_qty, counted_qty, delta, status, cause, counted_by, counted_at
      FROM stock_counts
      WHERE id = ${input.countId}::uuid
      FOR UPDATE
    `.execute(trx);

    const row = locked.rows[0];
    if (!row) {
      throw new StockCountNotFoundError(
        `Stock count ${input.countId} not found`,
      );
    }
    if (row.status !== 'pending') {
      throw new StockCountConflictError(
        `Stock count ${input.countId} is ${row.status}, only pending counts can be approved`,
      );
    }
    if (row.counted_by === input.actor) {
      throw new AuthError(403, 'Counter cannot approve their own stock count');
    }

    // Add delta (never overwrite on_hand) so movements after the count are preserved
    let invRow: { on_hand: number; reserved: number };
    if (row.delta > 0) {
      const inv = await sql<{ on_hand: number; reserved: number }>`
        INSERT INTO inventory (tenant_id, product_id, warehouse_id, on_hand, reserved)
        VALUES (${input.tenantId}::uuid, ${row.product_id}::uuid, ${row.warehouse_id}::uuid, ${row.delta}, 0)
        ON CONFLICT (tenant_id, product_id, warehouse_id)
        DO UPDATE SET on_hand = inventory.on_hand + ${row.delta}
        RETURNING on_hand, reserved
      `.execute(trx);
      invRow = inv.rows[0]!;
    } else {
      const updatedInv = await sql<{ on_hand: number; reserved: number }>`
        UPDATE inventory
        SET on_hand = on_hand + ${row.delta}
        WHERE product_id = ${row.product_id}::uuid
          AND warehouse_id = ${row.warehouse_id}::uuid
          AND on_hand + ${row.delta} >= reserved
        RETURNING on_hand, reserved
      `.execute(trx);

      if (updatedInv.rows.length === 0) {
        const currentInv = await trx
          .selectFrom('inventory')
          .select(['on_hand', 'reserved'])
          .where('product_id', '=', row.product_id)
          .where('warehouse_id', '=', row.warehouse_id)
          .executeTakeFirst();
        const reservingRows = await trx
          .selectFrom('stock_reservations')
          .innerJoin('orders', 'orders.id', 'stock_reservations.order_id')
          .select([
            'stock_reservations.order_id as orderId',
            'orders.status as orderStatus',
            'stock_reservations.qty as reservedQty',
          ])
          .where('stock_reservations.product_id', '=', row.product_id)
          .where('stock_reservations.warehouse_id', '=', row.warehouse_id)
          .where('stock_reservations.released_at', 'is', null)
          .orderBy('orders.created_at', 'asc')
          .execute();

        throw new StockCountBelowReservedError(
          `Approving stock count ${row.id} (delta ${row.delta}) would drop on_hand below reserved stock`,
          {
            productId: row.product_id,
            warehouseId: row.warehouse_id,
            currentOnHand: currentInv?.on_hand ?? 0,
            reserved: currentInv?.reserved ?? 0,
            delta: row.delta,
            reservingOrders: reservingRows,
          },
        );
      }
      invRow = updatedInv.rows[0]!;
    }

    const movement = await trx
      .insertInto('stock_movements')
      .values({
        tenant_id: input.tenantId,
        product_id: row.product_id,
        warehouse_id: row.warehouse_id,
        qty: row.delta,
        type: 'adjust',
        order_id: null,
        reason: cleanCause ?? `stock_count:${row.id}`,
        actor: input.actor,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    const finalCause = cleanCause ?? row.cause;
    const resolved = await trx
      .updateTable('stock_counts')
      .set({
        status: 'posted',
        cause: finalCause,
        resolved_by: input.actor,
        resolved_at: new Date(),
        movement_id: movement.id,
      })
      .where('id', '=', row.id)
      .returning(['resolved_at'])
      .executeTakeFirstOrThrow();

    const product = await trx
      .selectFrom('products')
      .select(['sku', 'name'])
      .where('id', '=', row.product_id)
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: input.tenantId,
        order_id: null,
        actor: input.actor,
        type: 'stock_count.approved',
        payload: {
          countId: row.id,
          movementId: movement.id,
          productId: row.product_id,
          warehouseId: row.warehouse_id,
          delta: row.delta,
          onHand: invRow.on_hand,
          reserved: invRow.reserved,
          cause: finalCause,
        },
      })
      .execute();

    const record: StockCountRecord = {
      id: row.id,
      productId: row.product_id,
      warehouseId: row.warehouse_id,
      bookQty: row.book_qty,
      countedQty: row.counted_qty,
      delta: row.delta,
      status: 'posted',
      cause: finalCause,
      countedBy: row.counted_by,
      countedAt: row.counted_at.toISOString(),
      resolvedBy: input.actor,
      resolvedAt: resolved.resolved_at?.toISOString() ?? null,
      movementId: movement.id,
      question: buildDiscrepancyQuestion({
        countedAt: row.counted_at,
        productName: product.name,
        sku: product.sku,
        bookQty: row.book_qty,
        countedQty: row.counted_qty,
        delta: row.delta,
      }),
    };

    await trx
      .updateTable('idempotency_keys')
      .set({
        status_code: 200,
        response_body: record as unknown as Record<string, unknown>,
      })
      .where('scope', '=', scope)
      .where('key', '=', input.idempotencyKey)
      .execute();

    return { ...record, replayed: false };
  });
}

export async function listDailyStockCounts(
  tenantDb: TenantDb,
  input: {
    tenantId: string;
    date?: string;
    warehouseId?: string;
  },
): Promise<DailyStockCountsResult> {
  const dateVn = parseVnDate(input.date);

  return tenantDb.withTenant(input.tenantId, async (trx) => {
    const warehouseId = await resolveWarehouseId(trx, input.warehouseId);

    const activeProducts = await trx
      .selectFrom('products')
      .leftJoin('inventory', (join) =>
        join
          .onRef('inventory.product_id', '=', 'products.id')
          .on('inventory.warehouse_id', '=', warehouseId),
      )
      .select([
        'products.id as productId',
        'products.sku',
        'products.name',
        'inventory.on_hand as onHand',
        'inventory.reserved',
      ])
      .where('products.active', '=', true)
      .orderBy('products.name', 'asc')
      .execute();

    const dayCounts = await sql<{
      id: string;
      product_id: string;
      warehouse_id: string;
      sku: string;
      product_name: string;
      book_qty: number;
      counted_qty: number;
      delta: number;
      status: 'matched' | 'pending' | 'voided' | 'posted';
      cause: string | null;
      counted_by: string;
      counted_at: Date;
      resolved_by: string | null;
      resolved_at: Date | null;
      movement_id: string | null;
      in_day: boolean;
    }>`
      SELECT
        sc.id,
        sc.product_id,
        sc.warehouse_id,
        p.sku,
        p.name AS product_name,
        sc.book_qty,
        sc.counted_qty,
        sc.delta,
        sc.status,
        sc.cause,
        sc.counted_by,
        sc.counted_at,
        sc.resolved_by,
        sc.resolved_at,
        sc.movement_id,
        sc.counted_at >= (${dateVn}::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') AS in_day
      FROM stock_counts sc
      JOIN products p ON p.id = sc.product_id
      WHERE sc.warehouse_id = ${warehouseId}::uuid
        -- an open discrepancy stays listed until someone resolves it
        AND (
          sc.status = 'pending'
          OR sc.counted_at >= (${dateVn}::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        )
        AND sc.counted_at < ((${dateVn}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
      ORDER BY sc.counted_at DESC
    `.execute(trx);

    const discrepantRows = dayCounts.rows.filter((r) => r.delta !== 0);
    const movementsByProduct = new Map<
      string,
      Array<{
        id: string;
        qty: number;
        type: string;
        order_id: string | null;
        reason: string | null;
        actor: string;
        created_at: Date;
      }>
    >();

    if (discrepantRows.length > 0) {
      const productIds = [...new Set(discrepantRows.map((r) => r.product_id))];
      let earliest = discrepantRows[0]!.counted_at;
      for (const r of discrepantRows) {
        if (r.counted_at < earliest) earliest = r.counted_at;
      }

      const movRows = await trx
        .selectFrom('stock_movements')
        .select([
          'id',
          'product_id',
          'qty',
          'type',
          'order_id',
          'reason',
          'actor',
          'created_at',
        ])
        .where('warehouse_id', '=', warehouseId)
        .where('product_id', 'in', productIds)
        .where('created_at', '>', earliest)
        .orderBy('created_at', 'asc')
        .execute();

      for (const m of movRows) {
        const list = movementsByProduct.get(m.product_id) ?? [];
        list.push(m);
        movementsByProduct.set(m.product_id, list);
      }
    }

    const counts = dayCounts.rows.map((r) => {
      const allMovs =
        r.delta !== 0 ? (movementsByProduct.get(r.product_id) ?? []) : [];
      const movementsSinceCount: MovementSinceCount[] = allMovs
        .filter((m) => m.created_at > r.counted_at && m.id !== r.movement_id)
        .map((m) => ({
          id: m.id,
          qty: m.qty,
          type: m.type,
          orderId: m.order_id,
          reason: m.reason,
          actor: m.actor,
          createdAt: m.created_at.toISOString(),
        }));

      return {
        id: r.id,
        productId: r.product_id,
        warehouseId: r.warehouse_id,
        sku: r.sku,
        productName: r.product_name,
        bookQty: r.book_qty,
        countedQty: r.counted_qty,
        delta: r.delta,
        status: r.status,
        cause: r.cause,
        countedBy: r.counted_by,
        countedAt: r.counted_at.toISOString(),
        resolvedBy: r.resolved_by,
        resolvedAt: r.resolved_at?.toISOString() ?? null,
        movementId: r.movement_id,
        question: buildDiscrepancyQuestion({
          countedAt: r.counted_at,
          productName: r.product_name,
          sku: r.sku,
          bookQty: r.book_qty,
          countedQty: r.counted_qty,
          delta: r.delta,
        }),
        movementsSinceCount,
      };
    });

    // Latest non-voided count on this date determines the product's daily status
    const latestActiveStatusByProduct = new Map<
      string,
      'matched' | 'pending' | 'posted'
    >();
    for (const r of dayCounts.rows) {
      if (!r.in_day || r.status === 'voided') continue;
      if (!latestActiveStatusByProduct.has(r.product_id)) {
        latestActiveStatusByProduct.set(r.product_id, r.status);
      }
    }

    let matched = 0;
    let discrepant = 0;
    const unchecked: DailyStockCountsResult['unchecked'] = [];
    for (const p of activeProducts) {
      const st = latestActiveStatusByProduct.get(p.productId);
      if (!st) {
        unchecked.push({
          productId: p.productId,
          sku: p.sku,
          name: p.name,
          onHand: p.onHand ?? 0,
          reserved: p.reserved ?? 0,
        });
      } else if (st === 'matched') {
        matched += 1;
      } else {
        discrepant += 1;
      }
    }

    return {
      date: dateVn,
      warehouseId,
      summary: {
        matched,
        discrepant,
        unchecked: unchecked.length,
      },
      counts,
      unchecked,
    };
  });
}

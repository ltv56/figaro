import { sql, type Transaction } from 'kysely';
import type { Database } from '../db/types.js';

export type OrderStatus =
  | 'draft'
  | 'asking'
  | 'awaiting_customer'
  | 'awaiting_review'
  | 'confirmed'
  | 'shipping'
  | 'delivered'
  | 'returned'
  | 'rejected'
  | 'cancelled';

export class OrderNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = 'OrderNotFoundError';
  }
}

export class OrderConflictError extends Error {
  public readonly statusCode = 409;
  constructor(
    message: string,
    public readonly latestOrder?: {
      id: string;
      status: string;
      version: number;
      totalVnd: number;
    },
  ) {
    super(message);
    this.name = 'OrderConflictError';
  }
}

export const ALLOWED_ORDER_TRANSITIONS: Record<
  OrderStatus,
  readonly OrderStatus[]
> = {
  draft: ['asking', 'awaiting_customer', 'cancelled'],
  asking: ['asking', 'awaiting_customer', 'cancelled'],
  awaiting_customer: [
    'asking',
    'awaiting_customer',
    'awaiting_review',
    'cancelled',
  ],
  awaiting_review: [
    'awaiting_customer',
    'awaiting_review',
    'confirmed',
    'rejected',
    'cancelled',
  ],
  confirmed: ['shipping', 'cancelled'],
  shipping: ['delivered', 'returned'],
  delivered: [],
  returned: [],
  rejected: [],
  cancelled: [],
};

export function isAllowedTransition(
  from: OrderStatus,
  to: OrderStatus,
): boolean {
  return ALLOWED_ORDER_TRANSITIONS[from].includes(to);
}

export async function transitionOrderStatus(
  trx: Transaction<Database>,
  input: {
    orderId: string;
    from: OrderStatus;
    to: OrderStatus;
    expectedVersion?: number;
    totalVnd?: number;
    idempotencyKey?: string;
  },
): Promise<{
  id: string;
  conversation_id: string | null;
  customer_id: string;
  status: string;
  version: number;
  total_vnd: number;
}> {
  if (!isAllowedTransition(input.from, input.to)) {
    throw new OrderConflictError(
      `Transition ${input.from} -> ${input.to} is not allowed`,
    );
  }

  let query = trx
    .updateTable('orders')
    .set((eb) => ({
      status: input.to,
      version: eb('version', '+', 1),
      updated_at: new Date(),
      ...(input.totalVnd !== undefined ? { total_vnd: input.totalVnd } : {}),
      ...(input.idempotencyKey !== undefined
        ? { idempotency_key: input.idempotencyKey }
        : {}),
    }))
    .where('id', '=', input.orderId)
    .where('status', '=', input.from);

  if (input.expectedVersion !== undefined) {
    query = query.where('version', '=', input.expectedVersion);
  }

  const updated = await query
    .returning([
      'id',
      'conversation_id',
      'customer_id',
      'status',
      'version',
      'total_vnd',
    ])
    .executeTakeFirst();

  if (updated) {
    return updated;
  }

  const current = await trx
    .selectFrom('orders')
    .select(['id', 'status', 'version', 'total_vnd'])
    .where('id', '=', input.orderId)
    .executeTakeFirst();

  throw new OrderConflictError(
    current
      ? `Order ${input.orderId} conflict: expected status=${input.from} version=${input.expectedVersion ?? 'any'}, actual status=${current.status} version=${current.version}`
      : `Order ${input.orderId} not found`,
    current
      ? {
          id: current.id,
          status: current.status,
          version: current.version,
          totalVnd: current.total_vnd,
        }
      : undefined,
  );
}

export async function advanceConversationLastProcessedSeq(
  trx: Transaction<Database>,
  conversationId: string | null,
): Promise<void> {
  if (!conversationId) return;
  await sql`
    UPDATE conversations
    SET last_processed_seq = GREATEST(
      last_processed_seq,
      COALESCE(
        (
          SELECT MAX(seq)
          FROM messages
          WHERE conversation_id = ${conversationId}::uuid
            AND direction = 'inbound'
        ),
        0
      )
    ),
    updated_at = now()
    WHERE id = ${conversationId}::uuid
  `.execute(trx);
}

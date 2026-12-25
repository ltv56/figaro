export type StaffRole = 'sales' | 'warehouse' | 'accountant' | 'admin';

export interface StaffSession {
  token: string;
  user: {
    id: string;
    tenantId: string;
    email: string;
    role: StaffRole;
  };
  tenantSlug: string;
}

export interface LoginResponse {
  token: string;
  user: {
    id: string;
    tenantId: string;
    email: string;
    role: StaffRole;
  };
}

export type HomeSummaryResponse =
  | {
      role: 'sales';
      demoMode: boolean;
      metrics: {
        awaitingReviewOrders: number;
        openConversations: number;
        confirmedOrders: number;
      };
    }
  | {
      role: 'warehouse';
      demoMode: boolean;
      metrics: {
        confirmedOrders: number;
        shippingOrders: number;
        pendingStockCounts: number;
        uncheckedToday: number;
      };
    }
  | {
      role: 'accountant';
      demoMode: boolean;
      metrics: {
        totalDebtVnd: number;
        customersWithDebt: number;
        customersNearLimit: number;
      };
    }
  | {
      role: 'admin';
      demoMode: boolean;
      metrics: {
        awaitingReviewOrders: number;
        pendingStockCounts: number;
        activeStaff: number;
        totalDebtVnd: number;
        aiEnabled: boolean;
      };
    };

export interface CustomerListItem {
  id: string;
  name: string;
  phone: string;
  tier: string;
  creditLimitVnd: number | null;
  balanceVnd: number;
}

export interface CustomerLedgerEntry {
  id: string;
  amountVnd: number;
  type: string;
  orderId: string | null;
  note: string | null;
  actor: string;
  createdAt: string;
}

export interface CustomerLedgerResponse {
  customerId: string;
  balanceVnd: number;
  creditLimitVnd: number | null;
  entries: CustomerLedgerEntry[];
}

export interface FulfillmentOrderView {
  id: string;
  status: 'confirmed' | 'shipping' | 'delivered' | 'returned';
  version: number;
  createdAt: string;
  updatedAt: string;
  customerName: string;
  customerPhone: string;
  lines: Array<{
    lineNo: number;
    productId: string;
    sku: string;
    productName: string;
    unitName: string;
    baseQty: number;
    qty: number;
  }>;
}

export interface StockMovementView {
  id: string;
  productId: string;
  sku: string;
  productName: string;
  warehouseId: string;
  warehouseName: string;
  qty: number;
  type: string;
  orderId: string | null;
  reason: string | null;
  actor: string;
  createdAt: string;
}

export interface StockCountItem {
  id: string;
  productId: string;
  warehouseId: string;
  sku: string;
  productName: string;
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
  movementsSinceCount: Array<{
    id: string;
    qty: number;
    type: string;
    orderId: string | null;
    reason: string | null;
    actor: string;
    createdAt: string;
  }>;
}

export interface DailyStockCountsResponse {
  date: string;
  warehouseId: string;
  summary: {
    matched: number;
    discrepant: number;
    unchecked: number;
  };
  counts: StockCountItem[];
  unchecked: Array<{
    productId: string;
    sku: string;
    name: string;
    onHand: number;
    reserved: number;
  }>;
}

export interface StaffUserView {
  id: string;
  email: string;
  role: StaffRole;
  active: boolean;
  createdAt?: string;
}

export interface ReservingOrderView {
  orderId: string;
  orderStatus: string;
  reservedQty: number;
}

export interface StaffConversationItem {
  id: string;
  customerId: string;
  customerName: string;
  customerTier: string;
  state: string;
  botPaused: boolean;
  lastProcessedSeq: number;
  updatedAt: string;
  lastMessage: {
    text: string;
    direction: string;
    channel: string;
    createdAt: string;
  } | null;
}

export interface DemoConversationSummary {
  id: string;
  customer_id: string;
  state: string;
  bot_paused: boolean;
  last_processed_seq?: number;
  lastMessage?: {
    text: string;
    direction: string;
    channel: string;
    created_at: string;
  } | null;
}

export interface DemoBootstrap {
  tenant: {
    id: string;
    slug: string;
    name: string;
    settings: Record<string, unknown>;
  };
  customers: Array<{
    id: string;
    name: string;
    tier: string;
    channel_user_id: string | null;
  }>;
  conversations: DemoConversationSummary[];
  tokens: {
    sales: string;
    admin: string;
    customer: string | null;
    customerByCustomerId?: Record<string, string>;
  };
}

export interface ChatMessage {
  id: string;
  seq: number;
  channel: string;
  direction: 'inbound' | 'outbound';
  text: string;
  created_at: string;
}

export interface OrderLineView {
  line_no: number;
  raw_text: string;
  qty: number | null;
  unit_price_vnd: number | null;
  match_status: string;
  match_score: number | null;
  product_unit_id: string | null;
  unit_name: string | null;
  product_id: string | null;
  sku?: string | null;
  product_name: string | null;
}

export interface OrderView {
  id: string;
  conversation_id?: string;
  customer_name?: string;
  customer_tier?: string;
  status: string;
  total_vnd: number;
  version: number;
  updated_at: string;
  unseen_customer_messages_count?: number;
  lines: OrderLineView[];
}

export interface ConversationStateResponse {
  conversation: {
    id: string;
    customer_id: string;
    state: string;
    bot_paused: boolean;
    last_processed_seq: number;
  };
  messages: ChatMessage[];
  latestOrder: OrderView | null;
}

export interface AuditEventView {
  id: string;
  order_id: string | null;
  customer_name?: string | null;
  actor: string;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface CatalogUnitView {
  id: string;
  unitName: string;
  baseQty: number;
  isDefault: boolean;
  pricesByTier?: Record<string, number>;
}

export interface CatalogProductView {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  units: CatalogUnitView[];
  stock?: Array<{
    warehouseId: string;
    warehouseName: string;
    onHand: number;
    reserved: number;
  }>;
}

export interface SearchCandidateView {
  productId: string;
  sku: string;
  name: string;
  wordSimilarity: number;
  aliasMatchType: string;
  specMatch: string;
  units: Array<{
    id: string;
    unitName: string;
    baseQty: number;
    isDefault: boolean;
  }>;
}

export interface ShortfallItem {
  productId: string;
  warehouseId: string;
  requestedQty: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly title: string;
  readonly detail: string;
  readonly shortfalls?: ShortfallItem[];
  readonly latestOrder?: Record<string, unknown>;
  readonly reservingOrders?: ReservingOrderView[];
  readonly creditLimitVnd?: number;
  readonly currentDebtVnd?: number;
  readonly committedOrdersVnd?: number;
  readonly orderTotalVnd?: number;

  constructor(
    status: number,
    title: string,
    detail: string,
    extra?: {
      shortfalls?: ShortfallItem[];
      latestOrder?: Record<string, unknown>;
      reservingOrders?: ReservingOrderView[];
      creditLimitVnd?: number;
      currentDebtVnd?: number;
      committedOrdersVnd?: number;
      orderTotalVnd?: number;
    },
  ) {
    super(detail);
    this.name = 'ApiError';
    this.status = status;
    this.title = title;
    this.detail = detail;
    this.shortfalls = extra?.shortfalls;
    this.latestOrder = extra?.latestOrder;
    this.reservingOrders = extra?.reservingOrders;
    this.creditLimitVnd = extra?.creditLimitVnd;
    this.currentDebtVnd = extra?.currentDebtVnd;
    this.committedOrdersVnd = extra?.committedOrdersVnd;
    this.orderTotalVnd = extra?.orderTotalVnd;
  }
}

const API_BASE = '/api';

const openKeys = new Map<string, string>();

// A retry of the same action reuses its key, so it cannot be applied twice
export async function idempotentRequest<T>(
  path: string,
  options: {
    token: string;
    body: unknown;
    headers?: Record<string, string>;
  },
): Promise<T> {
  const signature = JSON.stringify([path, options.body, options.headers]);
  const key = openKeys.get(signature) ?? `web-${crypto.randomUUID()}`;
  openKeys.set(signature, key);
  const result = await apiRequest<T>(path, {
    ...options,
    method: 'POST',
    headers: { ...options.headers, 'idempotency-key': key },
  });
  openKeys.delete(signature);
  return result;
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    token?: string | null;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
  };
  if (options.token) {
    headers['authorization'] = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }

  const res = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const title =
      typeof data['title'] === 'string' ? data['title'] : `HTTP ${res.status}`;
    const detail =
      typeof data['detail'] === 'string'
        ? data['detail']
        : typeof data['message'] === 'string'
          ? data['message']
          : `HTTP ${res.status}`;
    const shortfalls = Array.isArray(data['shortfalls'])
      ? (data['shortfalls'] as ShortfallItem[])
      : undefined;
    const latestOrder =
      typeof data['latestOrder'] === 'object' && data['latestOrder'] !== null
        ? (data['latestOrder'] as Record<string, unknown>)
        : undefined;
    const reservingOrders = Array.isArray(data['reservingOrders'])
      ? (data['reservingOrders'] as ReservingOrderView[])
      : undefined;
    const numField = (k: string) =>
      typeof data[k] === 'number' ? (data[k] as number) : undefined;
    throw new ApiError(res.status, title, detail, {
      shortfalls,
      latestOrder,
      reservingOrders,
      creditLimitVnd: numField('creditLimitVnd'),
      currentDebtVnd: numField('currentDebtVnd'),
      committedOrdersVnd: numField('committedOrdersVnd'),
      orderTotalVnd: numField('orderTotalVnd'),
    });
  }
  return data as T;
}

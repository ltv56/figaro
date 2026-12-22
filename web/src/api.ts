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
  pricesByTier: Record<string, number>;
}

export interface CatalogProductView {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  units: CatalogUnitView[];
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

  constructor(
    status: number,
    title: string,
    detail: string,
    extra?: {
      shortfalls?: ShortfallItem[];
      latestOrder?: Record<string, unknown>;
    },
  ) {
    super(detail);
    this.name = 'ApiError';
    this.status = status;
    this.title = title;
    this.detail = detail;
    this.shortfalls = extra?.shortfalls;
    this.latestOrder = extra?.latestOrder;
  }
}

const API_BASE = '/api';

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
    throw new ApiError(res.status, title, detail, { shortfalls, latestOrder });
  }
  return data as T;
}

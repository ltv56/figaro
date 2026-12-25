import type { ColumnType, Generated } from 'kysely';

export type Timestamp = ColumnType<
  Date,
  Date | string | undefined,
  Date | string
>;
export type JsonValue = Record<string, unknown> | unknown[];

export interface TenantsTable {
  id: Generated<string>;
  slug: string;
  name: string;
  settings: ColumnType<
    Record<string, unknown>,
    Record<string, unknown> | undefined
  >;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WarehousesTable {
  id: Generated<string>;
  tenant_id: string;
  name: string;
  is_default: ColumnType<boolean, boolean | undefined>;
  created_at: Timestamp;
}

export interface CustomersTable {
  id: Generated<string>;
  tenant_id: string;
  name: string;
  phone: string;
  tier: string;
  channel_user_id: string | null;
  assigned_to: ColumnType<string | null, string | null | undefined>;
  credit_limit_vnd: ColumnType<number | null, number | null | undefined>;
  created_at: Timestamp;
}

export interface ProductsTable {
  id: Generated<string>;
  tenant_id: string;
  sku: string;
  name: string;
  name_norm: string;
  category: string | null;
  brand: ColumnType<string | null, string | null | undefined>;
  active: ColumnType<boolean, boolean | undefined>;
  created_at: Timestamp;
}

export interface ProductAliasesTable {
  id: Generated<string>;
  tenant_id: string;
  product_id: string;
  customer_id: string | null;
  alias_norm: string;
  created_at: Timestamp;
}

export interface ProductUnitsTable {
  id: Generated<string>;
  tenant_id: string;
  product_id: string;
  unit_name: string;
  base_qty: number;
  is_default: ColumnType<boolean, boolean | undefined>;
}

export interface PriceListTable {
  tenant_id: string;
  product_unit_id: string;
  tier: string;
  price_vnd: number;
  valid_from: Timestamp;
}

export interface InventoryTable {
  tenant_id: string;
  product_id: string;
  warehouse_id: string;
  on_hand: number;
  reserved: number;
}

export interface ConversationsTable {
  id: Generated<string>;
  tenant_id: string;
  customer_id: string;
  state: ColumnType<string, string | undefined>;
  bot_paused: ColumnType<boolean, boolean | undefined>;
  last_processed_seq: ColumnType<number, number | undefined>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface MessagesTable {
  id: Generated<string>;
  tenant_id: string;
  conversation_id: string;
  seq: Generated<number>;
  channel: string;
  channel_message_id: string;
  direction: string;
  text: string;
  created_at: Timestamp;
}

export interface OrdersTable {
  id: Generated<string>;
  tenant_id: string;
  conversation_id: string | null;
  customer_id: string;
  status: string;
  source: ColumnType<string, string | undefined>;
  created_by: ColumnType<string | null, string | null | undefined>;
  total_vnd: ColumnType<number, number | undefined>;
  idempotency_key: string;
  version: ColumnType<number, number | undefined>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface OrderLinesTable {
  tenant_id: string;
  order_id: string;
  line_no: number;
  raw_text: string | null;
  product_query: ColumnType<string | null, string | null | undefined>;
  product_unit_id: string | null;
  qty: number | null;
  unit_price_vnd: number | null;
  match_status: string;
  match_score: number | null;
  candidates: ColumnType<
    unknown[] | null,
    string | unknown[] | null | undefined
  >;
}

export interface StockReservationsTable {
  tenant_id: string;
  order_id: string;
  product_id: string;
  warehouse_id: string;
  qty: number;
  created_at: Timestamp;
  released_at: ColumnType<Date | null, Date | string | null | undefined>;
  closed_reason: ColumnType<string | null, string | null | undefined>;
}

export interface AuditEventsTable {
  id: Generated<string>;
  tenant_id: string;
  order_id: string | null;
  actor: string;
  type: string;
  payload: ColumnType<
    Record<string, unknown>,
    Record<string, unknown> | undefined
  >;
  created_at: Timestamp;
}

export interface LlmCallsTable {
  id: Generated<string>;
  tenant_id: string;
  conversation_id: string | null;
  order_id: string | null;
  purpose: string;
  model: string;
  input_tokens: ColumnType<number, number | undefined>;
  cache_hit_tokens: ColumnType<number, number | undefined>;
  output_tokens: ColumnType<number, number | undefined>;
  latency_ms: ColumnType<number, number | undefined>;
  cost_micro_usd: ColumnType<number, number | undefined>;
  status: string;
  error_code: string | null;
  created_at: Timestamp;
}

export interface IdempotencyKeysTable {
  tenant_id: string;
  scope: string;
  key: string;
  request_hash: string;
  status_code: number | null;
  response_body: ColumnType<
    Record<string, unknown> | null,
    Record<string, unknown> | null | undefined
  >;
  created_at: Timestamp;
}

export interface TenantWebhookSecretsTable {
  tenant_id: string;
  secret: string;
  updated_at: Timestamp;
}

export interface UsersTable {
  id: Generated<string>;
  tenant_id: string;
  email: string;
  password_hash: string;
  role: string;
  active: ColumnType<boolean, boolean | undefined>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface StockMovementsTable {
  id: Generated<string>;
  tenant_id: string;
  product_id: string;
  warehouse_id: string;
  qty: number;
  type: string;
  order_id: string | null;
  reason: string | null;
  actor: string;
  created_at: Timestamp;
}

export interface StockCountsTable {
  id: Generated<string>;
  tenant_id: string;
  product_id: string;
  warehouse_id: string;
  book_qty: number;
  counted_qty: number;
  delta: number;
  status: string;
  cause: string | null;
  counted_by: string;
  counted_at: Timestamp;
  resolved_by: string | null;
  resolved_at: ColumnType<Date | null, Date | string | null | undefined>;
  movement_id: string | null;
}

export interface CustomerLedgerTable {
  id: Generated<string>;
  tenant_id: string;
  customer_id: string;
  amount_vnd: number;
  type: string;
  order_id: string | null;
  idempotency_key: string;
  note: string | null;
  actor: string;
  created_at: Timestamp;
}

export interface Database {
  tenants: TenantsTable;
  warehouses: WarehousesTable;
  customers: CustomersTable;
  products: ProductsTable;
  product_aliases: ProductAliasesTable;
  product_units: ProductUnitsTable;
  price_list: PriceListTable;
  inventory: InventoryTable;
  conversations: ConversationsTable;
  messages: MessagesTable;
  orders: OrdersTable;
  order_lines: OrderLinesTable;
  stock_reservations: StockReservationsTable;
  audit_events: AuditEventsTable;
  llm_calls: LlmCallsTable;
  idempotency_keys: IdempotencyKeysTable;
  tenant_webhook_secrets: TenantWebhookSecretsTable;
  users: UsersTable;
  stock_movements: StockMovementsTable;
  stock_counts: StockCountsTable;
  customer_ledger: CustomerLedgerTable;
}

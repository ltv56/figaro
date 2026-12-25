CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'figaro_app') THEN
    CREATE ROLE figaro_app LOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END
$$;

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE warehouses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  name text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  name text NOT NULL,
  phone text NOT NULL,
  tier text NOT NULL,
  channel_user_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, phone)
);

CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  sku text NOT NULL,
  name text NOT NULL,
  name_norm text NOT NULL,
  category text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, sku)
);

CREATE INDEX products_tenant_active_idx ON products (tenant_id, active);
CREATE INDEX products_name_norm_trgm_idx ON products USING gin (name_norm gin_trgm_ops);

CREATE TABLE product_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  product_id uuid NOT NULL,
  customer_id uuid,
  alias_norm text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)
);

CREATE UNIQUE INDEX product_aliases_customer_unique_idx
  ON product_aliases (tenant_id, customer_id, alias_norm)
  WHERE customer_id IS NOT NULL;

CREATE UNIQUE INDEX product_aliases_shared_unique_idx
  ON product_aliases (tenant_id, alias_norm, product_id)
  WHERE customer_id IS NULL;

CREATE INDEX product_aliases_alias_norm_trgm_idx
  ON product_aliases USING gin (alias_norm gin_trgm_ops);

CREATE TABLE product_units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  product_id uuid NOT NULL,
  unit_name text NOT NULL,
  base_qty integer NOT NULL CHECK (base_qty > 0),
  is_default boolean NOT NULL DEFAULT false,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, product_id, unit_name),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id)
);

CREATE TABLE price_list (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  product_unit_id uuid NOT NULL,
  tier text NOT NULL,
  price_vnd bigint NOT NULL CHECK (price_vnd >= 0),
  valid_from timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, product_unit_id, tier, valid_from),
  FOREIGN KEY (tenant_id, product_unit_id) REFERENCES product_units (tenant_id, id)
);

CREATE TABLE inventory (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  product_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  on_hand integer NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, product_id, warehouse_id),
  CHECK (reserved >= 0 AND reserved <= on_hand),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id)
);

CREATE TABLE conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  customer_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'receiving',
  bot_paused boolean NOT NULL DEFAULT false,
  last_processed_seq bigint NOT NULL DEFAULT 0 CHECK (last_processed_seq >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)
);

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  conversation_id uuid NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  channel text NOT NULL,
  channel_message_id text NOT NULL,
  direction text NOT NULL,
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, channel, channel_message_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
);

CREATE INDEX messages_conversation_seq_idx ON messages (tenant_id, conversation_id, seq);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  conversation_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  status text NOT NULL,
  total_vnd bigint NOT NULL DEFAULT 0 CHECK (total_vnd >= 0),
  idempotency_key text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)
);

CREATE UNIQUE INDEX orders_one_open_per_conversation_idx
  ON orders (tenant_id, conversation_id)
  WHERE status IN ('draft', 'asking', 'awaiting_customer', 'awaiting_review');

CREATE TABLE order_lines (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  order_id uuid NOT NULL,
  line_no integer NOT NULL CHECK (line_no >= 1),
  raw_text text NOT NULL,
  product_unit_id uuid,
  qty integer CHECK (qty IS NULL OR qty > 0),
  unit_price_vnd bigint CHECK (unit_price_vnd IS NULL OR unit_price_vnd >= 0),
  match_status text NOT NULL,
  match_score double precision,
  candidates jsonb,
  PRIMARY KEY (tenant_id, order_id, line_no),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  FOREIGN KEY (tenant_id, product_unit_id) REFERENCES product_units (tenant_id, id)
);

CREATE TABLE stock_reservations (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  order_id uuid NOT NULL,
  product_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  qty integer NOT NULL CHECK (qty > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  PRIMARY KEY (tenant_id, order_id, product_id, warehouse_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id)
);

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  order_id uuid,
  actor text NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id)
);

CREATE INDEX audit_events_order_idx ON audit_events (tenant_id, order_id, created_at);

-- Row-Level Security on all 14 tables
-- Do not FORCE RLS on tenants so SECURITY DEFINER lookup works with table owner privileges.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING      (id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (id = nullif(current_setting('app.tenant_id', true), '')::uuid);

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'warehouses',
    'customers',
    'products',
    'product_aliases',
    'product_units',
    'price_list',
    'inventory',
    'conversations',
    'messages',
    'orders',
    'order_lines',
    'stock_reservations',
    'audit_events'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I ' ||
      'USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) ' ||
      'WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      tbl
    );
  END LOOP;
END
$$;

-- Narrow SECURITY DEFINER lookup for webhooks before tenant context is set
CREATE FUNCTION tenant_id_by_slug(p_slug text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT id FROM public.tenants WHERE slug = p_slug LIMIT 1;
$$;

REVOKE ALL ON FUNCTION tenant_id_by_slug(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenant_id_by_slug(text) TO figaro_app;

-- Least-privilege table and column grants for figaro_app
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO figaro_app;

GRANT SELECT, UPDATE (settings) ON tenants TO figaro_app;
GRANT SELECT, INSERT ON audit_events TO figaro_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  warehouses,
  customers,
  products,
  product_aliases,
  product_units,
  price_list,
  inventory,
  conversations,
  messages,
  orders,
  order_lines,
  stock_reservations
TO figaro_app;

GRANT USAGE, SELECT ON SEQUENCE messages_seq_seq TO figaro_app;

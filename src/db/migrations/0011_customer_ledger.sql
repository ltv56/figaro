ALTER TABLE customers
  ADD COLUMN credit_limit_vnd bigint
  CHECK (credit_limit_vnd IS NULL OR credit_limit_vnd >= 0);

CREATE TABLE customer_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  customer_id uuid NOT NULL,
  amount_vnd bigint NOT NULL CHECK (amount_vnd <> 0),
  type text NOT NULL CHECK (type IN ('opening', 'delivery', 'payment', 'return', 'adjust')),
  order_id uuid,
  idempotency_key text NOT NULL,
  note text,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id)
);

CREATE INDEX customer_ledger_customer_idx
  ON customer_ledger (tenant_id, customer_id, created_at);

ALTER TABLE customer_ledger ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customer_ledger
  USING      (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE ALL ON TABLE customer_ledger FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE customer_ledger TO figaro_app;

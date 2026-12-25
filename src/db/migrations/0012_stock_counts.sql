CREATE TABLE stock_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  product_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  book_qty integer NOT NULL CHECK (book_qty >= 0),
  counted_qty integer NOT NULL CHECK (counted_qty >= 0),
  delta integer NOT NULL CHECK (delta = counted_qty - book_qty),
  status text NOT NULL CHECK (status IN ('matched', 'pending', 'voided', 'posted')),
  cause text,
  counted_by text NOT NULL,
  counted_at timestamptz NOT NULL DEFAULT now(),
  resolved_by text,
  resolved_at timestamptz,
  movement_id uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  FOREIGN KEY (tenant_id, movement_id) REFERENCES stock_movements (tenant_id, id),
  CHECK (status <> 'matched' OR delta = 0),
  CHECK (status <> 'pending' OR delta <> 0),
  CHECK (
    status <> 'voided'
    OR (resolved_by IS NOT NULL AND cause IS NOT NULL AND btrim(cause) <> '')
  ),
  CHECK (
    status <> 'posted'
    OR (
      delta <> 0
      AND resolved_by IS NOT NULL
      AND resolved_by <> counted_by
      AND movement_id IS NOT NULL
    )
  )
);

-- At most one open discrepancy per product and warehouse
CREATE UNIQUE INDEX stock_counts_one_pending_per_product_wh_idx
  ON stock_counts (tenant_id, product_id, warehouse_id)
  WHERE status = 'pending';

CREATE INDEX stock_counts_wh_counted_at_idx
  ON stock_counts (tenant_id, warehouse_id, counted_at DESC);

ALTER TABLE stock_counts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stock_counts
  USING      (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE ALL ON TABLE stock_counts FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE stock_counts TO figaro_app;

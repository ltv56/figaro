CREATE TABLE stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  product_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  qty integer NOT NULL CHECK (qty <> 0),
  type text NOT NULL CHECK (type IN ('opening', 'receipt', 'ship', 'return', 'adjust')),
  order_id uuid,
  reason text,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id)
);

CREATE INDEX stock_movements_product_wh_idx
  ON stock_movements (tenant_id, product_id, warehouse_id, created_at);

-- Backfill opening stock_movements for any pre-existing inventory rows so SUM(qty) = on_hand
INSERT INTO stock_movements (tenant_id, product_id, warehouse_id, qty, type, reason, actor)
SELECT tenant_id, product_id, warehouse_id, on_hand, 'opening', 'migration_backfill', 'system:migration'
FROM inventory
WHERE on_hand > 0;

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stock_movements
  USING      (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE ALL ON TABLE stock_movements FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE stock_movements TO figaro_app;

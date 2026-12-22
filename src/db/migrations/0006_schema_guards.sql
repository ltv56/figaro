CREATE UNIQUE INDEX IF NOT EXISTS warehouses_one_default_per_tenant_idx
  ON warehouses (tenant_id)
  WHERE is_default = true;

ALTER TABLE orders
  ADD CONSTRAINT orders_status_valid_chk
  CHECK (
    status IN (
      'draft',
      'asking',
      'awaiting_customer',
      'awaiting_review',
      'confirmed',
      'rejected',
      'cancelled'
    )
  );

ALTER TABLE orders
  DROP CONSTRAINT IF EXISTS orders_status_valid_chk;

ALTER TABLE orders
  ADD CONSTRAINT orders_status_valid_chk
  CHECK (
    status IN (
      'draft',
      'asking',
      'awaiting_customer',
      'awaiting_review',
      'confirmed',
      'shipping',
      'delivered',
      'returned',
      'rejected',
      'cancelled'
    )
  );

ALTER TABLE stock_reservations
  ADD COLUMN closed_reason text
  CHECK (closed_reason IS NULL OR closed_reason IN ('cancelled', 'shipped'));

UPDATE stock_reservations
SET closed_reason = 'cancelled'
WHERE released_at IS NOT NULL AND closed_reason IS NULL;

ALTER TABLE stock_reservations
  ADD CONSTRAINT stock_reservations_closed_pair_chk
  CHECK (
    (released_at IS NULL AND closed_reason IS NULL)
    OR (released_at IS NOT NULL AND closed_reason IS NOT NULL)
  );

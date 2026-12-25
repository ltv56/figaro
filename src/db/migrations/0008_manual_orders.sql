ALTER TABLE products
  ADD COLUMN brand text;

ALTER TABLE customers
  ADD COLUMN assigned_to uuid;

ALTER TABLE customers
  ADD CONSTRAINT customers_assigned_to_fk
  FOREIGN KEY (tenant_id, assigned_to) REFERENCES users (tenant_id, id);

ALTER TABLE orders
  ALTER COLUMN conversation_id DROP NOT NULL;

ALTER TABLE orders
  ADD COLUMN source text NOT NULL DEFAULT 'chat'
  CHECK (source IN ('chat', 'manual', 'app'));

ALTER TABLE orders
  ADD COLUMN created_by uuid;

ALTER TABLE orders
  ADD CONSTRAINT orders_created_by_fk
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id);

ALTER TABLE orders
  ADD CONSTRAINT orders_chat_requires_conversation_chk
  CHECK (source <> 'chat' OR conversation_id IS NOT NULL);

ALTER TABLE order_lines
  ALTER COLUMN raw_text DROP NOT NULL;

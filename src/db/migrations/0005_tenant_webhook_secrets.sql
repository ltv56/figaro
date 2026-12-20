CREATE TABLE tenant_webhook_secrets (
  tenant_id uuid PRIMARY KEY REFERENCES tenants (id),
  secret text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE tenant_webhook_secrets ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_webhook_secrets
  USING      (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE ALL ON TABLE tenant_webhook_secrets FROM PUBLIC;
GRANT SELECT ON TABLE tenant_webhook_secrets TO figaro_app;

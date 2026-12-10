-- 0168 — Direct Project Client Inflows (receipts / advances recorded directly on a project).
--
-- Forward-only. Never edit this file.

CREATE TABLE finance.project_inflows (
  tenant_id    uuid        NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid        PRIMARY KEY,
  project_id   uuid        NOT NULL,
  received_on  date        NOT NULL,
  amount       bigint      NOT NULL CHECK (amount > 0),
  tds_deducted bigint      NOT NULL DEFAULT 0 CHECK (tds_deducted >= 0),
  mode         text        NOT NULL DEFAULT 'NEFT',
  reference    text        NOT NULL DEFAULT '',
  notes        text        NOT NULL DEFAULT '',
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX project_inflows_project_idx
  ON finance.project_inflows (tenant_id, project_id, received_on DESC);

ALTER TABLE finance.project_inflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.project_inflows FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON finance.project_inflows AS RESTRICTIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());
CREATE POLICY tenant_access ON finance.project_inflows AS PERMISSIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());

REVOKE ALL ON finance.project_inflows FROM PUBLIC;
GRANT SELECT, INSERT ON finance.project_inflows TO app_runtime;

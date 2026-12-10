-- 0167 — Payment Requests & Remittance Pipeline (PTS Treasury & Governance).
--
-- Forward-only. Never edit this file.

CREATE TABLE finance.payment_requests (
  tenant_id        uuid        NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id               uuid        PRIMARY KEY,
  request_no       text        NOT NULL,
  vendor_id        uuid        NOT NULL,
  vendor_name      text        NOT NULL DEFAULT '',
  project_id       uuid,
  project_name     text        NOT NULL DEFAULT '',
  purchase_order_id uuid,
  po_number        text        NOT NULL DEFAULT '',
  po_value         bigint      NOT NULL DEFAULT 0,
  bill_id          uuid,
  payment_mode     text        NOT NULL DEFAULT 'NEFT',
  requested_amount bigint      NOT NULL CHECK (requested_amount > 0),
  tds_amount       bigint      NOT NULL DEFAULT 0 CHECK (tds_amount >= 0),
  net_amount       bigint      NOT NULL CHECK (net_amount >= 0),
  stage            text        NOT NULL DEFAULT 'procurement'
    CHECK (stage IN ('procurement', 'finance', 'director', 'approved', 'remitted', 'rejected')),
  utr_reference    text        NOT NULL DEFAULT '',
  paid_on          date,
  posted           boolean     NOT NULL DEFAULT false,
  remarks          text        NOT NULL DEFAULT '',
  created_by       uuid,
  approved_by      uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_requests_tenant_stage_idx
  ON finance.payment_requests (tenant_id, stage, created_at DESC);

ALTER TABLE finance.payment_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.payment_requests FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON finance.payment_requests AS RESTRICTIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());
CREATE POLICY tenant_access ON finance.payment_requests AS PERMISSIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());

REVOKE ALL ON finance.payment_requests FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON finance.payment_requests TO app_runtime;

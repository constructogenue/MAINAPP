-- 0174 — Invoice OCR Jobs, Extractions & 2/3-Way PO/GRN Matching
-- Forward-only. Never edit this file.

CREATE TABLE finance.invoice_ocr_jobs (
  tenant_id           uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                  uuid NOT NULL,
  file_name           text NOT NULL,
  mime_type           text NOT NULL,
  file_size_bytes     integer NOT NULL,
  document_id         uuid,
  status              text NOT NULL DEFAULT 'pending',
  ocr_engine          text NOT NULL DEFAULT '',
  confidence_bp       integer NOT NULL DEFAULT 0,
  error_message       text NOT NULL DEFAULT '',
  uploaded_by         uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  completed_at        timestamptz,
  CONSTRAINT invoice_ocr_jobs_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT invoice_ocr_status_check CHECK (status IN ('pending', 'processing', 'extracted', 'reviewed', 'approved', 'rejected', 'failed'))
);

CREATE TABLE finance.invoice_extractions (
  tenant_id           uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                  uuid NOT NULL,
  job_id              uuid NOT NULL,
  vendor_id           uuid,
  purchase_order_id   uuid,
  project_id          uuid,
  vendor_legal_name   text NOT NULL DEFAULT '',
  vendor_gstin        text NOT NULL DEFAULT '',
  invoice_number      text NOT NULL DEFAULT '',
  invoice_date        date,
  po_reference        text NOT NULL DEFAULT '',
  taxable_paise       bigint NOT NULL DEFAULT 0,
  cgst_paise          bigint NOT NULL DEFAULT 0,
  sgst_paise          bigint NOT NULL DEFAULT 0,
  igst_paise          bigint NOT NULL DEFAULT 0,
  additional_paise    bigint NOT NULL DEFAULT 0,
  round_off_paise     bigint NOT NULL DEFAULT 0,
  total_paise         bigint NOT NULL DEFAULT 0,
  lines_json          jsonb NOT NULL DEFAULT '[]'::jsonb,
  raw_extracted_json  jsonb NOT NULL DEFAULT '{}'::jsonb,
  corrected_json      jsonb NOT NULL DEFAULT '{}'::jsonb,
  validation_flags    jsonb NOT NULL DEFAULT '[]'::jsonb,
  match_mode          text NOT NULL DEFAULT 'two_way',
  match_status        text NOT NULL DEFAULT 'needs_review',
  posted_bill_id      uuid,
  reviewed_by         uuid,
  reviewed_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invoice_extractions_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT invoice_ext_job_fk FOREIGN KEY (tenant_id, job_id) REFERENCES finance.invoice_ocr_jobs (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT invoice_ext_match_mode CHECK (match_mode IN ('two_way', 'three_way')),
  CONSTRAINT invoice_ext_match_status CHECK (match_status IN ('matched', 'variance', 'duplicate', 'needs_review', 'approved', 'rejected'))
);

CREATE INDEX invoice_ocr_jobs_status_idx ON finance.invoice_ocr_jobs (tenant_id, status, created_at DESC);
CREATE INDEX invoice_ext_inv_num_idx ON finance.invoice_extractions (tenant_id, lower(invoice_number), vendor_gstin);

GRANT SELECT, INSERT, UPDATE, DELETE ON finance.invoice_ocr_jobs, finance.invoice_extractions TO app_runtime;

DO $$
DECLARE tbl text;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY['invoice_ocr_jobs', 'invoice_extractions'])
  LOOP
    EXECUTE format('ALTER TABLE finance.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE finance.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON finance.%I AS RESTRICTIVE FOR ALL USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id())',
      tbl
    );
  END LOOP;
END $$;

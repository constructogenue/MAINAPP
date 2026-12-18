-- 0177 — Client Quotes, Proforma Invoices, Send Tracking & Conversion
-- Forward-only. Never edit this file.

ALTER TABLE finance.client_invoices
  ADD COLUMN IF NOT EXISTS doc_type text NOT NULL DEFAULT 'tax_invoice',
  ADD COLUMN IF NOT EXISTS client_email text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS sent_to_email text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS send_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS source_doc_id uuid,
  ADD COLUMN IF NOT EXISTS valid_until date,
  ADD COLUMN IF NOT EXISTS payment_terms text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS line_items_json jsonb NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'client_invoices_doc_type_check'
  ) THEN
    ALTER TABLE finance.client_invoices
      ADD CONSTRAINT client_invoices_doc_type_check CHECK (doc_type IN ('quote', 'proforma', 'tax_invoice'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS client_invoices_doc_type_idx
  ON finance.client_invoices (tenant_id, doc_type, invoice_date);

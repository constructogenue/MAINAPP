-- 0142 — a tax invoice's recipient address and its supplier, as issued (O-03).
--
-- Forward-only. Never edit this file.
--
-- A tax invoice names its recipient by name, address and GSTIN (CGST Rule 46(e)). The invoice kept the name and GSTIN as
-- they were when it was issued, and no address: the document printed from it could not carry one. It is kept here, at
-- issue, beside the GSTIN, and never read from a record that may change after. NULL for every invoice issued before this,
-- which is honest: nobody recorded one, and none is invented. At most 500 characters, trimmed.
--
-- The supplier the same way: the firm's registered name, address and GSTIN when the invoice was issued. A tax invoice is the
-- document that was issued, and a firm that later edits its profile must not turn one invoice number into two documents;
-- the GSTIN also decided `supplier_state`, and with it the heads. NULL for an invoice issued before this; its document names
-- the firm as it is registered now, and says nothing it did not know. Kept whole or not at all: a name with its GSTIN (an
-- invoice is never raised without one), and an address only beside them. The values are copied from the firm's registration
-- (`tenancy.tenants.legal_name`, `tenancy.company_profile`), whose own constraints hold them, so nothing here re-checks their
-- form beyond the GSTIN's pattern.
--
-- And a rate the heads can be read from. An intra-state rate is halved between CGST and SGST (`headRates`), and only an
-- even number of basis points halves exactly; the raise has always refused another, and the table now does too.
--
-- Columns and constraints on an existing tenant table: its policies, grants and composite keys are unchanged.

ALTER TABLE finance.client_invoices ADD COLUMN client_address text;

ALTER TABLE finance.client_invoices
  ADD CONSTRAINT client_invoices_client_address_check
  CHECK (client_address IS NULL OR (length(client_address) BETWEEN 1 AND 500 AND client_address = btrim(client_address)));

COMMENT ON COLUMN finance.client_invoices.client_address IS
  'The recipient''s address as the invoice was issued with it (Rule 46(e)). NULL when none was given.';

ALTER TABLE finance.client_invoices
  ADD COLUMN supplier_name text,
  ADD COLUMN supplier_address text,
  ADD COLUMN supplier_gstin text;

ALTER TABLE finance.client_invoices
  ADD CONSTRAINT client_invoices_supplier_gstin_check
  CHECK (supplier_gstin IS NULL OR supplier_gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$');

ALTER TABLE finance.client_invoices
  ADD CONSTRAINT client_invoices_supplier_check
  CHECK ((supplier_name IS NULL) = (supplier_gstin IS NULL) AND (supplier_name IS NOT NULL OR supplier_address IS NULL));

ALTER TABLE finance.client_invoices
  ADD CONSTRAINT client_invoices_head_rates_check
  CHECK (gst_rate_bp >= 0 AND (supply_type <> 'intra_state' OR gst_rate_bp % 2 = 0));

COMMENT ON COLUMN finance.client_invoices.supplier_name IS
  'The supplier''s registered name when the invoice was issued (with supplier_address, supplier_gstin). NULL before 0142.';

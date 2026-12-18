-- Allow quotes and proforma invoices to carry supplier_name and supplier_address
-- even when supplier_gstin is NULL (e.g. before GSTIN is configured on Settings -> Company).
-- Tax invoices still require supplier_name and supplier_gstin together.

ALTER TABLE finance.client_invoices
  DROP CONSTRAINT IF EXISTS client_invoices_supplier_check;

ALTER TABLE finance.client_invoices
  ADD CONSTRAINT client_invoices_supplier_check CHECK (
    (
      doc_type = 'tax_invoice'
      AND (supplier_name IS NULL) = (supplier_gstin IS NULL)
      AND (supplier_name IS NOT NULL OR supplier_address IS NULL)
    )
    OR (
      doc_type IN ('quote', 'proforma')
      AND (supplier_name IS NOT NULL OR (supplier_address IS NULL AND supplier_gstin IS NULL))
    )
  );

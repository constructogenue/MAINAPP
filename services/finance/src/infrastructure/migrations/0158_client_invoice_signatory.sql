-- 0158 — who signs a tax invoice for the supplier, as issued (N-17-DOC).
--
-- Forward-only. Never edit this file.
--
-- A tax invoice carries the signature of the supplier or its authorised representative (CGST Rule 46). The firm names its
-- signatory on Settings › Company (0153), and the document printed "Authorised signatory" with nobody named above it. The
-- invoice keeps the name it was issued under, beside the supplier 0142 keeps, and never reads it back from a profile that may
-- change after: a firm that later names someone else must not turn one invoice number into two documents.
--
-- NULL for an invoice issued before this, and for one issued while the firm had named nobody: nobody was recorded, and none
-- is invented. Only beside a supplier (an invoice issued before 0142 kept none), at most 200 characters as the profile holds
-- it (0153), trimmed.
--
-- A column and a constraint on an existing tenant table: its policies, grants and composite keys are unchanged.

ALTER TABLE finance.client_invoices ADD COLUMN supplier_signatory text;

ALTER TABLE finance.client_invoices
  ADD CONSTRAINT client_invoices_supplier_signatory_check
  CHECK (
    supplier_signatory IS NULL
    OR (supplier_name IS NOT NULL
        AND length(supplier_signatory) BETWEEN 1 AND 200
        AND supplier_signatory = btrim(supplier_signatory))
  );

COMMENT ON COLUMN finance.client_invoices.supplier_signatory IS
  'Who signed for the supplier when the invoice was issued (CGST Rule 46). NULL before 0158, or when the firm named nobody.';

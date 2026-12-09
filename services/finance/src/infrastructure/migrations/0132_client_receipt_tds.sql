-- What a client held back as TDS, recorded on the receipt it came with (J-11).
--
-- A company client of a works contractor deducts at source and pays the rest. A receipt could say only what
-- arrived, so the invoice stayed due by the deduction for good, on the client's own Billing page too, and
-- could not be cancelled either. It is a figure from the client's certificate, typed: nothing here computes it.
-- It settles the invoice and is not money received, so what counts as received stays the bank's.
--
-- A receipt can now be for the deduction alone, as an invoice already short by it needs a way to clear.

ALTER TABLE finance.client_receipts
  ADD COLUMN tds_deducted bigint NOT NULL DEFAULT 0,
  DROP CONSTRAINT client_receipts_amount_check,
  ADD CONSTRAINT client_receipts_amount_check CHECK (amount >= 0 AND tds_deducted >= 0 AND amount + tds_deducted > 0);

COMMENT ON COLUMN finance.client_receipts.tds_deducted IS
  'Paise the client deducted at source with this receipt, as on its certificate. Settles the invoice; not cash received.';

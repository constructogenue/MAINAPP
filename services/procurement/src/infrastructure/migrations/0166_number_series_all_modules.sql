-- 0166 — Extend number_series to vendor, customer, boq, project, and sales_order.
--
-- Forward-only. Never edit this file.

ALTER TABLE procurement.number_series
  DROP CONSTRAINT number_series_module_type_check,
  ADD CONSTRAINT number_series_module_type_check
    CHECK (module_type IN (
      'purchase_order',
      'payment_voucher',
      'tax_invoice',
      'vendor',
      'customer',
      'boq',
      'project',
      'sales_order'
    )),
  DROP CONSTRAINT number_series_statutory_characters_check,
  ADD CONSTRAINT number_series_statutory_characters_check CHECK (
    module_type NOT IN ('payment_voucher', 'tax_invoice')
    OR (prefix ~ '^[A-Za-z0-9/-]+$' AND separator IN ('', '-', '/'))
  );

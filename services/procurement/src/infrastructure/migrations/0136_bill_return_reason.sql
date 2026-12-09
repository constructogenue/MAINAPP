-- Why a bill came back (J-12). Declining a payment returns its bill to the vendor,
-- who has to know what to correct; the portal said "the reason is not shown here
-- yet". `returned` has been a legal state since 0050 with nothing writing it, so
-- no row holds it and this check holds for everything already here.

ALTER TABLE procurement.vendor_bills
  ADD COLUMN return_reason text,
  ADD CONSTRAINT vendor_bills_return_reason_check CHECK (
    (state = 'returned') = (return_reason IS NOT NULL)
  );

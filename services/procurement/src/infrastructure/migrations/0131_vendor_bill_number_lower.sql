-- What `submitBill` looks a bill number up by, whatever case it was typed in (D-03). An index, not a
-- unique one: bills already held in two cases are records of what happened, and would stop this file.
CREATE INDEX vendor_bills_number_lower_idx ON procurement.vendor_bills (tenant_id, vendor_id, lower(bill_number));

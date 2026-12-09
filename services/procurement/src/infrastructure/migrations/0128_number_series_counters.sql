-- One counter per financial year (RPT-D-5, CF-MNY-01, CF-RG-53).
--
-- `number_series` remembers only the last year it was used in. A voucher dated next
-- April moved the whole series to next year, and the next voucher dated this year
-- restarted at 1 and collided with a number already issued: refused, permanently, for
-- every later voucher. Rule 46 numbering stopped on one mistyped date.
--
-- So a series that restarts each year keeps a counter for each year it has issued in.
-- `fy_start` is the calendar year the financial year began, not its spelling: a tenant
-- changing how the year is written (2026-27, 26-27) is the same year with the same
-- counter, where comparing spellings restarted it and re-issued numbers already used.
--
-- A series that does not restart counts on `number_series.last_number`, and has these too:
-- they are what it carries on from if restart is turned on.
--
-- EXISTING DOCUMENTS. Each year's counter starts from the highest number actually issued
-- in that year, read from the documents, because `number_series` knows only its last
-- year: a tenant the old code had already jammed, or one with documents in two years,
-- would otherwise be handed numbers it had issued. Every series is read, whatever it is
-- set to now: the one way out of the jam was turning restart off, which left a stale
-- `last_number` and the same refusal.
--
--   * The sequence is the digits a number ends in. A voucher's and an invoice's are always
--     issued by a series. An order number can be typed, and `PO-20240412` is not the
--     twenty-millionth order, so an order counts only if it starts as the series' own do:
--     nothing the series issues next can collide with one that does not.
--   * The year is the one the number spells, in any of the four formats, as that is what
--     the next number can collide with. A number spelling none is read by its date.
--   * A year outside the table's range is a mistyped date on an old document. The series
--     will not reach it again, so it needs no counter and must not stop this file.
--
-- These tables are FORCE RLS and the migrator holds no BYPASSRLS, so this runs one tenant
-- at a time through the tenant context (BACKLOG 13; identity 0120, projects 0122). Every
-- statement also names the tenant, so a role that does bypass the policies counts each
-- tenant's documents as its own and nobody else's. An organisation made before 0026 is
-- absent from the directory and out of reach (0026): `allocateNumber` carries its series on
-- from `last_number` when it first meets one with no counters.
-- The same loop makes the correction 0099 meant to: on a populated database its UPDATE
-- matched no row, so an existing tenant's statutory series never restarted.
--
-- Procurement reading `finance.*`: only here, once, to read the numbers procurement itself
-- handed out. Migrations share one database and one order; nothing at run time crosses.

CREATE TABLE procurement.number_series_counters (
  tenant_id   uuid    NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  module_type text    NOT NULL,
  fy_start    integer NOT NULL,
  last_number bigint  NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT number_series_counters_pkey PRIMARY KEY (tenant_id, module_type, fy_start),
  CONSTRAINT number_series_counters_series_fkey FOREIGN KEY (tenant_id, module_type)
    REFERENCES procurement.number_series (tenant_id, module_type) ON DELETE CASCADE,
  CONSTRAINT number_series_counters_last_number_check CHECK (last_number >= 0),
  CONSTRAINT number_series_counters_fy_start_check CHECK (fy_start BETWEEN 2000 AND 2999)
);

ALTER TABLE procurement.number_series_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE procurement.number_series_counters FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON procurement.number_series_counters AS RESTRICTIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());
CREATE POLICY tenant_access ON procurement.number_series_counters AS PERMISSIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());

REVOKE ALL ON procurement.number_series_counters FROM PUBLIC;
-- Nothing deletes a counter, and a deleted one re-issues statutory numbers. No DELETE, here or on the
-- series it hangs from, which would take it along; and no TRUNCATE, which is not subject to RLS.
GRANT SELECT, INSERT, UPDATE ON procurement.number_series_counters TO app_runtime;
REVOKE DELETE ON procurement.number_series FROM app_runtime;

COMMENT ON TABLE procurement.number_series_counters IS
  'A series'' count in each financial year it has issued in. What a series that restarts each year counts on; what one that does not carries on from if that is turned on.';
COMMENT ON COLUMN procurement.number_series.series_fy IS
  'The financial year most recently issued in, spelled as it was then. A reading: which number comes next is the year''s own counter.';
COMMENT ON COLUMN procurement.number_series.last_number IS
  'The counter of a series that does not restart. Of one that does, the highest number issued in any year, so turning restart off cannot re-issue one.';

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT d.tenant_id FROM tenancy.tenant_directory d ORDER BY d.tenant_id LOOP
    PERFORM set_config('app.tenant_id', v_tenant::text, true);

    -- what 0099 meant to do: a provisional statutory series restarts each year; a format somebody saved is theirs
    UPDATE procurement.number_series
       SET reset_each_fy = true, updated_at = now()
     WHERE tenant_id = v_tenant
       AND module_type IN ('payment_voucher', 'tax_invoice')
       AND status = 'provisional'
       AND include_fy
       AND NOT reset_each_fy;

    INSERT INTO procurement.number_series_counters (tenant_id, module_type, fy_start, last_number)
    WITH issued AS (
      SELECT 'payment_voucher' AS module_type, number, paid_on AS dated
        FROM finance.vendor_payments WHERE tenant_id = v_tenant
      UNION ALL
      SELECT 'tax_invoice', number, invoice_date
        FROM finance.client_invoices WHERE tenant_id = v_tenant
      UNION ALL
      -- a purchase order has no document date: its year was the clock's when it was raised, in India
      SELECT 'purchase_order', number, (created_at AT TIME ZONE 'Asia/Kolkata')::date
        FROM procurement.purchase_orders WHERE tenant_id = v_tenant
    ),
    read AS (
      SELECT i.module_type, i.dated,
             (regexp_match(i.number, '(?:^|[^0-9])([0-9]{1,18})$'))[1]                               AS digits,
             regexp_match(i.number, '(?:^|[^0-9])([0-9]{4})-([0-9]{2})[^0-9]+[0-9]+$')              AS long_pair,
             regexp_match(i.number, '(?:^|[^0-9])([0-9]{2})-([0-9]{2})[^0-9]+[0-9]+$')              AS short_pair,
             regexp_match(i.number, '(?:^|[^0-9])([0-9]{4})[^0-9]+[0-9]+$')                         AS long_one,
             regexp_match(i.number, '(?:^|[^0-9])([0-9]{2})[^0-9]+[0-9]+$')                         AS short_one
        FROM issued i
        JOIN procurement.number_series s ON s.tenant_id = v_tenant AND s.module_type = i.module_type
       WHERE i.module_type <> 'purchase_order' OR starts_with(i.number, s.prefix || s.separator)
    ),
    counted AS (
      SELECT module_type, digits::bigint AS seq,
             CASE
               WHEN long_pair[1]::int BETWEEN 2000 AND 2999 AND (long_pair[1]::int + 1) % 100 = long_pair[2]::int THEN long_pair[1]::int
               WHEN (short_pair[1]::int + 1) % 100 = short_pair[2]::int THEN 2000 + short_pair[1]::int
               WHEN long_one[1]::int BETWEEN 2000 AND 2999 THEN long_one[1]::int
               WHEN short_one IS NOT NULL THEN 2000 + short_one[1]::int
               ELSE EXTRACT(YEAR FROM dated)::int - CASE WHEN EXTRACT(MONTH FROM dated) < 4 THEN 1 ELSE 0 END
             END AS fy
        FROM read
       WHERE digits IS NOT NULL
    )
    SELECT v_tenant, d.module_type, d.fy, max(d.seq)
      FROM counted d
     WHERE d.fy BETWEEN 2000 AND 2999
     GROUP BY d.module_type, d.fy;

    -- `last_number` at or past every year's counter, as the allocator keeps it from here on
    UPDATE procurement.number_series s
       SET last_number = c.highest
      FROM (
        SELECT module_type, max(last_number) AS highest
          FROM procurement.number_series_counters
         WHERE tenant_id = v_tenant
         GROUP BY module_type
      ) c
     WHERE s.tenant_id = v_tenant AND s.module_type = c.module_type AND s.last_number < c.highest;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;

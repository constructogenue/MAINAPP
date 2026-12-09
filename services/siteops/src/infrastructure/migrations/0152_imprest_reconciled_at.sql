-- 0152 — an imprest request records when it was reconciled (J-14).
--
-- Forward-only. Never edit this file.
--
-- Site cash spent is shown with the week's site figures, so the product has to know which week a reconciliation fell in,
-- and nothing recorded it: `updated_at` moves on any write. `reconciled_at` is written by the reconciliation alone, and a
-- request carries it exactly when it is reconciled, as it carries `amount_reconciled` and `reconciled_by` (0038's
-- `imprest_requests_reconcile_check`).
--
-- The back-fill is the reconciled requests' `updated_at`: reconciled is the last state a request reaches, and nothing writes
-- a reconciled request again, so its last write was its reconciliation. It runs tenant by tenant inside each tenant's
-- context, as 0140 and 0150 do: the migrator does not bypass row-level security, and with no tenant set the forced
-- policies admit no row. The CHECK is added after it, so it judges rows that already carry the day.

ALTER TABLE siteops.imprest_requests ADD COLUMN reconciled_at timestamptz;

DO $$
DECLARE
  tenant uuid;
BEGIN
  FOR tenant IN SELECT tenancy.tenant_ids_for_jobs() LOOP
    PERFORM set_config('app.tenant_id', tenant::text, true);
    UPDATE siteops.imprest_requests SET reconciled_at = updated_at WHERE status = 'reconciled' AND reconciled_at IS NULL;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;

ALTER TABLE siteops.imprest_requests ADD CONSTRAINT imprest_requests_reconciled_at_check
  CHECK ((status = 'reconciled') = (reconciled_at IS NOT NULL));

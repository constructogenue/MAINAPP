-- 0123 — An imprest is sanctioned within what was asked, by someone other than who asked.
--
-- Forward-only. Never edit this file.
--
-- (Rewritten once before it was committed, on 2026-11-05, from two NOT VALID CHECKs to this trigger: a NOT VALID CHECK
-- still judges every later update, so a pre-rule row could not be reconciled. The runner records ids, not contents, so
-- every database that ran the first version was checked before the rewrite was kept: none outside the throwaway ones.)
--
-- Sanctioning checked nothing but `amount_sanctioned >= 0`: a site login could ask for ₹5,000 and sanction ₹50,000 to
-- itself (RPT-C-6). `sanctionImprest` now refuses both (403 for one's own request, 400 above the request); this holds
-- the same two rules in the table, because a rule held only in application code is a rule the next write path can
-- miss (the reconciliation ceiling is held the same way, 0038).
--
-- A trigger on the act of sanctioning, not a CHECK. Both are rules about the sanction, so they are judged when a
-- sanction is written: an insert, or an update that sets the sanctioned amount, the sanctioner, or the figures they are
-- judged against. A CHECK is re-judged on every later update of the row, even one marked NOT VALID, so an imprest
-- self-sanctioned or over-sanctioned before this migration could then never be reconciled: the reconciliation's own
-- update would be refused for a sanction it did not make. Rows already stored stay as they were recorded, and can be
-- reconciled; a fresh database holds none.
--
-- Each refusal names its rule as the constraint, so it reaches the route as the constraint it stands for.

CREATE FUNCTION siteops.imprest_sanction_limits() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.sanctioned_by IS NOT NULL AND NEW.sanctioned_by = NEW.requested_by THEN
    RAISE EXCEPTION 'an imprest is sanctioned by someone other than the person who requested it'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'imprest_requests_sanctioner_not_requester_check';
  END IF;
  IF NEW.amount_sanctioned IS NOT NULL AND NEW.amount_sanctioned > NEW.amount_requested THEN
    RAISE EXCEPTION 'an imprest is sanctioned within the amount requested'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'imprest_requests_sanction_within_request_check';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION siteops.imprest_sanction_limits() FROM PUBLIC;

CREATE TRIGGER imprest_requests_sanction_limits
  BEFORE INSERT OR UPDATE OF amount_sanctioned, sanctioned_by, amount_requested, requested_by
  ON siteops.imprest_requests
  FOR EACH ROW EXECUTE FUNCTION siteops.imprest_sanction_limits();

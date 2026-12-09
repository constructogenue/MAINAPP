-- Indexes that give a list its order (later-list item 11).
--
-- Each list pages by a keyset: ORDER BY <key>, id, then LIMIT. An index on
-- (tenant_id, <key>, id) in the same direction lets a page be read straight off
-- the index, the tenant condition from the RLS policy as its index condition:
-- no sort of every row the tenant has, whatever that grows to. Audited with the
-- planner forbidden to scan or sort (enable_seqscan, enable_sort off), which is
-- how an index that can serve a query is told from one the planner merely
-- prefers at demo volumes; the lists left without one, and why, are in
-- docs/ARCHITECTURE.md section 6.

-- Daily reports, latest day first, firm-wide.
CREATE INDEX daily_reports_list_idx ON siteops.daily_reports (tenant_id, report_date DESC, id DESC);
-- A project's site cash, measurements and surveys, newest first.
CREATE INDEX imprest_requests_list_idx ON siteops.imprest_requests (tenant_id, project_id, created_at DESC, id DESC);
CREATE INDEX measurement_records_list_idx ON siteops.measurement_records (tenant_id, project_id, measured_on DESC, id DESC);
CREATE INDEX site_recces_list_idx ON siteops.site_recces (tenant_id, project_id, recce_on DESC, id DESC);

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

-- Projects, newest first.
CREATE INDEX projects_list_idx ON projects.projects (tenant_id, created_at DESC, id DESC);
-- The pipeline, largest first.
CREATE INDEX leads_list_idx ON projects.leads (tenant_id, estimated_value DESC, id DESC);

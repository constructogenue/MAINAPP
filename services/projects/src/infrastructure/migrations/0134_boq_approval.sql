-- A BOQ's lines wait for the chain "BOQ approval" before anything is ordered
-- against them (J-12). There is no schedule record to approve: a project's lines
-- are its schedule, so the chain's subject is the project and the lines carry
-- whether they have been through it.
--
-- `awaiting_approval` is added false and its default then turned true, in two
-- statements, so every line already here stays orderable: orders stand against
-- them, and approving them now would record a decision nobody took. Every line
-- written from here on starts waiting, and an edit puts one back.
--
-- `boq_round` numbers the passes. Any write to a project's lines starts a new
-- one, because what was approved at an earlier stage was a different schedule
-- (RPT-D-4). `boq_changed_at` is how long it has waited.
--
-- `written_by` is who wrote each line. The chain's separation of duties compares
-- every approver against every line still waiting: with only the last writer to
-- go on, one person could write ten lines, have a colleague touch one, and approve
-- their own ten. `boq_changed_by` is that last writer, whom the history names.

ALTER TABLE projects.boq_items
  ADD COLUMN awaiting_approval boolean NOT NULL DEFAULT false;
ALTER TABLE projects.boq_items
  ALTER COLUMN awaiting_approval SET DEFAULT true;
ALTER TABLE projects.boq_items
  ADD COLUMN written_by uuid,
  ADD CONSTRAINT boq_items_written_by_fkey
    FOREIGN KEY (tenant_id, written_by)
    REFERENCES identity.principals (tenant_id, id) ON DELETE RESTRICT;

CREATE INDEX boq_items_awaiting_idx
  ON projects.boq_items (tenant_id, project_id)
  WHERE awaiting_approval;

ALTER TABLE projects.projects
  ADD COLUMN boq_round      integer NOT NULL DEFAULT 1,
  ADD COLUMN boq_changed_by uuid,
  ADD COLUMN boq_changed_at timestamptz,
  ADD CONSTRAINT projects_boq_changed_by_fkey
    FOREIGN KEY (tenant_id, boq_changed_by)
    REFERENCES identity.principals (tenant_id, id) ON DELETE RESTRICT;

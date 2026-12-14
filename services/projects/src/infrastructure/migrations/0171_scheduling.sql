-- 0171 — Advanced WBS, CPM Scheduling, Baselines & Procurement Linkage
-- Forward-only. Never edit this file.

CREATE TABLE projects.wbs_nodes (
  tenant_id   uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id          uuid NOT NULL,
  project_id  uuid NOT NULL,
  parent_id   uuid,
  node_type   text NOT NULL,
  code        text NOT NULL,
  name        text NOT NULL,
  floor_label text NOT NULL DEFAULT '',
  zone_label  text NOT NULL DEFAULT '',
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wbs_nodes_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT wbs_nodes_type_check CHECK (node_type IN ('phase', 'floor', 'zone', 'work_package')),
  CONSTRAINT wbs_nodes_project_fk FOREIGN KEY (tenant_id, project_id) REFERENCES projects.projects (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT wbs_nodes_parent_fk FOREIGN KEY (tenant_id, parent_id) REFERENCES projects.wbs_nodes (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE projects.schedule_templates (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  name         text NOT NULL,
  description  text NOT NULL DEFAULT '',
  is_default   boolean NOT NULL DEFAULT false,
  items_json   jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT schedule_templates_pkey PRIMARY KEY (tenant_id, id)
);

CREATE TABLE projects.schedule_activities (
  tenant_id              uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                     uuid NOT NULL,
  project_id             uuid NOT NULL,
  wbs_node_id            uuid,
  activity_code          text NOT NULL,
  name                   text NOT NULL,
  is_milestone           boolean NOT NULL DEFAULT false,
  floor_location         text NOT NULL DEFAULT '',
  department_name        text NOT NULL DEFAULT '',
  primary_employee_id    uuid,
  supporting_employee_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  reporting_manager_id   uuid,
  vendor_id              uuid,
  boq_item_id            uuid,
  purchase_order_id      uuid,
  expected_delivery_date date,

  -- Baseline (immutable once approved; never overwritten silently)
  baseline_start         date,
  baseline_finish        date,
  -- Current approved schedule
  planned_start          date NOT NULL,
  planned_finish         date NOT NULL,
  planned_duration_days  integer NOT NULL DEFAULT 1,
  -- Actuals & CPM forecast
  actual_start           date,
  actual_finish          date,
  forecast_start         date,
  forecast_finish        date,

  planned_qty_micros     bigint NOT NULL DEFAULT 0,
  completed_qty_micros   bigint NOT NULL DEFAULT 0,
  provisional_qty_micros bigint NOT NULL DEFAULT 0,
  uom                    text NOT NULL DEFAULT 'ls',
  planned_progress_bp    integer NOT NULL DEFAULT 0,
  actual_progress_bp     integer NOT NULL DEFAULT 0,
  weightage_bp           integer NOT NULL DEFAULT 100,

  priority               text NOT NULL DEFAULT 'medium',
  status                 text NOT NULL DEFAULT 'not_started',
  is_critical            boolean NOT NULL DEFAULT false,
  total_float_days       integer NOT NULL DEFAULT 0,
  delay_days             integer NOT NULL DEFAULT 0,
  delay_reason_type      text NOT NULL DEFAULT '',
  delay_reason           text NOT NULL DEFAULT '',
  blocker_department     text NOT NULL DEFAULT '',
  blocker_owner_id       uuid,
  supporting_docs_json   jsonb NOT NULL DEFAULT '[]'::jsonb,

  version                integer NOT NULL DEFAULT 1,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT schedule_activities_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT schedule_activities_code_key UNIQUE (tenant_id, project_id, activity_code),
  CONSTRAINT schedule_activities_dates_check CHECK (planned_finish >= planned_start),
  CONSTRAINT schedule_activities_priority_check CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  CONSTRAINT schedule_activities_status_check CHECK (status IN ('not_started', 'in_progress', 'delayed', 'at_risk', 'ahead', 'completed', 'blocked')),
  CONSTRAINT schedule_activities_project_fk FOREIGN KEY (tenant_id, project_id) REFERENCES projects.projects (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT schedule_activities_wbs_fk FOREIGN KEY (tenant_id, wbs_node_id) REFERENCES projects.wbs_nodes (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE projects.activity_dependencies (
  tenant_id       uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id              uuid NOT NULL,
  project_id      uuid NOT NULL,
  predecessor_id  uuid NOT NULL,
  successor_id    uuid NOT NULL,
  dep_type        text NOT NULL DEFAULT 'FS',
  lag_days        integer NOT NULL DEFAULT 0,
  CONSTRAINT activity_deps_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT activity_deps_unique UNIQUE (tenant_id, predecessor_id, successor_id),
  CONSTRAINT activity_deps_no_self CHECK (predecessor_id <> successor_id),
  CONSTRAINT activity_deps_type_check CHECK (dep_type IN ('FS', 'SS', 'FF', 'SF')),
  CONSTRAINT activity_deps_pred_fk FOREIGN KEY (tenant_id, predecessor_id) REFERENCES projects.schedule_activities (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT activity_deps_succ_fk FOREIGN KEY (tenant_id, successor_id) REFERENCES projects.schedule_activities (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE projects.schedule_baselines (
  tenant_id        uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id               uuid NOT NULL,
  project_id       uuid NOT NULL,
  baseline_no      integer NOT NULL,
  name             text NOT NULL,
  approved_by      uuid NOT NULL,
  approved_at      timestamptz NOT NULL DEFAULT now(),
  snapshot_json    jsonb NOT NULL,
  CONSTRAINT schedule_baselines_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT schedule_baselines_num_key UNIQUE (tenant_id, project_id, baseline_no),
  CONSTRAINT schedule_baselines_proj_fk FOREIGN KEY (tenant_id, project_id) REFERENCES projects.projects (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE projects.schedule_revisions (
  tenant_id        uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id               uuid NOT NULL,
  project_id       uuid NOT NULL,
  activity_id      uuid,
  revision_no      integer NOT NULL,
  change_summary   text NOT NULL,
  reason           text NOT NULL DEFAULT '',
  changed_by       uuid NOT NULL,
  approved_by      uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT schedule_revisions_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT schedule_revisions_proj_fk FOREIGN KEY (tenant_id, project_id) REFERENCES projects.projects (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX schedule_act_proj_idx ON projects.schedule_activities (tenant_id, project_id, planned_start);
CREATE INDEX schedule_act_emp_idx ON projects.schedule_activities (tenant_id, primary_employee_id, status);
CREATE INDEX schedule_act_po_idx ON projects.schedule_activities (tenant_id, purchase_order_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON projects.wbs_nodes, projects.schedule_templates, projects.schedule_activities, projects.activity_dependencies, projects.schedule_baselines, projects.schedule_revisions TO app_runtime;

DO $$
DECLARE tbl text;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY['wbs_nodes', 'schedule_templates', 'schedule_activities', 'activity_dependencies', 'schedule_baselines', 'schedule_revisions'])
  LOOP
    EXECUTE format('ALTER TABLE projects.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE projects.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON projects.%I AS RESTRICTIVE FOR ALL USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id())',
      tbl
    );
  END LOOP;
END $$;

-- 0179 — Enterprise Scheduling: Calendars, Productivity Benchmarks, Readiness Gates, Free Float & Full Baselines
-- Forward-only. Never edit this file.

CREATE TABLE projects.project_calendars (
  tenant_id                 uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  project_id                uuid NOT NULL,
  project_type              text NOT NULL DEFAULT 'corporate_office',
  area_sqft                 integer NOT NULL DEFAULT 0,
  floors_count              integer NOT NULL DEFAULT 1,
  mobilization_date         date,
  contractual_handover_date date,
  working_days              integer[] NOT NULL DEFAULT ARRAY[1,2,3,4,5,6],
  holidays_json             jsonb NOT NULL DEFAULT '[]'::jsonb,
  daily_hours               numeric(4,1) NOT NULL DEFAULT 8.0,
  site_restrictions         text NOT NULL DEFAULT '',
  updated_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_calendars_pkey PRIMARY KEY (tenant_id, project_id),
  CONSTRAINT project_calendars_proj_fk FOREIGN KEY (tenant_id, project_id) REFERENCES projects.projects (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE projects.project_calendars ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects.project_calendars FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON projects.project_calendars AS RESTRICTIVE USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id());
CREATE POLICY tenant_access ON projects.project_calendars AS PERMISSIVE FOR ALL TO PUBLIC USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON projects.project_calendars TO app_runtime;

CREATE TABLE projects.trade_productivity_benchmarks (
  tenant_id             uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                    uuid NOT NULL,
  project_id            uuid,
  trade_name            text NOT NULL,
  uom                   text NOT NULL DEFAULT 'sqft',
  output_per_day_micros bigint NOT NULL DEFAULT 100000000,
  default_crew_size     integer NOT NULL DEFAULT 4,
  default_lead_time_days integer NOT NULL DEFAULT 7,
  is_assumed            boolean NOT NULL DEFAULT true,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trade_benchmarks_pkey PRIMARY KEY (tenant_id, id)
);

ALTER TABLE projects.trade_productivity_benchmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects.trade_productivity_benchmarks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON projects.trade_productivity_benchmarks AS RESTRICTIVE USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id());
CREATE POLICY tenant_access ON projects.trade_productivity_benchmarks AS PERMISSIVE FOR ALL TO PUBLIC USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON projects.trade_productivity_benchmarks TO app_runtime;

-- Expand WBS hierarchy to full commercial interior levels
ALTER TABLE projects.wbs_nodes DROP CONSTRAINT IF EXISTS wbs_nodes_type_check;
ALTER TABLE projects.wbs_nodes ADD CONSTRAINT wbs_nodes_type_check
  CHECK (node_type IN ('phase', 'floor', 'zone', 'room', 'trade', 'work_package', 'subactivity'));

-- Expand schedule_activities for Free Float, Productivity, Readiness Gates, Procurement & EVM
ALTER TABLE projects.schedule_activities
  ADD COLUMN IF NOT EXISTS free_float_days            integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS parent_activity_id         uuid,
  ADD COLUMN IF NOT EXISTS trade_name                 text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS room_label                 text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS planned_productivity_micros bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS crew_count                 integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS required_manpower          integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS lead_time_days             integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS latest_order_date          date,
  ADD COLUMN IF NOT EXISTS material_spec              text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS material_approval_status   text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS readiness_gates_json       jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS is_ready                   boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS budget_paise               bigint NOT NULL DEFAULT 0;

ALTER TABLE projects.schedule_activities DROP CONSTRAINT IF EXISTS schedule_activities_status_check;
ALTER TABLE projects.schedule_activities ADD CONSTRAINT schedule_activities_status_check
  CHECK (status IN ('not_started', 'ready', 'in_progress', 'delayed', 'at_risk', 'ahead', 'completed', 'blocked'));

CREATE INDEX IF NOT EXISTS schedule_activities_boq_idx ON projects.schedule_activities (tenant_id, project_id, boq_item_id);
CREATE INDEX IF NOT EXISTS schedule_activities_emp_idx ON projects.schedule_activities (tenant_id, primary_employee_id);
CREATE INDEX IF NOT EXISTS schedule_activities_order_idx ON projects.schedule_activities (tenant_id, latest_order_date);

-- Full baseline snapshots (activities + dependencies + WBS + calendar)
ALTER TABLE projects.schedule_baselines
  ADD COLUMN IF NOT EXISTS dependencies_json          jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS wbs_json                   jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS calendar_json              jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS contractual_handover_date  date,
  ADD COLUMN IF NOT EXISTS reason                     text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS is_locked                  boolean NOT NULL DEFAULT true;

-- Recovery plan scenario modeling & approval
ALTER TABLE siteops.delay_recovery_plans
  ADD COLUMN IF NOT EXISTS scenario_type              text NOT NULL DEFAULT 'additional_manpower',
  ADD COLUMN IF NOT EXISTS estimated_gain_days        integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS estimated_cost_paise       bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS approved_by                uuid,
  ADD COLUMN IF NOT EXISTS approved_at                timestamptz;

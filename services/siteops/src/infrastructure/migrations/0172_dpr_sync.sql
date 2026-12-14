-- 0172 — Schedule-Driven DPR, Manpower, Recovery Plans & Audit Trail
-- Forward-only. Never edit this file.

CREATE TABLE siteops.dpr_submissions (
  tenant_id       uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id              uuid NOT NULL,
  project_id      uuid NOT NULL,
  reporting_date  date NOT NULL,
  employee_id     uuid NOT NULL,
  status          text NOT NULL DEFAULT 'draft',
  submitted_at    timestamptz,
  reviewed_by     uuid,
  reviewed_at     timestamptz,
  rejection_reason text NOT NULL DEFAULT '',
  next_day_plan   text NOT NULL DEFAULT '',
  general_remarks text NOT NULL DEFAULT '',
  version         integer NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dpr_submissions_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT dpr_submissions_unique UNIQUE (tenant_id, project_id, reporting_date, employee_id),
  CONSTRAINT dpr_status_check CHECK (status IN ('draft', 'submitted', 'approved', 'rejected', 'reversed'))
);

CREATE TABLE siteops.dpr_entries (
  tenant_id              uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                     uuid NOT NULL,
  submission_id          uuid NOT NULL,
  project_id             uuid NOT NULL,
  activity_id            uuid,
  is_unplanned           boolean NOT NULL DEFAULT false,
  unplanned_title        text NOT NULL DEFAULT '',
  floor_location         text NOT NULL DEFAULT '',
  vendor_name            text NOT NULL DEFAULT '',
  planned_daily_micros   bigint NOT NULL DEFAULT 0,
  actual_daily_micros    bigint NOT NULL DEFAULT 0,
  prev_cum_micros        bigint NOT NULL DEFAULT 0,
  curr_cum_micros        bigint NOT NULL DEFAULT 0,
  manpower_count         integer NOT NULL DEFAULT 0,
  work_performed         text NOT NULL DEFAULT '',
  material_status        text NOT NULL DEFAULT 'available',
  constraints_text       text NOT NULL DEFAULT '',
  delay_reason_type      text NOT NULL DEFAULT '',
  delay_reason           text NOT NULL DEFAULT '',
  blocker_department     text NOT NULL DEFAULT '',
  photos_json            jsonb NOT NULL DEFAULT '[]'::jsonb,
  remarks                text NOT NULL DEFAULT '',
  created_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dpr_entries_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT dpr_entries_sub_fk FOREIGN KEY (tenant_id, submission_id) REFERENCES siteops.dpr_submissions (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT dpr_entries_nonneg CHECK (actual_daily_micros >= 0 AND manpower_count >= 0)
);

CREATE TABLE siteops.delay_recovery_plans (
  tenant_id              uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                     uuid NOT NULL,
  project_id             uuid NOT NULL,
  activity_id            uuid NOT NULL,
  owner_employee_id      uuid NOT NULL,
  reason_type            text NOT NULL,
  root_cause             text NOT NULL,
  corrective_action      text NOT NULL,
  committed_finish_date  date NOT NULL,
  status                 text NOT NULL DEFAULT 'open',
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT delay_recovery_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT delay_recovery_status_check CHECK (status IN ('open', 'in_progress', 'closed'))
);

CREATE INDEX dpr_sub_proj_date_idx ON siteops.dpr_submissions (tenant_id, project_id, reporting_date);
CREATE INDEX dpr_entries_act_idx ON siteops.dpr_entries (tenant_id, activity_id);
CREATE INDEX recovery_proj_act_idx ON siteops.delay_recovery_plans (tenant_id, project_id, activity_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON siteops.dpr_submissions, siteops.dpr_entries, siteops.delay_recovery_plans TO app_runtime;

DO $$
DECLARE tbl text;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY['dpr_submissions', 'dpr_entries', 'delay_recovery_plans'])
  LOOP
    EXECUTE format('ALTER TABLE siteops.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE siteops.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON siteops.%I AS RESTRICTIVE FOR ALL USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id())',
      tbl
    );
  END LOOP;
END $$;

-- 0176 — Enterprise HRMS Expansion (PTS Parity)
-- Forward-only. Never edit this file.

ALTER TABLE hrms.employees
  ADD COLUMN IF NOT EXISTS aadhaar_masked text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS gender text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS date_of_birth date,
  ADD COLUMN IF NOT EXISTS location text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS work_mode text NOT NULL DEFAULT 'onsite',
  ADD COLUMN IF NOT EXISTS employment_type text NOT NULL DEFAULT 'full_time',
  ADD COLUMN IF NOT EXISTS notice_period_days integer NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS bank_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS esic_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS probation_end_date date,
  ADD COLUMN IF NOT EXISTS exit_reason text NOT NULL DEFAULT '';

ALTER TABLE hrms.salary_structures
  ADD COLUMN IF NOT EXISTS special_allowance_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS conveyance_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS medical_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pt_deduction_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS esic_deduction_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS employer_pf_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ctc_monthly_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_regime text NOT NULL DEFAULT 'new';

ALTER TABLE hrms.payroll_runs
  ADD COLUMN IF NOT EXISTS basic_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS hra_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allowances_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pf_deduction_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tds_deduction_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pt_deduction_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS other_deductions_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS adjustments_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_locked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS paid_at timestamptz;

CREATE TABLE IF NOT EXISTS hrms.onboarding_tasks (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  employee_id  uuid NOT NULL,
  phase        text NOT NULL DEFAULT 'onboarding',
  title        text NOT NULL,
  category     text NOT NULL DEFAULT 'HR',
  assigned_to  text NOT NULL DEFAULT '',
  due_date     date,
  status       text NOT NULL DEFAULT 'pending',
  completed_at timestamptz,
  notes        text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT onboarding_tasks_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT onboarding_phase_check CHECK (phase IN ('onboarding', 'exit')),
  CONSTRAINT onboarding_status_check CHECK (status IN ('pending', 'in_progress', 'completed')),
  CONSTRAINT onboarding_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hrms.comp_off_requests (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  employee_id  uuid NOT NULL,
  worked_date  date NOT NULL,
  days_count   numeric(4,1) NOT NULL DEFAULT 1,
  reason       text NOT NULL DEFAULT '',
  status       text NOT NULL DEFAULT 'pending',
  reviewed_by  uuid,
  reviewed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT comp_off_requests_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT comp_off_status_check CHECK (status IN ('pending', 'approved', 'rejected')),
  CONSTRAINT comp_off_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hrms.monthly_attendance_locks (
  tenant_id  uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id         uuid NOT NULL,
  period_ym  text NOT NULL,
  locked_by  uuid,
  locked_at  timestamptz NOT NULL DEFAULT now(),
  notes      text NOT NULL DEFAULT '',
  CONSTRAINT monthly_attendance_locks_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT monthly_attendance_locks_ym_key UNIQUE (tenant_id, period_ym)
);

CREATE TABLE IF NOT EXISTS hrms.payroll_adjustments (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  employee_id  uuid NOT NULL,
  period_ym    text NOT NULL,
  kind         text NOT NULL DEFAULT 'bonus',
  title        text NOT NULL,
  amount_paise bigint NOT NULL DEFAULT 0,
  remarks      text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payroll_adjustments_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT payroll_adj_kind_check CHECK (kind IN ('bonus', 'reimbursement', 'deduction', 'advance_recovery')),
  CONSTRAINT payroll_adj_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hrms.tax_declarations (
  tenant_id              uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                     uuid NOT NULL,
  employee_id            uuid NOT NULL,
  financial_year         text NOT NULL,
  regime                 text NOT NULL DEFAULT 'new',
  sec_80c_paise          bigint NOT NULL DEFAULT 0,
  sec_80d_paise          bigint NOT NULL DEFAULT 0,
  hra_rent_paise         bigint NOT NULL DEFAULT 0,
  home_loan_interest_paise bigint NOT NULL DEFAULT 0,
  nps_80ccd_paise        bigint NOT NULL DEFAULT 0,
  other_exemptions_paise bigint NOT NULL DEFAULT 0,
  status                 text NOT NULL DEFAULT 'draft',
  reviewer_notes         text NOT NULL DEFAULT '',
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tax_declarations_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT tax_decl_emp_fy_key UNIQUE (tenant_id, employee_id, financial_year),
  CONSTRAINT tax_decl_regime_check CHECK (regime IN ('new', 'old')),
  CONSTRAINT tax_decl_status_check CHECK (status IN ('draft', 'submitted', 'verified', 'rejected')),
  CONSTRAINT tax_decl_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hrms.appraisal_cycles (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  name         text NOT NULL,
  period_label text NOT NULL DEFAULT '',
  start_date   date NOT NULL,
  end_date     date NOT NULL,
  status       text NOT NULL DEFAULT 'active',
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT appraisal_cycles_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT appraisal_cycle_status_check CHECK (status IN ('draft', 'active', 'closed'))
);

CREATE TABLE IF NOT EXISTS hrms.appraisal_goals (
  tenant_id     uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id            uuid NOT NULL,
  cycle_id      uuid NOT NULL,
  employee_id   uuid NOT NULL,
  title         text NOT NULL,
  metric_target text NOT NULL DEFAULT '',
  weightage     integer NOT NULL DEFAULT 25,
  progress_pct  integer NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'on_track',
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT appraisal_goals_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT appraisal_goal_status_check CHECK (status IN ('on_track', 'at_risk', 'completed')),
  CONSTRAINT appraisal_goal_cycle_fk FOREIGN KEY (tenant_id, cycle_id) REFERENCES hrms.appraisal_cycles (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT appraisal_goal_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hrms.appraisals (
  tenant_id        uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id               uuid NOT NULL,
  cycle_id         uuid NOT NULL,
  employee_id      uuid NOT NULL,
  self_rating      numeric(3,1),
  self_comments    text NOT NULL DEFAULT '',
  manager_rating   numeric(3,1),
  manager_comments text NOT NULL DEFAULT '',
  final_rating     numeric(3,1),
  increment_pct    numeric(5,2) NOT NULL DEFAULT 0,
  status           text NOT NULL DEFAULT 'pending',
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT appraisals_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT appraisals_cycle_emp_key UNIQUE (tenant_id, cycle_id, employee_id),
  CONSTRAINT appraisals_status_check CHECK (status IN ('pending', 'self_submitted', 'reviewed', 'completed')),
  CONSTRAINT appraisals_cycle_fk FOREIGN KEY (tenant_id, cycle_id) REFERENCES hrms.appraisal_cycles (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT appraisals_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hrms.loans_advances (
  tenant_id       uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id              uuid NOT NULL,
  employee_id     uuid NOT NULL,
  kind            text NOT NULL DEFAULT 'salary_advance',
  principal_paise bigint NOT NULL DEFAULT 0,
  emi_paise       bigint NOT NULL DEFAULT 0,
  tenure_months   integer NOT NULL DEFAULT 1,
  remaining_paise bigint NOT NULL DEFAULT 0,
  reason          text NOT NULL DEFAULT '',
  status          text NOT NULL DEFAULT 'pending',
  approved_by     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT loans_advances_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT loans_kind_check CHECK (kind IN ('salary_advance', 'loan')),
  CONSTRAINT loans_status_check CHECK (status IN ('pending', 'approved', 'active', 'closed', 'rejected')),
  CONSTRAINT loans_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hrms.assets (
  tenant_id               uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                      uuid NOT NULL,
  asset_tag               text NOT NULL,
  category                text NOT NULL DEFAULT 'Laptop',
  name                    text NOT NULL,
  serial_number           text NOT NULL DEFAULT '',
  assigned_to_employee_id uuid,
  assigned_date           date,
  condition               text NOT NULL DEFAULT 'good',
  status                  text NOT NULL DEFAULT 'available',
  notes                   text NOT NULL DEFAULT '',
  created_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assets_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT assets_tag_key UNIQUE (tenant_id, asset_tag),
  CONSTRAINT assets_status_check CHECK (status IN ('available', 'assigned', 'maintenance', 'retired')),
  CONSTRAINT assets_emp_fk FOREIGN KEY (tenant_id, assigned_to_employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS hrms.helpdesk_tickets (
  tenant_id        uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id               uuid NOT NULL,
  ticket_number    text NOT NULL,
  employee_id      uuid NOT NULL,
  category         text NOT NULL DEFAULT 'General HR',
  priority         text NOT NULL DEFAULT 'medium',
  subject          text NOT NULL,
  description      text NOT NULL DEFAULT '',
  status           text NOT NULL DEFAULT 'open',
  assigned_to      text NOT NULL DEFAULT 'HR Operations',
  resolution_notes text NOT NULL DEFAULT '',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT helpdesk_tickets_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT helpdesk_priority_check CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  CONSTRAINT helpdesk_status_check CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
  CONSTRAINT helpdesk_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hrms.generated_letters (
  tenant_id     uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id            uuid NOT NULL,
  employee_id   uuid NOT NULL,
  letter_type   text NOT NULL,
  reference_no  text NOT NULL DEFAULT '',
  subject       text NOT NULL,
  body_markdown text NOT NULL DEFAULT '',
  issued_date   date NOT NULL DEFAULT CURRENT_DATE,
  issued_by     uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT generated_letters_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT letters_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hrms.announcements (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  title        text NOT NULL,
  category     text NOT NULL DEFAULT 'notice',
  priority     text NOT NULL DEFAULT 'normal',
  body         text NOT NULL DEFAULT '',
  published_by uuid,
  is_pinned    boolean NOT NULL DEFAULT false,
  expires_at   date,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT announcements_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT announcements_cat_check CHECK (category IN ('notice', 'policy', 'event', 'circular')),
  CONSTRAINT announcements_pri_check CHECK (priority IN ('normal', 'important', 'urgent'))
);

CREATE TABLE IF NOT EXISTS hrms.hrms_settings (
  tenant_id              uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                     uuid NOT NULL,
  company_display_name   text NOT NULL DEFAULT 'The Parallel Space Private Limited',
  pf_employer_pct        numeric(5,2) NOT NULL DEFAULT 12.00,
  pf_employee_pct        numeric(5,2) NOT NULL DEFAULT 12.00,
  esic_enabled           boolean NOT NULL DEFAULT true,
  pt_default_paise       bigint NOT NULL DEFAULT 20000,
  working_days_per_month integer NOT NULL DEFAULT 26,
  leave_accrual_day      integer NOT NULL DEFAULT 1,
  auto_absent_cutoff_time text NOT NULL DEFAULT '11:30',
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_settings_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT hrms_settings_tenant_key UNIQUE (tenant_id)
);

CREATE INDEX IF NOT EXISTS hrms_onboarding_emp_idx ON hrms.onboarding_tasks (tenant_id, employee_id);
CREATE INDEX IF NOT EXISTS hrms_comp_off_emp_idx ON hrms.comp_off_requests (tenant_id, employee_id);
CREATE INDEX IF NOT EXISTS hrms_payroll_adj_ym_idx ON hrms.payroll_adjustments (tenant_id, period_ym);
CREATE INDEX IF NOT EXISTS hrms_helpdesk_status_idx ON hrms.helpdesk_tickets (tenant_id, status);
CREATE INDEX IF NOT EXISTS hrms_announcements_created_idx ON hrms.announcements (tenant_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA hrms TO app_runtime;

DO $$
DECLARE tbl text;
BEGIN
  FOR tbl IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'hrms'
  LOOP
    EXECUTE format('ALTER TABLE hrms.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE hrms.%I FORCE ROW LEVEL SECURITY', tbl);
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'hrms' AND tablename = tbl AND policyname = 'tenant_isolation'
    ) THEN
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON hrms.%I AS RESTRICTIVE FOR ALL USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id())',
        tbl
      );
    END IF;
  END LOOP;
END $$;

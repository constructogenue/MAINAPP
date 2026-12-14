-- 0170 — Integrated HRMS (Migrated & Normalised from PTS HRMS)
-- Forward-only. Never edit this file.

CREATE SCHEMA IF NOT EXISTS hrms AUTHORIZATION app_migrator;
GRANT USAGE ON SCHEMA hrms TO app_runtime;

CREATE TABLE hrms.departments (
  tenant_id   uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id          uuid NOT NULL,
  code        text NOT NULL,
  name        text NOT NULL,
  head_employee_id uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT departments_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT departments_code_key UNIQUE (tenant_id, code)
);

CREATE TABLE hrms.shifts (
  tenant_id     uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id            uuid NOT NULL,
  name          text NOT NULL,
  start_time    text NOT NULL DEFAULT '09:30',
  end_time      text NOT NULL DEFAULT '18:30',
  grace_minutes integer NOT NULL DEFAULT 15,
  weekly_off_days text[] NOT NULL DEFAULT ARRAY['Sun'],
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shifts_pkey PRIMARY KEY (tenant_id, id)
);

CREATE TABLE hrms.employees (
  tenant_id           uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                  uuid NOT NULL,
  employee_code       text NOT NULL,
  principal_id        uuid,
  full_name           text NOT NULL,
  work_email          text NOT NULL DEFAULT '',
  phone               text NOT NULL DEFAULT '',
  designation         text NOT NULL DEFAULT '',
  department_id       uuid,
  reporting_manager_id uuid,
  shift_id            uuid,
  date_of_joining     date,
  date_of_exit        date,
  employment_status   text NOT NULL DEFAULT 'active',
  onboarding_status   text NOT NULL DEFAULT 'completed',
  emergency_contact   text NOT NULL DEFAULT '',
  pan                 text NOT NULL DEFAULT '',
  uan                 text NOT NULL DEFAULT '',
  bank_account_masked text NOT NULL DEFAULT '',
  ifsc_code           text NOT NULL DEFAULT '',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  version             integer NOT NULL DEFAULT 1,
  CONSTRAINT employees_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT employees_code_key UNIQUE (tenant_id, employee_code),
  CONSTRAINT employees_status_check CHECK (employment_status IN ('onboarding', 'active', 'on_notice', 'separated', 'inactive')),
  CONSTRAINT employees_dept_fk FOREIGN KEY (tenant_id, department_id) REFERENCES hrms.departments (tenant_id, id) ON DELETE SET NULL,
  CONSTRAINT employees_mgr_fk FOREIGN KEY (tenant_id, reporting_manager_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE SET NULL,
  CONSTRAINT employees_shift_fk FOREIGN KEY (tenant_id, shift_id) REFERENCES hrms.shifts (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE hrms.holiday_calendars (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  holiday_date date NOT NULL,
  name         text NOT NULL,
  is_optional  boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT holiday_calendars_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT holiday_calendars_date_key UNIQUE (tenant_id, holiday_date, name)
);

CREATE TABLE hrms.attendance_logs (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  employee_id  uuid NOT NULL,
  work_date    date NOT NULL,
  status       text NOT NULL DEFAULT 'present',
  check_in_at  timestamptz,
  check_out_at timestamptz,
  work_minutes integer NOT NULL DEFAULT 0,
  remarks      text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT attendance_logs_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT attendance_logs_emp_date_key UNIQUE (tenant_id, employee_id, work_date),
  CONSTRAINT attendance_status_check CHECK (status IN ('present', 'absent', 'half_day', 'on_leave', 'holiday', 'week_off')),
  CONSTRAINT attendance_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE hrms.leave_types (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  code         text NOT NULL,
  name         text NOT NULL,
  annual_quota integer NOT NULL DEFAULT 12,
  is_paid      boolean NOT NULL DEFAULT true,
  CONSTRAINT leave_types_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT leave_types_code_key UNIQUE (tenant_id, code)
);

CREATE TABLE hrms.leave_requests (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  employee_id  uuid NOT NULL,
  leave_type_id uuid NOT NULL,
  start_date   date NOT NULL,
  end_date     date NOT NULL,
  days_count   numeric(5,1) NOT NULL DEFAULT 1,
  reason       text NOT NULL DEFAULT '',
  status       text NOT NULL DEFAULT 'pending',
  reviewed_by  uuid,
  reviewed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT leave_requests_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT leave_dates_check CHECK (end_date >= start_date),
  CONSTRAINT leave_status_check CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  CONSTRAINT leave_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT leave_type_fk FOREIGN KEY (tenant_id, leave_type_id) REFERENCES hrms.leave_types (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE hrms.employee_documents (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  employee_id  uuid NOT NULL,
  doc_type     text NOT NULL,
  title        text NOT NULL,
  file_url     text NOT NULL DEFAULT '',
  verified     boolean NOT NULL DEFAULT false,
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT employee_documents_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT emp_docs_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE hrms.salary_structures (
  tenant_id       uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id              uuid NOT NULL,
  employee_id     uuid NOT NULL,
  effective_from  date NOT NULL,
  basic_paise     bigint NOT NULL DEFAULT 0,
  hra_paise       bigint NOT NULL DEFAULT 0,
  allowances_paise bigint NOT NULL DEFAULT 0,
  pf_deduction_paise bigint NOT NULL DEFAULT 0,
  tds_deduction_paise bigint NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT salary_structures_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT salary_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE hrms.payroll_runs (
  tenant_id       uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id              uuid NOT NULL,
  period_ym       text NOT NULL,
  employee_id     uuid NOT NULL,
  payable_days    numeric(5,1) NOT NULL DEFAULT 30,
  gross_paise     bigint NOT NULL DEFAULT 0,
  deductions_paise bigint NOT NULL DEFAULT 0,
  net_paise       bigint NOT NULL DEFAULT 0,
  status          text NOT NULL DEFAULT 'draft',
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payroll_runs_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT payroll_emp_ym_key UNIQUE (tenant_id, period_ym, employee_id),
  CONSTRAINT payroll_status_check CHECK (status IN ('draft', 'approved', 'paid')),
  CONSTRAINT payroll_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE hrms.expense_claims (
  tenant_id    uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id           uuid NOT NULL,
  employee_id  uuid NOT NULL,
  project_id   uuid,
  claim_date   date NOT NULL,
  category     text NOT NULL,
  amount_paise bigint NOT NULL,
  description  text NOT NULL DEFAULT '',
  receipt_url  text NOT NULL DEFAULT '',
  status       text NOT NULL DEFAULT 'submitted',
  approved_by  uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT expense_claims_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT expense_status_check CHECK (status IN ('submitted', 'approved', 'rejected', 'reimbursed')),
  CONSTRAINT expense_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE hrms.exit_settlements (
  tenant_id          uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                 uuid NOT NULL,
  employee_id        uuid NOT NULL,
  resignation_date   date NOT NULL,
  last_working_day   date NOT NULL,
  leave_encashment_paise bigint NOT NULL DEFAULT 0,
  recoveries_paise   bigint NOT NULL DEFAULT 0,
  net_settlement_paise bigint NOT NULL DEFAULT 0,
  clearance_status   text NOT NULL DEFAULT 'pending',
  settled_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT exit_settlements_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT exit_emp_key UNIQUE (tenant_id, employee_id),
  CONSTRAINT exit_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX hrms_employees_status_idx ON hrms.employees (tenant_id, employment_status);
CREATE INDEX hrms_employees_dept_idx ON hrms.employees (tenant_id, department_id);
CREATE INDEX hrms_leave_emp_dates_idx ON hrms.leave_requests (tenant_id, employee_id, start_date, end_date);
CREATE INDEX hrms_attendance_date_idx ON hrms.attendance_logs (tenant_id, work_date);

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA hrms TO app_runtime;

DO $$
DECLARE tbl text;
BEGIN
  FOR tbl IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'hrms'
  LOOP
    EXECUTE format('ALTER TABLE hrms.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE hrms.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON hrms.%I AS RESTRICTIVE FOR ALL USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id())',
      tbl
    );
  END LOOP;
END $$;

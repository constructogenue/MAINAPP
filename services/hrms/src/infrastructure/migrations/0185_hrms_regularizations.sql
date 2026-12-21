-- 0185 — Employee Self-Service Attendance Regularization Requests
-- Forward-only. Never edit this file.

CREATE TABLE IF NOT EXISTS hrms.attendance_regularizations (
  tenant_id           uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                  uuid NOT NULL,
  employee_id         uuid NOT NULL,
  work_date           date NOT NULL,
  requested_status    text NOT NULL DEFAULT 'present',
  requested_check_in  text,
  requested_check_out text,
  reason              text NOT NULL DEFAULT '',
  status              text NOT NULL DEFAULT 'pending',
  reviewed_by         uuid,
  reviewed_at         timestamptz,
  review_note         text NOT NULL DEFAULT '',
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT att_reg_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT att_reg_status_check CHECK (status IN ('pending', 'approved', 'rejected')),
  CONSTRAINT att_reg_req_status_check CHECK (requested_status IN ('present', 'half_day', 'on_leave')),
  CONSTRAINT att_reg_emp_fk FOREIGN KEY (tenant_id, employee_id) REFERENCES hrms.employees (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS hrms_att_reg_emp_date_idx
  ON hrms.attendance_regularizations (tenant_id, employee_id, work_date DESC);

CREATE INDEX IF NOT EXISTS hrms_att_reg_status_idx
  ON hrms.attendance_regularizations (tenant_id, status, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE hrms.attendance_regularizations TO app_runtime;

ALTER TABLE hrms.attendance_regularizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE hrms.attendance_regularizations FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'hrms' AND tablename = 'attendance_regularizations' AND policyname = 'tenant_isolation'
  ) THEN
    CREATE POLICY tenant_isolation ON hrms.attendance_regularizations
      AS RESTRICTIVE FOR ALL
      USING (tenant_id = tenancy.current_tenant_id())
      WITH CHECK (tenant_id = tenancy.current_tenant_id());
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'hrms' AND tablename = 'attendance_regularizations' AND policyname = 'tenant_access'
  ) THEN
    CREATE POLICY tenant_access ON hrms.attendance_regularizations
      AS PERMISSIVE FOR ALL
      USING (tenant_id = tenancy.current_tenant_id())
      WITH CHECK (tenant_id = tenancy.current_tenant_id());
  END IF;
END $$;

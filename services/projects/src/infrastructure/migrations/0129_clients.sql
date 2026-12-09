-- 0129 — Client Master & Full-App Client Wiring.
--
-- Forward-only. Never edit this file.
--
-- Adds `projects.clients` (tenant-scoped with RLS) and wires `client_id`
-- onto `projects.projects` and `projects.leads` so CRM, Projects,
-- Estimation, Client Billing, and Client Portal all resolve to a real client
-- record rather than free-text `client_name` strings alone.

CREATE TABLE projects.clients (
  tenant_id          uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                 uuid NOT NULL,

  code               text NOT NULL DEFAULT '',
  name               text NOT NULL,
  company_name       text NOT NULL DEFAULT '',
  contact_person     text NOT NULL DEFAULT '',
  email              text NOT NULL DEFAULT '',
  phone              text NOT NULL DEFAULT '',
  gstin              text NOT NULL DEFAULT '',
  pan                text NOT NULL DEFAULT '',
  billing_address    text NOT NULL DEFAULT '',
  city               text NOT NULL DEFAULT '',
  state              text NOT NULL DEFAULT '',
  pincode            text NOT NULL DEFAULT '',
  payment_terms      text NOT NULL DEFAULT 'Net 30',

  status             text NOT NULL DEFAULT 'active',
  onboarding_status  text NOT NULL DEFAULT 'pending',
  notes              text NOT NULL DEFAULT '',

  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  version            integer NOT NULL DEFAULT 1,

  CONSTRAINT clients_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT clients_name_nonempty CHECK (length(trim(name)) > 0),
  CONSTRAINT clients_status_check CHECK (status IN ('active', 'inactive', 'onboarding')),
  CONSTRAINT clients_onboarding_check CHECK (onboarding_status IN ('pending', 'invited', 'completed')),
  CONSTRAINT clients_version_check CHECK (version >= 1)
);

CREATE INDEX clients_name_idx ON projects.clients (tenant_id, lower(trim(name)));
CREATE INDEX clients_status_idx ON projects.clients (tenant_id, status);

ALTER TABLE projects.clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects.clients FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON projects.clients AS RESTRICTIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());
CREATE POLICY tenant_access ON projects.clients AS PERMISSIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());
REVOKE ALL ON projects.clients FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON projects.clients TO app_runtime;

ALTER TABLE projects.projects
  ADD COLUMN IF NOT EXISTS client_id uuid;

ALTER TABLE projects.projects
  DROP CONSTRAINT IF EXISTS projects_client_fkey;

ALTER TABLE projects.projects
  ADD CONSTRAINT projects_client_fkey
  FOREIGN KEY (tenant_id, client_id)
  REFERENCES projects.clients (tenant_id, id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS projects_client_idx ON projects.projects (tenant_id, client_id);

ALTER TABLE projects.leads
  ADD COLUMN IF NOT EXISTS client_id uuid;

ALTER TABLE projects.leads
  DROP CONSTRAINT IF EXISTS leads_client_fkey;

ALTER TABLE projects.leads
  ADD CONSTRAINT leads_client_fkey
  FOREIGN KEY (tenant_id, client_id)
  REFERENCES projects.clients (tenant_id, id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS leads_client_idx ON projects.leads (tenant_id, client_id);

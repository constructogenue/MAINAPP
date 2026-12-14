-- 0173 — Configurable Escalation Matrix, Delivery Logs & Report Schedules
-- Forward-only. Never edit this file.

CREATE TABLE workflow.escalation_rules (
  tenant_id          uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                 uuid NOT NULL,
  event_key          text NOT NULL,
  threshold_days     integer NOT NULL DEFAULT 0,
  recipient_role     text NOT NULL,
  notify_in_app      boolean NOT NULL DEFAULT true,
  notify_email       boolean NOT NULL DEFAULT true,
  enabled            boolean NOT NULL DEFAULT true,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT escalation_rules_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT escalation_rules_key UNIQUE (tenant_id, event_key, recipient_role)
);

CREATE TABLE workflow.notification_deliveries (
  tenant_id          uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                 uuid NOT NULL,
  dedup_key          text NOT NULL,
  channel            text NOT NULL,
  recipient          text NOT NULL,
  subject            text NOT NULL,
  link_path          text NOT NULL DEFAULT '',
  status             text NOT NULL DEFAULT 'pending',
  attempts           integer NOT NULL DEFAULT 0,
  last_error         text NOT NULL DEFAULT '',
  created_at         timestamptz NOT NULL DEFAULT now(),
  sent_at            timestamptz,
  CONSTRAINT notif_deliveries_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT notif_deliveries_dedup UNIQUE (tenant_id, dedup_key, channel, recipient)
);

CREATE TABLE workflow.report_distributions (
  tenant_id          uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id                 uuid NOT NULL,
  project_id         uuid NOT NULL,
  report_type        text NOT NULL,
  audience           text NOT NULL DEFAULT 'internal',
  recipient_emails   text[] NOT NULL DEFAULT ARRAY[]::text[],
  cadence            text NOT NULL DEFAULT 'weekly',
  enabled            boolean NOT NULL DEFAULT true,
  last_sent_at       timestamptz,
  CONSTRAINT report_dist_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT report_dist_type_check CHECK (report_type IN ('dpr', 'wpr', 'mpr', 'executive_summary')),
  CONSTRAINT report_dist_aud_check CHECK (audience IN ('internal', 'client'))
);

GRANT SELECT, INSERT, UPDATE, DELETE ON workflow.escalation_rules, workflow.notification_deliveries, workflow.report_distributions TO app_runtime;

DO $$
DECLARE tbl text;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY['escalation_rules', 'notification_deliveries', 'report_distributions'])
  LOOP
    EXECUTE format('ALTER TABLE workflow.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE workflow.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON workflow.%I AS RESTRICTIVE FOR ALL USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id())',
      tbl
    );
  END LOOP;
END $$;

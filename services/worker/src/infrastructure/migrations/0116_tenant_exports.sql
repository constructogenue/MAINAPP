-- Tenant exports: one tenant's rows, as JSON per table in a zip, stored under
-- the tenant's prefix (later-list item 12, the export half).
--
-- Asked for from the platform console, which sets the tenant it is asked for,
-- and done by the worker through pg-boss like a render (0114, 0115): the job
-- carries the tenant and this row's id, and the worker reads every table it
-- exports as `app_runtime` with that tenant set. So an export cannot contain
-- another tenant's row for the same reason a request cannot read one: the
-- policy pair, not a WHERE clause.
--
-- The row is the tenant's own record that its data was exported, by whom and
-- when; it is itself in the next export.

CREATE TABLE jobs.tenant_exports (
  tenant_id     uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id            uuid NOT NULL,

  -- A platform principal (tenancy.platform_principals). No foreign key: that
  -- table belongs to `app_auth` and no tenant role may read it; the id is
  -- recorded as the platform console resolved it.
  requested_by  uuid NOT NULL,

  state         text NOT NULL DEFAULT 'queued',
  attempts      integer NOT NULL DEFAULT 0,
  error         text,

  -- the archive, once exported
  object_key    text,
  checksum      text,
  size_bytes    bigint,
  -- table name -> row count, as written into the zip's manifest
  tables        jsonb,

  created_at    timestamptz NOT NULL DEFAULT now(),
  claimed_at    timestamptz,
  finished_at   timestamptz,

  CONSTRAINT tenant_exports_pkey PRIMARY KEY (tenant_id, id),
  CONSTRAINT tenant_exports_state_check CHECK (state IN ('queued', 'exporting', 'exported', 'failed')),
  CONSTRAINT tenant_exports_checksum_check CHECK (checksum IS NULL OR checksum ~ '^[0-9a-f]{64}$'),
  CONSTRAINT tenant_exports_size_check CHECK (size_bytes IS NULL OR size_bytes > 0),
  -- Under this tenant's prefix, and nowhere else.
  CONSTRAINT tenant_exports_key_check CHECK (
    object_key IS NULL OR object_key = 'tenants/' || tenant_id::text || '/exports/' || id::text || '.zip'
  ),
  -- exported means archived, whole
  CONSTRAINT tenant_exports_archived_check CHECK (
    (state = 'exported') = (object_key IS NOT NULL AND checksum IS NOT NULL AND size_bytes IS NOT NULL
                            AND tables IS NOT NULL AND finished_at IS NOT NULL)
  )
);

CREATE INDEX tenant_exports_tenant_idx ON jobs.tenant_exports (tenant_id);
CREATE INDEX tenant_exports_recent_idx ON jobs.tenant_exports (tenant_id, created_at DESC, id DESC);

ALTER TABLE jobs.tenant_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs.tenant_exports FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON jobs.tenant_exports AS RESTRICTIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());
CREATE POLICY tenant_access    ON jobs.tenant_exports AS PERMISSIVE  FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());

REVOKE ALL ON jobs.tenant_exports FROM PUBLIC;
-- No DELETE: an export once asked for is a record. No TRUNCATE, ever.
GRANT SELECT, INSERT, UPDATE ON jobs.tenant_exports TO app_runtime;

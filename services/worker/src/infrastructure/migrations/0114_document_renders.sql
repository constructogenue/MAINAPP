-- Document renders: the worker's queue, and each render's archive record
-- (later-list item 13, ADR-0013).
--
-- A render is asked for by the API in the same transaction as the read it is
-- built from, so a request exists exactly when its snapshot does. The worker
-- claims queued rows tenant by tenant (FOR UPDATE SKIP LOCKED), renders the
-- snapshot with Typst in an empty temporary directory, and stores two objects
-- under the tenant's prefix: the PDF, and the snapshot it was rendered from
-- with the template version. This row then names both and the PDF's checksum:
-- "show me the document you issued" is answered from the archive, never by
-- rendering again.
--
-- A queue in Postgres, as ADR-0010 has it, but in a tenant table: the inputs
-- are the tenant's data (an order, its lines, its vendor), and a queue table
-- without row-level security would be a copy of them outside isolation. So
-- this table is under the policy pair like every other, and a render is
-- claimed as a request is served: with the tenant set.

CREATE SCHEMA IF NOT EXISTS jobs AUTHORIZATION app_migrator;
GRANT USAGE ON SCHEMA jobs TO app_runtime;

CREATE TABLE jobs.document_renders (
  tenant_id       uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  id              uuid NOT NULL,

  -- what was rendered: the record, the template that shipped, its version
  entity_type     text NOT NULL,
  entity_id       uuid NOT NULL,
  template        text NOT NULL,
  template_version text NOT NULL,
  -- the input snapshot, exactly as bound; and its hash, so the same request
  -- asked twice is one render (ADR-0017, rule 7)
  inputs          jsonb NOT NULL,
  inputs_hash     text NOT NULL,

  state           text NOT NULL DEFAULT 'queued',
  attempts        integer NOT NULL DEFAULT 0,
  error           text,

  -- the archive, once rendered
  pdf_key         text,
  snapshot_key    text,
  checksum        text,

  requested_by    uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  claimed_at      timestamptz,
  rendered_at     timestamptz,

  CONSTRAINT document_renders_pkey PRIMARY KEY (tenant_id, id),
  -- Composite: referential integrity is exempt from RLS, and a single-column
  -- FK would confirm another tenant's principal exists.
  CONSTRAINT document_renders_requested_by_fkey
    FOREIGN KEY (tenant_id, requested_by)
    REFERENCES identity.principals (tenant_id, id) ON DELETE RESTRICT,
  -- Includes tenant_id, as every unique constraint here must.
  CONSTRAINT document_renders_once UNIQUE (tenant_id, entity_type, entity_id, template, template_version, inputs_hash),
  CONSTRAINT document_renders_state_check CHECK (state IN ('queued', 'rendering', 'rendered', 'failed')),
  CONSTRAINT document_renders_template_check CHECK (template ~ '^[a-z][a-z-]{1,40}$'),
  CONSTRAINT document_renders_hash_check CHECK (inputs_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT document_renders_checksum_check CHECK (checksum IS NULL OR checksum ~ '^[0-9a-f]{64}$'),
  -- Both objects under this tenant's prefix, and nowhere else. Storage is
  -- outside Postgres; the prefix is the boundary, as it is for documents.
  CONSTRAINT document_renders_keys_check CHECK (
    (pdf_key IS NULL OR pdf_key = 'tenants/' || tenant_id::text || '/renders/' || id::text || '.pdf')
    AND (snapshot_key IS NULL OR snapshot_key = 'tenants/' || tenant_id::text || '/renders/' || id::text || '.json')
  ),
  -- rendered means archived, whole
  CONSTRAINT document_renders_archived_check CHECK (
    (state = 'rendered') = (pdf_key IS NOT NULL AND snapshot_key IS NOT NULL AND checksum IS NOT NULL AND rendered_at IS NOT NULL)
  )
);

CREATE INDEX document_renders_tenant_idx ON jobs.document_renders (tenant_id);
-- what the worker claims, oldest first
CREATE INDEX document_renders_queue_idx ON jobs.document_renders (tenant_id, created_at, id) WHERE state IN ('queued', 'rendering');
-- one record's renders, newest first
CREATE INDEX document_renders_entity_idx ON jobs.document_renders (tenant_id, entity_type, entity_id, created_at DESC);

ALTER TABLE jobs.document_renders ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs.document_renders FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON jobs.document_renders AS RESTRICTIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());
CREATE POLICY tenant_access    ON jobs.document_renders AS PERMISSIVE  FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());

REVOKE ALL ON jobs.document_renders FROM PUBLIC;
-- No DELETE: a render once asked for is a record. No TRUNCATE, ever.
GRANT SELECT, INSERT, UPDATE ON jobs.document_renders TO app_runtime;

-- Idempotency keys (ADR-0017).
--
-- A create that records money, stock or a statutory document may be sent with
-- an `Idempotency-Key`. The first request with a key writes a row here marked
-- `in_flight`, in a transaction of its own, before its handler runs; the
-- handler's own transaction then marks it `done` with the response, so a key is
-- done exactly when its record exists. A second request with the same key gets
-- that response back and records nothing (see the host's `idempotency.ts`).
--
-- Keyed per principal as well as per tenant: two people's keys never collide,
-- and nobody can be answered with somebody else's response. The request hash is
-- sha256 of the method, the path and the body, so the same key on a different
-- request is refused rather than answered with the wrong record.
--
-- The stored body is the response as sent, JSON text. It holds what the route
-- returned — the record just created — and nothing the caller could not
-- already read.

CREATE TABLE tenancy.idempotency_keys (
  tenant_id       uuid NOT NULL REFERENCES tenancy.tenants (id) ON DELETE CASCADE,
  principal_id    uuid NOT NULL,
  key             text NOT NULL,

  request_hash    text NOT NULL,
  state           text NOT NULL,
  response_status integer,
  response_body   text,

  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '24 hours',

  CONSTRAINT idempotency_keys_pkey PRIMARY KEY (tenant_id, principal_id, key),

  -- Composite, because referential integrity is exempt from RLS: a
  -- single-column FK would confirm another tenant's principal exists by
  -- whether the insert succeeded.
  CONSTRAINT idempotency_keys_principal_fkey
    FOREIGN KEY (tenant_id, principal_id)
    REFERENCES identity.principals (tenant_id, id) ON DELETE CASCADE,

  CONSTRAINT idempotency_keys_key_check CHECK (key ~ '^[A-Za-z0-9_.:-]{8,100}$'),
  CONSTRAINT idempotency_keys_hash_check CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT idempotency_keys_state_check CHECK (state IN ('in_flight', 'done')),
  -- a done key carries its answer; an in-flight one has none yet
  CONSTRAINT idempotency_keys_answer_check CHECK (
    (state = 'done') = (response_status IS NOT NULL AND response_body IS NOT NULL)
  )
);

CREATE INDEX idempotency_keys_tenant_idx ON tenancy.idempotency_keys (tenant_id);
-- The worker's daily purge deletes by expiry, one tenant at a time.
CREATE INDEX idempotency_keys_expiry_idx ON tenancy.idempotency_keys (tenant_id, expires_at);

ALTER TABLE tenancy.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.idempotency_keys FORCE  ROW LEVEL SECURITY;

-- The pair: a RESTRICTIVE tenant match, so a later permissive policy cannot
-- open the table, and the PERMISSIVE grant. WITH CHECK on both, or a key could
-- be planted in another tenant.
CREATE POLICY tenant_isolation ON tenancy.idempotency_keys AS RESTRICTIVE FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());
CREATE POLICY tenant_access    ON tenancy.idempotency_keys AS PERMISSIVE  FOR ALL
  USING      (tenant_id = tenancy.current_tenant_id())
  WITH CHECK (tenant_id = tenancy.current_tenant_id());

REVOKE ALL ON tenancy.idempotency_keys FROM PUBLIC;
-- No TRUNCATE: it is not subject to row-level security. DELETE is the purge and
-- the release of a failed request's key; UPDATE marks a key done.
GRANT SELECT, INSERT, UPDATE, DELETE ON tenancy.idempotency_keys TO app_runtime;

-- 0159 — a tenant export asked for twice with one Idempotency-Key is one export (RPT-F-5).
--
-- Forward-only. Never edit this file.
--
-- Every other keyed create is replayed by the API's idempotency middleware from `tenancy.idempotency_keys` (0108). The
-- tenant export is asked for on the platform console's own surface (`/platform/v1`), outside the tenant transaction that
-- middleware writes in, and by a platform principal, whom that table's foreign key to `identity.principals` cannot name. So
-- the export row keeps its own key: the operator's key, the hash of the request it came with, and the answer given, so the
-- same request with the same key is answered byte for byte as it was, and the same key on another request is refused.
--
-- NULL on an export asked for without a key, and on every export before this. Unique per tenant, per operator, per key
-- (the constraint includes `tenant_id`, as every unique constraint on a tenant table does). The three go together.

ALTER TABLE jobs.tenant_exports
  ADD COLUMN idempotency_key text,
  ADD COLUMN request_hash    text,
  ADD COLUMN response_body   text;

ALTER TABLE jobs.tenant_exports
  ADD CONSTRAINT tenant_exports_idempotency_check CHECK (
    (idempotency_key IS NULL AND request_hash IS NULL AND response_body IS NULL)
    OR (idempotency_key IS NOT NULL AND request_hash IS NOT NULL)
  ),
  ADD CONSTRAINT tenant_exports_key_format_check CHECK (idempotency_key IS NULL OR idempotency_key ~ '^[A-Za-z0-9_.:-]{8,100}$'),
  ADD CONSTRAINT tenant_exports_hash_format_check CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$');

CREATE UNIQUE INDEX tenant_exports_idempotency_key
  ON jobs.tenant_exports (tenant_id, requested_by, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

COMMENT ON COLUMN jobs.tenant_exports.idempotency_key IS
  'The platform operator''s Idempotency-Key for this export, if one was sent (RPT-F-5). Unique per tenant and operator.';
COMMENT ON COLUMN jobs.tenant_exports.response_body IS
  'The 202 answer given to the keyed request, replayed byte for byte to the same request with the same key.';

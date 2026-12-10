-- The existing tenant-scoped row retains its original request and ordered review history.
ALTER TABLE finance.payment_requests
  ADD COLUMN reviewed_amount bigint CHECK (reviewed_amount > 0 AND reviewed_amount <= requested_amount),
  ADD COLUMN decisions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(decisions) = 'array');

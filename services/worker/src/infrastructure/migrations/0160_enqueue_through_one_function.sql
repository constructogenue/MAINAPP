-- 0160 — the API puts a job on the queue through one function, and reads and writes no pg-boss table (RPT-C-15).
--
-- Forward-only. Never edit this file.
--
-- 0115 granted the runtime role SELECT and INSERT on every table pg-boss makes, so a request could add its job in its own
-- transaction. That grant also let the runtime role read every tenant's jobs (pg-boss's tables carry no tenant and no
-- policy), and write rows into tables whose contents pg-boss's own role later acts on. Nothing exploited it; nothing needed
-- to. The runtime role now holds EXECUTE on `pgboss.enqueue` and nothing else in the schema: the function, owned by
-- `app_jobs`, adds one job to one of the two queues a request may use, with the queue's own settings, in the caller's
-- transaction, so a request that rolls back still leaves no job.
--
-- The insert is pg-boss's own (pg-boss 12, `insertJobs`), for a job sent with data and no options: every option is the
-- queue's (retries, expiry, retention, dead letter), the job starts now, and it is no singleton. The queue's table is the one
-- pg-boss names on the queue row (a partition per queue, or the shared table). A pg-boss upgrade that changes the job
-- table is checked by the isolation test that adds a job through this and fetches it through pg-boss
-- (services/host/tests/isolation/document-renders.test.ts).

CREATE FUNCTION pgboss.enqueue(p_name text, p_data jsonb)
  RETURNS uuid
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pgboss, pg_temp
AS $$
DECLARE
  v_table text;
  v_id    uuid := gen_random_uuid();
BEGIN
  -- the queues a request may add to: a render and a tenant export (`render-queue.ts`)
  IF p_name NOT IN ('document-render', 'tenant-export') THEN
    RAISE EXCEPTION 'a request may not add a job to queue %', p_name USING ERRCODE = '42501';
  END IF;
  SELECT q.table_name INTO v_table FROM pgboss.queue q WHERE q.name = p_name;
  IF v_table IS NULL THEN
    RAISE EXCEPTION 'there is no queue named %', p_name USING ERRCODE = 'P0002';
  END IF;
  EXECUTE format(
    'INSERT INTO pgboss.%I (id, name, data, priority, start_after, created_on, singleton_key, singleton_on, group_id, group_tier,
                            expire_seconds, deletion_seconds, keep_until, retry_limit, retry_delay, retry_backoff, retry_delay_max,
                            policy, dead_letter, heartbeat_seconds, blocked, blocking, pending_dependencies)
     SELECT $1, q.name, $2, 0, pgboss.job_now(), pgboss.job_now(), NULL, NULL, NULL, NULL,
            q.expire_seconds, q.deletion_seconds, pgboss.job_now() + (q.retention_seconds * interval ''1s''),
            q.retry_limit, q.retry_delay, COALESCE(q.retry_backoff, false), q.retry_delay_max,
            q.policy, q.dead_letter, q.heartbeat_seconds, false, false, 0
       FROM pgboss.queue q
      WHERE q.name = $3',
    v_table
  ) USING v_id, p_data, p_name;
  RETURN v_id;
END;
$$;

ALTER FUNCTION pgboss.enqueue(text, jsonb) OWNER TO app_jobs;
REVOKE ALL ON FUNCTION pgboss.enqueue(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pgboss.enqueue(text, jsonb) TO app_runtime;

COMMENT ON FUNCTION pgboss.enqueue(text, jsonb) IS
  'The one way the runtime role adds a job (RPT-C-15): to the render or the export queue, with the queue''s settings, in the '
  'caller''s transaction. The runtime role holds no table privilege in pgboss.';

-- And the grants 0115 gave: none on the tables pg-boss has made, none on the tables it makes from now on. As the tables'
-- owner, whose grants these are (0115 made the migrating role a member that may set it).
SET ROLE app_jobs;
REVOKE ALL ON ALL TABLES IN SCHEMA pgboss FROM app_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss REVOKE SELECT, INSERT ON TABLES FROM app_runtime;
RESET ROLE;

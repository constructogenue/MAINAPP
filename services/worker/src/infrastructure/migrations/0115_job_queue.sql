-- The job queue: pg-boss's schema, and the role that owns it (ADR-0010,
-- later-list item 13).
--
-- pg-boss builds and upgrades its own tables, and at run time it adds
-- partitions to them, so whatever runs it needs CREATE on its schema. That is
-- not `app_runtime`, which serves untrusted requests and creates nothing, and
-- not the migrator, which is not running while the worker is. So pg-boss gets
-- a role of its own, `app_jobs`, which owns `pgboss` and nothing else: no
-- grant on any tenant table, no BYPASSRLS, no login here (the local stack's
-- login is made by scripts/migrator-bootstrap.mjs, as `app_runtime`'s is by
-- docker/postgres-init; a hosted database's by its provider).
--
-- WHAT THE QUEUE HOLDS. A job carries ids and nothing else: the tenant and the
-- render (`jobs.document_renders`). The render's inputs, its state and its
-- archive stay in that tenant table under the policy pair, so this schema,
-- which has no row-level security, holds no tenant's data. The worker reads
-- the render with the tenant set, as a request would.
--
-- WHY THE RUNTIME ROLE CAN ADD JOBS. A render is asked for in the request's own
-- transaction, and its job is added in that same transaction, so a render and
-- its job exist together or not at all (ADR-0010: enqueue is transactional
-- with the data it acts on). So `app_runtime` reads the queue's settings and
-- inserts jobs. pg-boss makes its tables after this migration, as `app_jobs`,
-- so the grant is a default privilege on what that role creates here.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_jobs') THEN
    CREATE ROLE app_jobs NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

-- The migrating role hands the schema to `app_jobs`, which it may do only as a
-- member. A role it created is its own to grant (CREATEROLE); one the local
-- bootstrap created was granted to it there.
GRANT app_jobs TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;

CREATE SCHEMA pgboss AUTHORIZATION app_jobs;
REVOKE ALL ON SCHEMA pgboss FROM PUBLIC;
GRANT USAGE ON SCHEMA pgboss TO app_runtime;

ALTER DEFAULT PRIVILEGES FOR ROLE app_jobs IN SCHEMA pgboss GRANT SELECT, INSERT ON TABLES TO app_runtime;

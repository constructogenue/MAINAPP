import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { CTX_TENANT, memoryObjectStore, setFiledProject, setProjectScope, type ObjectStore, type ProjectScope } from '@cog/service-kit';
import { workflowRoutes } from '../src/api/routes.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const T = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';

/**
 * Workflow's POST /documents behind a context the composition root would set: a scope and a stamped project. Through the
 * real app the route's scope check (`authorize`) refuses a record of another project first, so the check behind it is
 * reached here, where it is the only wall (1779cfb). Nothing below gets as far as the database: each case is refused.
 */
function app(scope: ProjectScope, filed: string | null | undefined): Hono {
  const outer = new Hono();
  outer.use('*', async (c, next) => {
    setProjectScope(c, scope);
    if (filed !== undefined) setFiledProject(c, filed);
    await next();
  });
  // every project here is open: what a closed one refuses is the composition root's rule, tested at the API (T-SEC-503,
  // T-PROJ-082) and in the composition root's isolation suite ('a handed-over project is read-only')
  outer.route('/', workflowRoutes({ storage: memoryObjectStore(), projectOpen: async () => undefined, peopleNamed: async () => [], recordLabels: async () => new Map(), isRecord: async () => true }));
  return outer;
}

const register = (on: Hono, body: Record<string, unknown>): Promise<Response> =>
  Promise.resolve(
    on.request('/documents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ objectKey: `tenants/${T}/documents/${D}`, fileName: 'a.pdf', ...body }),
    }),
  );

describe('a registration is held to the caller’s projects, whatever named the project (1779cfb)', () => {
  const mine: ProjectScope = { all: false, ids: [P1] };

  it('refuses a project the stamp found on the record, when the caller is not on it', async () => {
    const res = await register(app(mine, P2), { entityType: 'drawing', entityId: P2 });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { message: string }).message).toBe('Not here.');
  });

  it('refuses one the caller named, in capitals too', async () => {
    const res = await register(app(mine, null), { entityType: 'vendor', entityId: P1, projectId: P2.toUpperCase() });
    expect(res.status).toBe(404);
  });

  it('takes the stamp’s “on no project” as decided: a scoped caller is refused on the field, not handed the record’s id', async () => {
    const res = await register(app(mine, null), { entityType: 'project', entityId: P1 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { details: unknown }).details).toEqual([
      { path: 'projectId', reason: 'Your role reaches only the projects you are on, so a file must be on one of them.' },
    ]);
  });
});

describe('a registration refused before it reads the upload lets the staged bytes go, and is refused all the same (RPT-C-31)', () => {
  const mine: ProjectScope = { all: false, ids: [P1] };
  const staged = `tenants/${T}/uploads/${D}`;
  function withStore(storage: ObjectStore): Hono {
    const outer = new Hono();
    outer.use('*', async (c, next) => {
      setProjectScope(c, mine);
      setFiledProject(c, P2);
      // the tenant the composition root's middleware sets on every request
      (c.set as (key: string, value: unknown) => void)(CTX_TENANT, { tenantId: T, principal: { id: 'p', kind: 'staff', roles: [] } });
      await next();
    });
    outer.route('/', workflowRoutes({ storage, projectOpen: async () => undefined, peopleNamed: async () => [], recordLabels: async () => new Map(), isRecord: async () => true }));
    return outer;
  }
  const send = (on: Hono): Promise<Response> =>
    Promise.resolve(
      on.request('/documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ objectKey: staged, fileName: 'a.pdf', entityType: 'drawing', entityId: P2 }),
      }),
    );

  it('deletes the staged object when the scope refuses the registration', async () => {
    const storage = memoryObjectStore();
    await storage.put(staged, new Uint8Array([37, 80, 68, 70]), 'application/pdf');
    expect((await send(withStore(storage))).status).toBe(404);
    expect(await storage.head(staged)).toBeNull();
  });

  it('answers the refusal, not a fault, when the storage cannot delete', async () => {
    const failing: ObjectStore = { ...memoryObjectStore(), delete: async () => Promise.reject(new Error('storage down')) };
    const res = await send(withStore(failing));
    expect(res.status).toBe(404);
    expect(((await res.json()) as { message: string }).message).toBe('Not here.');
  });
});

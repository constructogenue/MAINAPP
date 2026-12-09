import { describe, expect, it } from 'vitest';
import { API_ROUTES } from '@cog/contracts';
import { ROUTE_GRANTS } from '../src/api/route-grants.js';
import { ENTITY_PROJECT, ROUTE_PROJECTS } from '../src/api/route-projects.js';

/**
 * ADR-0018: every staff route declares how it meets the project scope, so a route added later cannot skip it by
 * omission. `ROUTE_GRANTS` is the list of staff routes (its own test ties it to what Hono registers), and
 * `authorize` refuses a route with a grant and no shape; this test fails first.
 */
describe('the project shape of every staff route', () => {
  it('is declared for exactly the routes that have a grant', () => {
    expect(Object.keys(ROUTE_PROJECTS).sort()).toEqual(Object.keys(ROUTE_GRANTS).sort());
  });

  it('names a project where the route has one: a path shape has :projectId, and every :projectId route is checked', () => {
    for (const [key, shape] of Object.entries(ROUTE_PROJECTS)) {
      if ('path' in shape) expect(key, key).toContain('/:projectId');
      if (key.includes('/:projectId') && !('firm' in shape)) expect('path' in shape || 'body' in shape, key).toBe(true);
      if ('record' in shape) expect(key, key).toContain(`/:${shape.record.param}`);
      // `authorize` reads these by their position in the route's pattern, and refuses when a route does not name them
      if ('entity' in shape) expect(key, key).toMatch(/\/:entityType\/:entityId/);
    }
  });

  it('checks the body of every route whose request names a project', () => {
    const named = Object.values(API_ROUTES).filter((r) => {
      const shape = (r.request as { shape?: Record<string, unknown> } | undefined)?.shape;
      return shape !== undefined && 'projectId' in shape;
    });
    expect(named.length).toBeGreaterThan(10);
    for (const r of named) {
      const shape = ROUTE_PROJECTS[`${r.method} ${r.path}`];
      expect(shape, `${r.method} ${r.path}`).toBeDefined();
      if (shape === undefined) continue;
      // a client login's access names a project as what it grants, not as where the caller is working
      if (`${r.method} ${r.path}` === 'POST /api/v1/settings/client-accounts/:principalId/projects') {
        expect('firm' in shape, 'a client login’s access is `firm`').toBe(true);
        continue;
      }
      expect('body' in shape || 'path' in shape || 'fileOn' in shape, `${r.method} ${r.path} names a project in its body`).toBe(true);
    }
  });

  it('resolves every record type comments and approval history are kept for', () => {
    const types = new Set<string>();
    for (const grant of Object.values(ROUTE_GRANTS)) if ('byEntity' in grant) for (const t of Object.keys(grant.byEntity)) types.add(t);
    expect(types.size).toBeGreaterThan(0);
    for (const t of types) expect(ENTITY_PROJECT[t], t).toBeDefined();
    for (const [key, shape] of Object.entries(ROUTE_PROJECTS)) {
      if ('entity' in shape) expect('byEntity' in (ROUTE_GRANTS[key] ?? {}), key).toBe(true);
    }
  });

  it('gives a reason for every route that is not project data, and for every firm-wide refusal', () => {
    for (const [key, shape] of Object.entries(ROUTE_PROJECTS)) {
      if ('firm' in shape) expect(shape.firm.length, key).toBeGreaterThan(8);
      if ('every' in shape) expect(shape.every.length, key).toBeGreaterThan(8);
    }
  });
});

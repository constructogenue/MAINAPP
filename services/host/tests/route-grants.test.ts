import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { TENANTLESS_ROUTES, routesOf } from '@cog/service-kit';
import { createApp } from '../src/app.js';
import { ROUTE_GRANTS } from '../src/api/route-grants.js';

/**
 * **Every staff route declares what it needs** (RPT-B-1, N-01): a module, an action, a record type's module, or an
 * explicit `open` with its reason. `authorize` refuses a route with no grant at run time; this fails first, at test
 * time, naming it. The other direction matters as much: a grant whose route was renamed or removed would sit here
 * looking like protection while the renamed route went unguarded, so every grant must match a registered route.
 *
 * The app is built with every optional mount, as the tenant route audit builds it, so no prefix is out of sight.
 */
const pool = { query: vi.fn(async () => ({ rows: [] })), connect: vi.fn() } as unknown as pg.Pool;
const verify = vi.fn(async () => null);

function staffRoutes(): string[] {
  const app = createApp({ pool, resolver: { resolve: vi.fn(async () => null) }, platform: { verify }, invite: { verify } });
  return routesOf(app)
    // a path named in TENANTLESS_ROUTES is registered ahead of the tenant middleware (the published specification), so no grant applies
    .filter((r) => r.path.startsWith('/api/v1/') && !r.path.startsWith('/api/v1/portal') && !TENANTLESS_ROUTES.some((t) => t.path === r.path))
    .map((r) => `${r.method} ${r.path}`);
}

describe('route grants', () => {
  const routes = staffRoutes();

  it('sees the staff API (a guard on the guard: an empty list would pass everything below)', () => {
    expect(routes.length).toBeGreaterThan(200);
  });

  it('every staff route declares a module, an action, a record module or an open reason', () => {
    expect(routes.filter((r) => ROUTE_GRANTS[r] === undefined), 'staff routes with no grant').toEqual([]);
  });

  it('every grant names a registered route', () => {
    const registered = new Set(routes);
    expect(Object.keys(ROUTE_GRANTS).filter((k) => !registered.has(k)), 'grants for routes that do not exist').toEqual([]);
  });

  it('an open route says why, and a guarded one says what it refuses', () => {
    for (const [route, grant] of Object.entries(ROUTE_GRANTS)) {
      if ('open' in grant) expect(grant.open.length, route).toBeGreaterThan(10);
      else expect(grant.what.length, route).toBeGreaterThan(3);
    }
  });

  it('a route whose action a handler refuses names a file that checks that action', () => {
    // `authorize` leaves such an action to the handler (`refusedBy`), so the handler's check is the only one: a grant
    // pointing at a file that does not check it would leave the action unguarded while the table claimed otherwise
    const wrong: string[] = [];
    for (const [route, grant] of Object.entries(ROUTE_GRANTS)) {
      if (!('refusedBy' in grant) || grant.refusedBy === undefined) continue;
      const file = fileURLToPath(new URL(`../../${grant.refusedBy}`, import.meta.url));
      const source = existsSync(file) ? readFileSync(file, 'utf8') : '';
      if (!source.includes(`includes('${grant.action}')`)) wrong.push(`${route} → ${grant.refusedBy}`);
    }
    expect(wrong).toEqual([]);
  });

  it('no write is open: a mutating route must name what it needs, unless it changes only the caller\'s own data', () => {
    const ownData = new Set([
      'POST /api/v1/shell/history',
      'PATCH /api/v1/shell/preferences',
      'POST /api/v1/shell/views',
      'DELETE /api/v1/shell/views/:viewId',
      // a person's own notifications: the handlers act only on rows addressed to the caller
      'POST /api/v1/notifications/:id/read',
      'POST /api/v1/notifications/read-all',
    ]);
    const openWrites = Object.entries(ROUTE_GRANTS)
      .filter(([route, grant]) => !route.startsWith('GET ') && 'open' in grant && !ownData.has(route))
      .map(([route]) => route);
    expect(openWrites).toEqual([]);
  });
});

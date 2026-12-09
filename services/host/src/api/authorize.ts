import type { Context, MiddlewareHandler, Next } from 'hono';
import { matchedRoutes } from 'hono/route';
import { HTTP_STATUS, type ModuleKey } from '@cog/contracts';
import { EVERY_PROJECT, reaches, setProjectScope, tenantOf, txOf, type ProjectScope, type TenantTx, requestIdFor } from '@cog/service-kit';
import { loadEntitlements, loadPrincipalRoles } from '@cog/identity';
import { projectsFor } from '@cog/projects';
import { ROUTE_GRANTS, type RouteGrant } from './route-grants.js';
import { ENTITY_PROJECT, ROUTE_PROJECTS, type ProjectShape } from './route-projects.js';

/**
 * Every staff route answers to its grant (`route-grants.ts`): the module the role must reach and the power it must
 * hold, checked here, on the server, before the handler runs. Until this existed the only guard in front of most
 * routes was `requireStaff`, which checks the principal's kind; a role's grants decided which menu entries were drawn
 * and nothing else (RPT-B-1, N-01).
 *
 * Mounted on the staff sub-app after `requireStaff`, so the caller is a staff principal by then. The route is the
 * handler Hono will run: the first route matched for this method, in registration order, as `GET /projects/leads`
 * runs its own handler and not `GET /projects/:projectId`. A route that exists but declares no grant is refused, so a
 * route added without one is closed rather than open (the route-grants test fails on it first); a path that matches no
 * route at all goes on to the router's 404.
 *
 * A module or an action not held answers 403 FORBIDDEN, "You cannot <what>.": the words `requireAction` and the
 * handlers' own guards already answered with, and the ones the test plan pins (T-MNY-065, T-PROJ-087, T-STK's E4
 * rows). The screen names the permission (`OutOfReach`); the API's refusal is the sentence alone. The tenant's own
 * optional workflows answer 404 from `moduleGate`, which runs earlier: a workflow switched off is absent, a role
 * without a grant is refused.
 *
 * Then the project scope (ADR-0018, RPT-C-13): a login whose role lacks `see_all_projects` reaches only the projects
 * whose team it is on. Each route's shape (`route-projects.ts`) says where its project is named; one outside the
 * caller's scope answers 404 "Not here.", the answer a missing project gets, after the grant has been checked. The
 * scope is set on the context for the handlers that list across projects (`projectScopeOf`).
 */
export function authorize(): MiddlewareHandler {
  return async (c, next) => {
    const key = handlerKey(c);
    // no route at all: the router's own 404, not a refusal of something that does not exist
    if (key === null) return next();
    const grant = ROUTE_GRANTS[key];
    if (grant === undefined) {
      return forbidden(c, 'You cannot do that here. This route declares no permission, so it is refused.');
    }
    const shape = ROUTE_PROJECTS[key];
    if (shape === undefined) {
      return forbidden(c, 'You cannot do that here. This route declares no project scope, so it is refused.');
    }
    if ('open' in grant && 'firm' in shape) return next();

    const tx = txOf(c);
    const principalId = tenantOf(c).principal.id;
    const roles = await loadPrincipalRoles(tx, principalId);
    const { modules, actions } = await loadEntitlements(tx, roles);
    if ('open' in grant) return withinScope(c, next, key, shape, tx, await scopeOf(tx, principalId, actions));

    const module = 'byEntity' in grant ? moduleOfEntity(c, key, grant) : grant.module;
    // a record type outside the map: the comments handler refuses one outside its closed set (404); a route that
    // checks no type of its own refuses it here
    if (module === undefined) {
      if ('byEntity' in grant && grant.otherTypes === 'handler') return next();
      return forbidden(c, `You cannot ${grant.what}.`);
    }
    if (module !== null && !modules.includes(module)) return forbidden(c, `You cannot ${grant.what}.`);
    // an action a handler already guards is refused there, in its own words (`refusedBy`): one voice per route
    if ('action' in grant && grant.action !== undefined && grant.refusedBy === undefined && !actions.includes(grant.action)) {
      return forbidden(c, `You cannot ${grant.what}.`);
    }
    if ('firm' in shape) return next();
    // always: a power a handler guards in its own words (`refusedBy`) is refused after this, never instead of it, so the
    // scope does not rest on every guard refusing every caller it should
    return withinScope(c, next, key, shape, tx, await scopeOf(tx, principalId, actions));
  };
}

/** Every project for a role holding `see_all_projects`; otherwise the projects whose team the caller is on. */
async function scopeOf(tx: TenantTx, principalId: string, actions: readonly string[]): Promise<ProjectScope> {
  if (actions.includes('see_all_projects')) return EVERY_PROJECT;
  return { all: false, ids: await projectsFor(tx, principalId) };
}

/**
 * Apply a route's project shape to the caller's scope: 404 for a project outside it, 403 for figures that cover the
 * whole firm, and the scope set on the context for a handler that lists across projects.
 */
async function withinScope(
  c: Context,
  next: Next,
  key: string,
  shape: ProjectShape,
  tx: TenantTx,
  scope: ProjectScope,
): Promise<Response | void> {
  if ('firm' in shape) return next();
  setProjectScope(c, scope);
  if (scope.all) return next();
  if ('every' in shape) {
    return forbidden(c, `You cannot see ${shape.every}: it covers every project, and your role reaches only the projects you are on.`);
  }
  // a project named in the query, on any route that is project data (a filter on a list included)
  const fromQuery = c.req.query('projectId');
  if (fromQuery !== undefined && !reaches(scope, fromQuery)) return notHere(c);

  if ('path' in shape) {
    const projectId = pathParam(c, key, 'projectId');
    if (projectId === undefined || !reaches(scope, projectId)) return notHere(c);
  } else if ('body' in shape) {
    const projectId = await bodyField(c, 'projectId');
    if (projectId !== undefined && !reaches(scope, projectId)) return notHere(c);
  } else if ('bodyRecord' in shape) {
    const id = await bodyField(c, shape.bodyRecord.field);
    if (id !== undefined) {
      const projectId = await shape.bodyRecord.resolve(tx, canonicalId(id));
      if (projectId === null || (projectId !== undefined && !reaches(scope, projectId))) return notHere(c);
    }
  } else if ('fileOn' in shape) {
    const projectId = await bodyField(c, 'projectId');
    if (projectId !== undefined && !reaches(scope, projectId)) return notHere(c);
    const type = await bodyField(c, 'entityType');
    const id = await bodyField(c, 'entityId');
    if (type !== undefined) {
      const resolve = entityResolver(type);
      if (resolve === undefined) return notHere(c);
      if (resolve !== 'no project' && id !== undefined) {
        const onProject = await resolve(tx, canonicalId(id));
        if (onProject === null || onProject === undefined || !reaches(scope, onProject)) return notHere(c);
      }
    }
  } else if ('record' in shape) {
    const id = pathParam(c, key, shape.record.param);
    if (id === undefined) return notHere(c);
    const projectId = await shape.record.resolve(tx, canonicalId(id));
    if (projectId === null ? shape.record.noProject === 'firm' : projectId !== undefined && !reaches(scope, projectId)) {
      return notHere(c);
    }
  } else if ('entity' in shape) {
    const type = pathParam(c, key, 'entityType');
    const id = pathParam(c, key, 'entityId');
    if (type === undefined || id === undefined) return notHere(c);
    const resolve = entityResolver(type);
    if (resolve === undefined) return notHere(c);
    if (resolve !== 'no project') {
      const projectId = await resolve(tx, canonicalId(id));
      if (projectId === null || (projectId !== undefined && !reaches(scope, projectId))) return notHere(c);
    }
  }
  return next();
}

/**
 * A path parameter of the route that will run, read by its position in the route's own pattern. `c.req.param()` would
 * answer for this middleware's route (`*`), which names none, so every parameter would read as absent. `undefined`
 * only if the route does not name it, and each caller refuses that: `route-projects.test.ts` holds it never happens.
 */
function pathParam(c: Context, key: string, name: string): string | undefined {
  const at = key.slice(key.indexOf(' ') + 1).split('/').indexOf(`:${name}`);
  const value = at < 0 ? undefined : c.req.path.split('/')[at];
  return value === undefined ? undefined : decoded(value);
}

/** A path segment decoded, or `undefined` when it is not valid percent-encoding: refused, not a 500. */
function decoded(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/**
 * A string field of the body, when the body parses as JSON and has it. Hono keeps the parsed body for the handler.
 * Parsed whatever the content type says, because the handlers do too: a check that trusted the header would pass a
 * `text/plain` body the handler then reads as JSON.
 */
async function bodyField(c: Context, field: string): Promise<string | undefined> {
  try {
    const body: unknown = await c.req.json();
    const value = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[field] : undefined;
    return typeof value === 'string' ? value : undefined;
  } catch {
    // a body that is not JSON is the route's own validation to refuse
    return undefined;
  }
}

function notHere(c: Context): Response {
  return c.json(
    { code: 'NOT_FOUND' as const, message: 'Not here.', requestId: requestIdFor(c) },
    HTTP_STATUS.NOT_FOUND as 404,
  );
}

/** `METHOD /full/route/path` of the handler that will run, or null when none matched. */
export function handlerKey(c: Context): string | null {
  const method = c.req.method === 'HEAD' ? 'GET' : c.req.method;
  const route = matchedRoutes(c).find((r) => r.method === method);
  return route === undefined ? null : `${method} ${route.path}`;
}

/**
 * The path's parameters by the matched route's names. A middleware on `*` sees none of the route's own, so they are read
 * by lining its pattern up with the path. A segment that does not decode is left out, for the handler to refuse.
 */
export function routeParams(c: Context, key: string): Readonly<Record<string, string>> {
  const pattern = key.slice(key.indexOf(' ') + 1).split('/');
  const actual = c.req.path.split('/');
  const params: Record<string, string> = {};
  pattern.forEach((segment, i) => {
    if (!segment.startsWith(':')) return;
    const value = decoded(actual[i] ?? '');
    if (value !== undefined) params[segment.slice(1)] = value;
  });
  return params;
}

/** The module a record-typed route's record lives in, read from the path segment the route names `:entityType`. */
/**
 * One spelling of a uuid. Postgres also reads braces, capitals and missing hyphens, and the resolvers read only the
 * canonical form, answering "no such record" for anything else: which lets the request through, to a handler whose
 * query then finds a record of another project. Anything that is not a uuid is left as it is, for its handler to refuse.
 */
export function canonicalId(id: string): string {
  const bare = id.replace(/[{}-]/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(bare)) return id;
  return `${bare.slice(0, 8)}-${bare.slice(8, 12)}-${bare.slice(12, 16)}-${bare.slice(16, 20)}-${bare.slice(20)}`;
}

/** How a record type reaches its project. The type is the caller's text, so never one the map inherits (`__proto__`). */
function entityResolver(type: string): (typeof ENTITY_PROJECT)[string] | undefined {
  return Object.hasOwn(ENTITY_PROJECT, type) ? ENTITY_PROJECT[type] : undefined;
}

function moduleOfEntity(c: Context, key: string, grant: Extract<RouteGrant, { byEntity: unknown }>): ModuleKey | undefined {
  const pattern = key.slice(key.indexOf(' ') + 1).split('/');
  const at = pattern.indexOf(':entityType');
  const actual = c.req.path.split('/');
  const entityType = at < 0 ? undefined : actual[at];
  const type = entityType === undefined ? undefined : decoded(entityType);
  return type === undefined ? undefined : grant.byEntity[type];
}

function forbidden(c: Context, message: string): Response {
  return c.json(
    { code: 'FORBIDDEN' as const, message, requestId: requestIdFor(c) },
    HTTP_STATUS.FORBIDDEN as 403,
  );
}

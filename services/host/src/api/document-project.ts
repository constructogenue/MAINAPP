import type { MiddlewareHandler } from 'hono';
import { HTTP_STATUS } from '@cog/contracts';
import { requestIdFor, setFiledProject, tenantOf, txOf, type ObjectStore } from '@cog/service-kit';
import { discardStagedUpload } from '@cog/workflow';
import { canonicalId } from './authorize.js';
import { ENTITY_PROJECT, FILED_ON_THE_PROJECT, type Resolver } from './route-projects.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function refuseField(c: Parameters<MiddlewareHandler>[0], path: string, reason: string): Response {
  return c.json(
    { code: 'VALIDATION_FAILED' as const, message: 'Some of the submitted values are not valid.', requestId: requestIdFor(c), details: [{ path, reason }] },
    HTTP_STATUS.VALIDATION_FAILED as 400,
  );
}

/**
 * The project a document being registered belongs to, decided here and stamped by workflow (O-08; 0105 left this to the
 * composition root, and nothing did it).
 *
 * The vault is polymorphic: a file hangs off a record by type and id, and only this layer can ask the record's own service
 * which project it is on. It asks `ENTITY_PROJECT`, the map the route's scope check (`authorize`) reads, with the id read
 * as that check reads it (braces, no hyphens, capitals), so the two cannot place one file differently: an order's,
 * a variation's, a BOQ line's, an imprest's, a daily report's, a payment's bill's; and for a kind filed on the project
 * itself (a drawing, an agreement, a selection, a BOQ schedule, a site report filed on the project) the project whose id
 * it names, when there is one. A vendor's or a lead's is on no project; a type the map does not know is refused by the
 * registration (CF-MNY-09, `isVaultRecord`), and stamps no project here.
 *
 * A caller who names a project keeps it, unless the record names another: then the file would be listed under one project
 * while it hangs on the other's record, readable by the wrong team and refused to the right one, so it is refused on the
 * field. A file on the project itself by an id no project has (a code typed for an id) is refused on `entityId`: it was
 * refused before the stamp (its id reached the project column and failed there), and registered it would hang on nothing.
 * A record of another kind that is not there, and the vault's own kinds filed by a label (a drawing's number), stamp no
 * project here, and the registration refuses them (CF-MNY-09): a file hangs on a record there is. Without this
 * stamp, a file on a project's record was missing from its Documents tab and refused to the project's own people
 * ("Unable to download attachment", CF-TST-02).
 */
export function stampFiledProject(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'POST') return next();
    const body: unknown = await c.req.json().catch(() => null);
    const refuse = (path: string, reason: string): Response => refuseField(c, path, reason);
    if (typeof body !== 'object' || body === null) return next();
    const { entityType, entityId, projectId } = body as { entityType?: unknown; entityId?: unknown; projectId?: unknown };
    if (typeof entityType !== 'string' || typeof entityId !== 'string') return next();
    const resolve = Object.hasOwn(ENTITY_PROJECT, entityType) ? ENTITY_PROJECT[entityType] : undefined;
    if (resolve === undefined || resolve === 'no project') {
      setFiledProject(c, null);
      return next();
    }
    const answer = (await resolve(txOf(c), canonicalId(entityId))) ?? null;
    if (entityType === 'project' && answer === null) return refuse('entityId', 'There is no project with that id.');
    const named = typeof projectId === 'string' ? canonicalId(projectId) : null;
    if (named !== null && UUID.test(named) && answer !== null && answer !== named) {
      return refuse('projectId', 'The record this file is on belongs to another project.');
    }
    setFiledProject(c, answer);
    return next();
  };
}

/**
 * A registration refused lets the bytes its upload staged go (RPT-C-31), whichever check from the `upload_document` grant on
 * refuses it: a module switched off and `authorize`'s scope (a record outside a scoped login's projects, or no kind of record
 * at all), the filed-project stamp, and the route's and the vault's own checks (which let go themselves first; a second
 * delete of a key already gone does nothing). Mounted after the grant, not around it: a caller who may not upload is refused
 * with storage untouched (§12 row 28), so it cannot have somebody's upload let go by naming its key. A refusal before the grant
 * (no staff session, the runtime-role gate, an organisation not active, the rate limit, no `upload_document`) leaves the
 * staged bytes, as an upload never registered does (docs/BACKLOG.md 34). Only a key under the tenant's staging prefix is let go.
 */
export function letGoStagedUploadOnRefusal(storage: ObjectStore): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'POST') return next();
    const body: unknown = await c.req.json().catch(() => null);
    await next();
    if (c.res.status >= 400) await discardStagedUpload(storage, () => tenantOf(c).tenantId, body);
  };
}

/**
 * Whether a document's record is one the vault files on, and is there (CF-MNY-09): a kind the composition root resolves
 * (`ENTITY_PROJECT`), and an id that resolves. A lead or a vendor, on no project, is asked of its own table; a kind filed on
 * the project itself is there only when a project has the id (`FILED_ON_THE_PROJECT`: its resolver says "no project" for
 * one that none has). Anything else, a typed "Project" or "order", or an id that is no record, is refused by the
 * registration, which lets the bytes it staged go.
 */
export async function isVaultRecord(tx: Parameters<Resolver>[0], entityType: string, entityId: string): Promise<boolean> {
  if (!Object.hasOwn(ENTITY_PROJECT, entityType)) return false;
  const id = canonicalId(entityId);
  if (!UUID.test(id)) return false;
  const resolve = ENTITY_PROJECT[entityType];
  if (resolve === undefined) return false;
  if (resolve === 'no project') {
    const table = entityType === 'lead' ? 'projects.leads' : entityType === 'vendor' ? 'procurement.vendors' : null;
    if (table === null) return false;
    return (await tx.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).length > 0;
  }
  const answer = await resolve(tx, id);
  if (answer === undefined) return false;
  return answer !== null || !FILED_ON_THE_PROJECT.has(entityType);
}

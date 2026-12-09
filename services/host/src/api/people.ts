import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { HTTP_STATUS, assignPersonRoleInput, grantClientProjectInput, grantVendorInput } from '@cog/contracts';
import { readPage, tenantOf, txOf, keepRefusal, requestIdFor } from '@cog/service-kit';
import {
  closeSessionsOf,
  countActivePrincipalsOfKind,
  findPrincipalOfKind,
  linkPrincipal,
  linkedSubjects,
  loadEntitlements,
  loadPrincipalRoles,
  linkedPrincipals,
  pagePrincipalsOfKind,
  unlinkPrincipal,
  oneChangeToPeopleAtATime,
  PAYMENT_POWERS,
  someoneToAsk as anyoneToAsk,
} from '@cog/identity';
import { projectMembershipsFor, projectNames, projectExists } from '@cog/projects';
import { vendorExists, vendorNames } from '@cog/procurement';
import { auditRecord, insertAuditRecord } from '@cog/workflow';

/**
 * People, and the client logins that see one project each.
 *
 * **In the host because it is composition**: who somebody is belongs to
 * `services/identity`, which projects they are on belongs to
 * `services/projects`, and neither may import the other (M1/D5).
 *
 * The legacy has three tabs here — Users, Staff Access, Client Portal — and
 * three things this does not port:
 *
 *   `SettingsUsersTab.js:42` creates a user with the default password
 *   `ChangeMe123!`, and `:47` assigns a fixed role set. A password chosen by
 *   the software is a credential nobody rotates.
 *
 *   `SettingsClientPortalTab.js:51` generates a client password in the BROWSER
 *   with a `Client@` prefix. A predictable prefix on a credential minted
 *   client-side is two failures in one line.
 *
 *   `StaffAccessSettings.js:16` maps legacy role names on load, 'procurement'
 *   to 'proc', with no reverse mapping — so a role saved through that screen is
 *   not the role that was read.
 *
 * There is no account creation on this surface at all. Access arrives through
 * an invite, whose token is shown once and stored only as a hash.
 */

function requestId(c: Context): string {
  return requestIdFor(c);
}

function validationFailedFrom(c: Context, error: z.ZodError): Response {
  return c.json(
    {
      code: 'VALIDATION_FAILED' as const,
      message: 'Some of the submitted values are not valid.',
      requestId: requestId(c),
      details: error.issues.map((i) => ({ path: i.path.join('.'), reason: i.message })),
    },
    HTTP_STATUS.VALIDATION_FAILED as 400,
  );
}

/**
 * Which of these roles the caller may give.
 *
 * **A role carrying a power over money (`PAYMENT_POWERS`) the caller does not hold is
 * above them.** Otherwise whoever manages people reaches payments by inviting a second
 * address of their own, which is what the ceiling on a role's grants exists to stop
 * (RPT-C-1, RPT-C-7). Every other grant stays theirs to give: an administrator invites
 * a site team without holding its upload.
 *
 * **Somebody has to be first.** A new firm has an administrator and nobody else, and no
 * login that could approve a payment could ever exist if only a holder could give the
 * power. So the ceiling stands only while somebody who manages people also holds that
 * power: until then there is nobody to ask instead, and the giving is on the trail. And
 * nothing below that person can clear them away: not their role's grants
 * (`role-change-guard.ts`), and not their own roles or their access (`aboveCaller`).
 */
async function roleCeiling(
  c: Context,
  roles: readonly string[],
): Promise<{ readonly missing: readonly string[]; readonly above: readonly string[]; readonly first: readonly string[] }> {
  const tx = txOf(c);
  const known = await tx.query<{ role_key: string }>(
    `SELECT role_key FROM identity.role_catalog WHERE role_key = ANY($1::text[]) AND retired_at IS NULL`,
    [[...roles]],
  );
  const found = new Set(known.map((r) => r.role_key));
  const missing = roles.filter((r) => !found.has(r));

  const caller = await loadEntitlements(tx, await loadPrincipalRoles(tx, tenantOf(c).principal.id));
  const above: string[] = [];
  const first: string[] = [];
  for (const role of roles.filter((r) => found.has(r))) {
    const grants = await loadEntitlements(tx, [role]);
    const beyond = PAYMENT_POWERS.filter((p) => grants.actions.includes(p) && !caller.actions.includes(p));
    if (beyond.length === 0) continue;
    let someoneToAsk = false;
    for (const power of beyond) {
      if (await anyoneToAsk(tx, power)) someoneToAsk = true;
    }
    (someoneToAsk ? above : first).push(role);
  }
  return { missing, above, first };
}

function roleAbove(c: Context, role: string): Response {
  return c.json(
    {
      code: 'FORBIDDEN' as const,
      message: `${role} holds a power over payments above your own. Ask someone who holds it.`,
      requestId: requestId(c),
    },
    HTTP_STATUS.FORBIDDEN as 403,
  );
}

async function record(c: Context, action: string, entityType: string, entityId: string, after: Readonly<Record<string, unknown>>): Promise<void> {
  await insertAuditRecord(txOf(c), auditRecord(tenantOf(c), { action, entityType, entityId, after }));
}

/**
 * The ceiling on an invitation's roles. In the host, as the trail is workflow's and
 * identity may not import it; mounted in front of identity's route, whose own checks
 * refuse whatever else is wrong with the request.
 */
export function inviteRoleCeiling(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'POST') return next();
    // what identity's route would accept, or its own refusal answers and nothing is recorded here
    const body = z.object({ email: z.email().max(320).toLowerCase(), kind: z.string().optional(), roles: z.array(z.string().min(1).max(40)).max(20).optional() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success || (body.data.kind !== undefined && body.data.kind !== 'staff')) return next();
    const roles = body.data.roles ?? [];
    if (roles.length === 0) return next();

    const { missing, above, first } = await roleCeiling(c, roles);
    if (missing.length > 0) {
      return c.json(
        { code: 'VALIDATION_FAILED' as const, message: `There is no role called ${missing.join(', ')} here.`, requestId: requestId(c) },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }
    const refused = above[0];
    if (refused !== undefined) {
      keepRefusal(c);
      await record(c, 'invite.role_refused', 'invite', body.data.email, { roles });
      return roleAbove(c, refused);
    }
    await next();
    if (first.length > 0 && c.res.status === 201) await record(c, 'invite.first_holder', 'invite', body.data.email, { roles: first });
  };
}

async function mayManageUsers(c: Context): Promise<boolean> {
  const tx = txOf(c);
  const roles = await loadPrincipalRoles(tx, tenantOf(c).principal.id);
  const { actions } = await loadEntitlements(tx, roles);
  return actions.includes('manage_users');
}

function forbidden(c: Context) {
  return c.json(
    {
      code: 'FORBIDDEN' as const,
      message: 'You cannot change who sees what.',
      requestId: requestId(c),
    },
    HTTP_STATUS.FORBIDDEN as 403,
  );
}

function notFound(c: Context, what: string) {
  return c.json(
    { code: 'NOT_FOUND' as const, message: `no such ${what}`, requestId: requestId(c) },
    HTTP_STATUS.NOT_FOUND as 404,
  );
}

function validationFailed(c: Context, message: string) {
  return c.json(
    { code: 'VALIDATION_FAILED' as const, message, requestId: requestId(c) },
    HTTP_STATUS.VALIDATION_FAILED as 400,
  );
}

export function peopleRoutes(): Hono {
  const app = new Hono();

  /**
   * A person of this firm, or the answer that says why not. A role is for a staff login; access is for any login a person
   * signs in with. The connector and system principals are neither: they answer as if they were not there.
   */
  async function target(
    c: Context,
    kinds: 'staff' | 'person',
  ): Promise<{ readonly id: string; readonly email: string; readonly roles: readonly string[]; readonly externalId: string } | Response> {
    const id = c.req.param('principalId') ?? '';
    const missing = (): Response =>
      c.json({ code: 'NOT_FOUND' as const, message: 'No such person.', requestId: requestId(c) }, HTTP_STATUS.NOT_FOUND as 404);
    if (!z.uuid().safeParse(id).success) return missing();
    const [row] = await txOf(c).query<{ email: string; roles: string[]; external_id: string; kind: string }>(
      `SELECT email, roles, external_id, kind FROM identity.principals WHERE id = $1`,
      [id],
    );
    if (row === undefined || !(kinds === 'staff' ? ['staff'] : ['staff', 'vendor', 'client']).includes(row.kind)) return missing();
    if (id === tenantOf(c).principal.id) {
      return c.json(
        { code: 'FORBIDDEN' as const, message: 'You cannot change your own access. Ask someone else who manages people.', requestId: requestId(c) },
        HTTP_STATUS.FORBIDDEN as 403,
      );
    }
    return { id, email: row.email, roles: row.roles, externalId: row.external_id };
  }

  /**
   * One change to people at a time per firm, and whether the caller may still make it. Read after waiting, as is the person
   * they name: a manager who has just lost the power, or been disabled, by the change this one waited for has no standing
   * to make this one, and two managers removing each other would otherwise both commit and leave nobody who manages people.
   */
  async function aloneAsManager(c: Context): Promise<Response | null> {
    await oneChangeToPeopleAtATime(txOf(c));
    return (await mayManageUsers(c)) ? null : forbidden(c);
  }

  /** Whoever holds a role above the caller's is above the caller: changing them would clear the way to being first. */
  async function aboveCaller(c: Context, person: { readonly id: string; readonly email: string; readonly roles: readonly string[] }, change: string): Promise<Response | null> {
    const refused = (await roleCeiling(c, person.roles)).above[0];
    if (refused === undefined) return null;
    keepRefusal(c);
    await record(c, 'person.change_refused', 'principal', person.id, { email: person.email, change, role: refused });
    return roleAbove(c, refused);
  }

  /**
   * Withdraw an invitation nobody has taken up: one sent to the wrong address, or one a firm thinks better of. It is past
   * its date from now on, so its link reads as every other that opens nothing. Open to whoever manages people and not held
   * to the ceiling, since all it can do is stop somebody being let in.
   */
  app.post('/settings/invitations/:inviteId/withdraw', async (c) => {
    if (!(await mayManageUsers(c))) return forbidden(c);
    const id = c.req.param('inviteId');
    const changed = z.uuid().safeParse(id).success
      ? await txOf(c).query<{ email: string }>(
          `UPDATE identity.invites SET expires_at = now() WHERE id = $1 AND accepted_at IS NULL AND expires_at > now() RETURNING email`,
          [id],
        )
      : [];
    const [invite] = changed;
    if (invite === undefined) {
      return c.json(
        { code: 'NOT_FOUND' as const, message: 'That invitation has been taken up, or can no longer be used.', requestId: requestId(c) },
        HTTP_STATUS.NOT_FOUND as 404,
      );
    }
    await record(c, 'invite.withdrawn', 'invite', id, { email: invite.email });
    return c.json({ ok: true });
  });

  app.post('/settings/people/:principalId/roles', async (c) => {
    const parsed = assignPersonRoleInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationFailedFrom(c, parsed.error);
    const refused = await aloneAsManager(c);
    if (refused !== null) return refused;
    const person = await target(c, 'staff');
    if (person instanceof Response) return person;
    const role = parsed.data.role;

    const { missing, above, first } = await roleCeiling(c, [role]);
    if (missing.length > 0) {
      return c.json(
        { code: 'VALIDATION_FAILED' as const, message: `There is no role called ${role} here.`, requestId: requestId(c) },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }
    if (above.length > 0) {
      keepRefusal(c);
      await record(c, 'person.role_refused', 'principal', person.id, { email: person.email, role });
      return roleAbove(c, role);
    }
    // Appended where the row is, so a change beside this one is not lost and a role retired since is left as it is: it
    // grants nothing, and it is not this person's to have fixed by being given another. A role already held changes nothing.
    const changed = await txOf(c).query(
      `UPDATE identity.principals SET roles = array_append(roles, $2) WHERE id = $1 AND NOT ($2 = ANY(roles)) RETURNING id`,
      [person.id, role],
    );
    if (changed.length > 0) await record(c, first.length > 0 ? 'person.first_holder' : 'person.role_given', 'principal', person.id, { email: person.email, role });
    return c.json({ ok: true });
  });

  app.delete('/settings/people/:principalId/roles/:roleKey', async (c) => {
    const refused = await aloneAsManager(c);
    if (refused !== null) return refused;
    const person = await target(c, 'staff');
    if (person instanceof Response) return person;
    const role = c.req.param('roleKey');
    if (!person.roles.includes(role)) {
      return c.json({ code: 'NOT_FOUND' as const, message: 'That person does not hold that role.', requestId: requestId(c) }, HTTP_STATUS.NOT_FOUND as 404);
    }
    // all their roles and not only this one: taking `admin` from someone who is also finance leaves nobody holding both
    const above = await aboveCaller(c, person, 'remove a role');
    if (above !== null) return above;
    await txOf(c).query(`UPDATE identity.principals SET roles = array_remove(roles, $2) WHERE id = $1`, [person.id, role]);
    await record(c, 'person.role_removed', 'principal', person.id, { email: person.email, role });
    return c.json({ ok: true });
  });

  app.post('/settings/people/:principalId/disable', async (c) => {
    const refused = await aloneAsManager(c);
    if (refused !== null) return refused;
    const person = await target(c, 'person');
    if (person instanceof Response) return person;
    const above = await aboveCaller(c, person, 'disable');
    if (above !== null) return above;
    const tx = txOf(c);
    const changed = await tx.query(`UPDATE identity.principals SET disabled_at = now() WHERE id = $1 AND disabled_at IS NULL RETURNING id`, [person.id]);
    // Their next request is refused either way; ended now, their browser goes to sign-in rather than a refusal.
    await closeSessionsOf(tx, person.externalId);
    if (changed.length > 0) await record(c, 'person.disabled', 'principal', person.id, { email: person.email, roles: person.roles });
    return c.json({ ok: true });
  });

  app.post('/settings/people/:principalId/enable', async (c) => {
    const refused = await aloneAsManager(c);
    if (refused !== null) return refused;
    const person = await target(c, 'person');
    if (person instanceof Response) return person;
    const above = await aboveCaller(c, person, 'enable');
    if (above !== null) return above;
    const tx = txOf(c);
    const changed = await tx.query(`UPDATE identity.principals SET disabled_at = NULL WHERE id = $1 AND disabled_at IS NOT NULL RETURNING id`, [person.id]);
    // anything opened while they were disabled does not come back with them
    await closeSessionsOf(tx, person.externalId);
    if (changed.length > 0) await record(c, 'person.enabled', 'principal', person.id, { email: person.email, roles: person.roles });
    return c.json({ ok: true });
  });

  /**
   * Everybody, with their roles and their projects.
   *
   * For whoever manages people (`route-grants.ts`), who needs it to give and take
   * away what is on it.
   */
  app.get('/settings/people', async (c) => {
    const page = readPage(c);
    if ('error' in page) return validationFailed(c, page.error);

    const tx = txOf(c);
    const [paged, active] = await Promise.all([
      pagePrincipalsOfKind(tx, 'staff', page),
      countActivePrincipalsOfKind(tx, 'staff'),
    ]);
    // ONE query for every membership rather than one per person: a thirty-person
    // page would otherwise make thirty round trips to render a table.
    const memberships = await projectMembershipsFor(
      tx,
      paged.items.map((p) => p.id),
    );

    return c.json({
      items: paged.items.map((principal) => ({
        id: principal.id,
        email: principal.email,
        displayName: principal.displayName,
        roles: principal.roles,
        disabled: principal.disabled,
        projects: memberships
          .filter((m) => m.principalId === principal.id)
          .map((m) => ({ id: m.projectId, name: m.projectName, designation: m.designation })),
      })),
      nextCursor: paged.nextCursor,
      prevCursor: paged.prevCursor,
      count: paged.count,
      position: paged.position,
      summary: { active },
    });
  });

  /**
   * The client logins that sign for one project (RPT-C-12). The Overview's Team card names them; it read the whole
   * client directory for that, which is `manage_users`'s, so a project manager's card said "no client login yet" while
   * one existed. This answers for the one project, to anyone who reaches the project (`route-grants.ts`).
   */
  app.get('/projects/:projectId/signatories', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success || !(await projectExists(txOf(c), projectId))) return notFound(c, 'project');
    const signatories = await linkedPrincipals(txOf(c), 'client', projectId);
    return c.json({ items: signatories.map((s) => ({ id: s.id, email: s.email })) });
  });

  /**
   * Client portal logins, and exactly what each one can see.
   *
   * `principal_links` is what the portal already reads: a client login sees the
   * projects listed here and answers not-found for anything else. This screen
   * makes that list visible and editable rather than inventing a second list
   * beside the one that is enforced.
   */
  app.get('/settings/client-accounts', async (c) => {
    const page = readPage(c);
    if ('error' in page) return validationFailed(c, page.error);

    const tx = txOf(c);
    const paged = await pagePrincipalsOfKind(tx, 'client', page);

    const items = [];
    for (const client of paged.items) {
      const ids = await linkedSubjects(tx, client.id, 'client');
      const names = await projectNames(tx, ids);
      items.push({
        id: client.id,
        email: client.email,
        disabled: client.disabled,
        // A link to a project that no longer exists is shown as the id rather
        // than dropped. A row that vanishes from an access list looks like
        // access that was revoked, and it was not.
        projects: ids.map((id) => ({ id, name: names.get(id) ?? id })),
      });
    }
    return c.json({ items, nextCursor: paged.nextCursor, prevCursor: paged.prevCursor, count: paged.count, position: paged.position });
  });

  app.post('/settings/client-accounts/:principalId/projects', async (c) => {
    const principalId = c.req.param('principalId');
    if (!z.uuid().safeParse(principalId).success) return notFound(c, 'client account');
    if (!(await mayManageUsers(c))) return forbidden(c);

    const parsed = grantClientProjectInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          code: 'VALIDATION_FAILED' as const,
          message: 'A project is required.',
          requestId: requestId(c),
        },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }

    const tx = txOf(c);
    const ctx = tenantOf(c);

    // BOTH ends are checked, and both answer not-found rather than forbidden.
    //
    // `linkPrincipal` says in its own doc comment that the caller is
    // responsible for having checked the subject exists — `identity` cannot
    // read `projects`, so this is the layer where that check can happen at all.
    // Without it a link can be written to a project id that is not a project,
    // and the portal would then show a client an empty screen nobody can
    // explain.
    if ((await findPrincipalOfKind(tx, 'client', principalId)) === null) {
      return notFound(c, 'client account');
    }
    if (!(await projectExists(tx, parsed.data.projectId))) return notFound(c, 'project');

    await linkPrincipal(tx, ctx.tenantId, {
      principalId,
      subjectKind: 'client',
      subjectId: parsed.data.projectId,
      createdBy: ctx.principal.id,
    });
    return c.json({ ok: true });
  });

  app.delete('/settings/client-accounts/:principalId/projects/:projectId', async (c) => {
    const principalId = c.req.param('principalId');
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(principalId).success) return notFound(c, 'client account');
    if (!z.uuid().safeParse(projectId).success) return notFound(c, 'project');
    if (!(await mayManageUsers(c))) return forbidden(c);

    // No refusal on the way out. Revoking access that was already gone is the
    // outcome the caller asked for, and refusing it would leave somebody unsure
    // whether the access is still there. `removed` says which it was.
    return c.json({ ok: true, removed: await unlinkPrincipal(txOf(c), principalId, 'client', projectId) });
  });

  /**
   * Vendor portal logins, and exactly which suppliers each one represents.
   *
   * **The parity that was missing.** Everything above has a client counterpart
   * and, until this, no vendor one: an invitation could mint a vendor LOGIN —
   * `invites.principal_kind` has carried `'vendor'` since migration 0080 — and
   * then nothing in the product could attach that login to a vendor. The only
   * writer of a `subject_kind = 'vendor'` link was `scripts/seed-demo.mjs`,
   * by direct SQL, with a comment at the call site saying no route existed.
   *
   * So vendor onboarding was: invite them, then open a database console. M6
   * claims vendor self-service, and a step that requires psql is not that.
   *
   * The mechanism is the one the portal already enforces, not a second list
   * beside it. `services/vendor-portal` answers not-found for an order whose
   * vendor is not linked here, which is why the isolation tests for these
   * routes finish in the portal: granting a link and then reading an order is
   * the only thing that proves the grant did something.
   */
  app.get('/settings/vendor-accounts', async (c) => {
    const page = readPage(c);
    if ('error' in page) return validationFailed(c, page.error);

    const tx = txOf(c);
    const paged = await pagePrincipalsOfKind(tx, 'vendor', page);

    const items = [];
    for (const account of paged.items) {
      const ids = await linkedSubjects(tx, account.id, 'vendor');
      const names = await vendorNames(tx, ids);
      items.push({
        id: account.id,
        email: account.email,
        disabled: account.disabled,
        // A link to a vendor that no longer exists shows as the id rather than
        // being dropped, for the reason the client list gives: a row that
        // vanishes from an access list reads as access that was revoked.
        vendors: ids.map((id) => ({ id, name: names.get(id) ?? id })),
      });
    }
    return c.json({ items, nextCursor: paged.nextCursor, prevCursor: paged.prevCursor, count: paged.count, position: paged.position });
  });

  app.post('/settings/vendor-accounts/:principalId/vendors', async (c) => {
    const principalId = c.req.param('principalId');
    if (!z.uuid().safeParse(principalId).success) return notFound(c, 'vendor account');
    if (!(await mayManageUsers(c))) return forbidden(c);

    const parsed = grantVendorInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          code: 'VALIDATION_FAILED' as const,
          message: 'A vendor is required.',
          requestId: requestId(c),
        },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }

    const tx = txOf(c);
    const ctx = tenantOf(c);

    // BOTH ends, both answering not-found, for the reason given above the
    // client version: `identity` cannot read `procurement`, so the composition
    // root is the only layer where the subject can be checked at all. Without
    // it a link can point at a uuid that is not a vendor, and the portal then
    // shows a supplier an empty screen nobody can explain.
    if ((await findPrincipalOfKind(tx, 'vendor', principalId)) === null) {
      return notFound(c, 'vendor account');
    }
    if (!(await vendorExists(tx, parsed.data.vendorId))) return notFound(c, 'vendor');

    await linkPrincipal(tx, ctx.tenantId, {
      principalId,
      subjectKind: 'vendor',
      subjectId: parsed.data.vendorId,
      createdBy: ctx.principal.id,
    });
    return c.json({ ok: true });
  });

  app.delete('/settings/vendor-accounts/:principalId/vendors/:vendorId', async (c) => {
    const principalId = c.req.param('principalId');
    const vendorId = c.req.param('vendorId');
    if (!z.uuid().safeParse(principalId).success) return notFound(c, 'vendor account');
    if (!z.uuid().safeParse(vendorId).success) return notFound(c, 'vendor');
    if (!(await mayManageUsers(c))) return forbidden(c);

    // No refusal on the way out, as on the client side: revoking access that was
    // already gone is the outcome the caller asked for. `removed` says which it was.
    return c.json({ ok: true, removed: await unlinkPrincipal(txOf(c), principalId, 'vendor', vendorId) });
  });

  return app;
}

import {
  ACTION_KEYS,
  DEFAULT_ROLES,
  MODULE_KEYS,
  type ActionKey,
  type ModuleKey,
} from '@cog/contracts';

/**
 * Reading and writing the role model.
 *
 * **This service answers "what may this principal do". It never asks.** The
 * server computes every permission and the client displays it — so an app
 * receives a list of what it may do and renders that, rather than deriving a
 * role from an email address the way `POsView.js:136-154` does.
 *
 * Everything here runs inside the caller's transaction, under RLS. A principal
 * whose roles are not visible holds no grants, which is the same answer as
 * another tenant's principal: entitled to nothing. The failure direction is
 * closed in both cases.
 */

export interface TxLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<R[]>;
}

export class RoleError extends Error {
  override readonly name = 'RoleError';
}

/**
 * The role a route names is not in this tenant's catalogue: a 404, whichever
 * tenant holds that key, since row-level security hides every other tenant's.
 */
export class RoleNotFound extends Error {
  override readonly name = 'RoleNotFound';
}

export interface RoleRow {
  readonly key: string;
  readonly label: string;
  readonly status: 'provisional' | 'confirmed';
  readonly retired: boolean;
  readonly modules: readonly string[];
  readonly actions: readonly string[];
  /** The saves of its grants so far; what a save names (CF-RG-07). */
  readonly grantsVersion: number;
}

/**
 * What one principal may reach, resolved from the roles it holds.
 *
 * The union across roles, because roles are additive: someone who is both
 * `proc` and `finance` reaches what either reaches. A retired role contributes
 * nothing — retiring is how a permission is withdrawn without deleting the
 * history that names it.
 */
export interface PrincipalEntitlements {
  readonly roles: readonly string[];
  readonly modules: readonly string[];
  readonly actions: readonly string[];
}

export async function loadEntitlements(
  tx: TxLike,
  roles: readonly string[],
): Promise<PrincipalEntitlements> {
  if (roles.length === 0) return { roles: [], modules: [], actions: [] };

  const rows = await tx.query<{ grant_kind: string; grant_key: string }>(
    `SELECT DISTINCT g.grant_kind, g.grant_key
       FROM identity.role_grants g
       JOIN identity.role_catalog c
         ON c.tenant_id = g.tenant_id AND c.role_key = g.role_key
      WHERE g.role_key = ANY($1::text[]) AND c.retired_at IS NULL`,
    [[...roles]],
  );

  return {
    roles: [...roles],
    modules: rows.filter((r) => r.grant_kind === 'module').map((r) => r.grant_key).sort(),
    actions: rows.filter((r) => r.grant_kind === 'action').map((r) => r.grant_key).sort(),
  };
}

/** Whether a set of roles carries one named power. */
export function permits(entitlements: PrincipalEntitlements, action: ActionKey): boolean {
  return entitlements.actions.includes(action);
}

/** Whether a set of roles reaches one screen. */
export function reaches(entitlements: PrincipalEntitlements, module: ModuleKey): boolean {
  return entitlements.modules.includes(module);
}

/** The whole catalog, for the settings screen. */
export async function listRoles(tx: TxLike): Promise<readonly RoleRow[]> {
  const roles = await tx.query<{
    role_key: string;
    label: string;
    status: 'provisional' | 'confirmed';
    retired_at: string | null;
    grants_version: number;
  }>(
    `SELECT role_key, label, status, retired_at::text AS retired_at, grants_version
       FROM identity.role_catalog ORDER BY role_key`,
  );
  const grants = await tx.query<{ role_key: string; grant_kind: string; grant_key: string }>(
    `SELECT role_key, grant_kind, grant_key FROM identity.role_grants
      ORDER BY role_key, grant_kind, grant_key`,
  );

  return roles.map((role) => {
    const mine = grants.filter((g) => g.role_key === role.role_key);
    return {
      key: role.role_key,
      label: role.label,
      status: role.status,
      retired: role.retired_at !== null,
      modules: mine.filter((g) => g.grant_kind === 'module').map((g) => g.grant_key),
      actions: mine.filter((g) => g.grant_kind === 'action').map((g) => g.grant_key),
      grantsVersion: role.grants_version,
    };
  });
}

export interface SetGrantsInput {
  readonly roleKey: string;
  readonly modules: readonly string[];
  readonly actions: readonly string[];
  /** Set when a human is confirming the answer rather than editing a provisional one. */
  readonly confirmedBy?: string;
  /** The grants version the page read (CF-RG-07). Absent only for provisioning, which has no page. */
  readonly expectedGrantsVersion?: number;
}

/** Grants saved from a page that read an older set than the one now stored (CF-RG-07). */
export class RoleGrantsStale extends Error {
  override readonly name = 'RoleGrantsStale';
}

/**
 * Replace one role's grants.
 *
 * **Validated against the vocabulary before anything is written.** An unknown
 * module key would otherwise be stored as a grant that matches nothing — a
 * permission that looks granted on the settings screen and is refused at every
 * endpoint, which is the worst of both answers.
 *
 * Replacing rather than merging: a permission screen shows the whole set, so
 * what it sends back IS the whole set. A merge would make removing a grant
 * impossible through the only interface that edits them.
 */
export async function setRoleGrants(tx: TxLike, input: SetGrantsInput): Promise<void> {
  // the role is held while its grants are compared and replaced, so of two saves over one read exactly one lands
  const known = await tx.query<{ role_key: string; grants_version: number }>(
    `SELECT role_key, grants_version FROM identity.role_catalog WHERE role_key = $1 AND retired_at IS NULL FOR UPDATE`,
    [input.roleKey],
  );
  const role = known[0];
  if (role === undefined) throw new RoleNotFound(`no such role: ${input.roleKey}`);
  if (input.expectedGrantsVersion !== undefined && role.grants_version !== input.expectedGrantsVersion) {
    throw new RoleGrantsStale('Someone changed this role after this page was opened. Reload to see it, then make your change.');
  }

  const unknownModule = input.modules.find((m) => !MODULE_KEYS.includes(m));
  if (unknownModule !== undefined) throw new RoleError(`no such module: ${unknownModule}`);
  const unknownAction = input.actions.find((a) => !ACTION_KEYS.includes(a));
  if (unknownAction !== undefined) throw new RoleError(`no such action: ${unknownAction}`);

  // before anything is written: the route answers a RoleError with a 400, not a throw, so a check made after the
  // writes would refuse the change and keep it all the same
  await assertSomeoneKeepsPeople(tx, input.roleKey, input.actions.includes('manage_users'));

  await tx.query(`DELETE FROM identity.role_grants WHERE role_key = $1`, [input.roleKey]);
  await tx.query(`UPDATE identity.role_catalog SET grants_version = grants_version + 1 WHERE role_key = $1`, [input.roleKey]);

  const status = input.confirmedBy === undefined ? 'provisional' : 'confirmed';
  const setBy = input.confirmedBy ?? null;
  // the role says what its grants say (CF-RG-05): the pill reads the role's own status, which a save never moved, so a
  // role saved and "recorded as confirmed" still read Provisional. Confirmed with who and when, as the CHECK asks; a save
  // that confirms nothing leaves the role as it was.
  if (setBy !== null) {
    await tx.query(
      `UPDATE identity.role_catalog
          SET status = 'confirmed', set_by = $2, set_on = (now() AT TIME ZONE 'Asia/Kolkata')::date, updated_at = now()
        WHERE role_key = $1`,
      [input.roleKey, setBy],
    );
  }

  for (const [kind, keys] of [
    ['module', input.modules],
    ['action', input.actions],
  ] as const) {
    for (const key of keys) {
      await tx.query(
        `INSERT INTO identity.role_grants
           (tenant_id, id, role_key, grant_kind, grant_key, status, set_by, set_on)
         VALUES (tenancy.current_tenant_id(), gen_random_uuid(), $1, $2, $3, $4, $5,
                 CASE WHEN $5::text IS NULL THEN NULL ELSE (now() AT TIME ZONE 'Asia/Kolkata')::date END)`,
        [input.roleKey, kind, key, status, setBy],
      );
    }
  }
}

/**
 * The firm keeps someone who can change roles (CF-MNY-10). A change to one role, or its retirement, that would leave no
 * enabled staff login holding `manage_users` through a role still in use locks the firm out of every role edit, and
 * only a database edit puts it back. Judged as the roles would be after the change, and before any of it is written.
 *
 * @param changed the role being changed or retired
 * @param keeps whether `changed` holds `manage_users` afterwards (false for a retirement)
 */
async function assertSomeoneKeepsPeople(tx: TxLike, changed: string, keeps: boolean): Promise<void> {
  await oneChangeToPeopleAtATime(tx);
  // Without the lock, two changes, each dropping the power from a
  // different role, each count the other's role as still holding it, and both commit (write skew under READ
  // COMMITTED); waiting here, the second counts after the first has committed. RLS keeps the lock to this tenant's roles.
  // In one order (by key), so two of them never take the rows in opposite orders and deadlock.
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM identity.principals p
      WHERE p.kind = 'staff' AND p.disabled_at IS NULL
        AND (
          ($2::boolean AND $1 = ANY(p.roles))
          OR EXISTS (
            SELECT 1 FROM identity.role_grants g
              JOIN identity.role_catalog c ON c.tenant_id = g.tenant_id AND c.role_key = g.role_key
             WHERE g.role_key = ANY(p.roles) AND g.role_key <> $1 AND c.retired_at IS NULL
               AND g.grant_kind = 'action' AND g.grant_key = 'manage_users'))`,
    [changed, keeps],
  );
  if ((rows[0]?.n ?? 0) === 0) {
    throw new RoleError(
      'Somebody has to keep "Manage people and roles": this change would leave nobody who can change a role again.',
    );
  }
}

/**
 * One change to who may do what, at a time per tenant, from here to commit: a role's grants, a person's roles, a
 * person's access. Whatever a change decides on is read AFTER this, because two of them that each read first and then
 * wait can each be right alone and leave a firm with nobody who manages people, or a power with nobody above it.
 */
export async function oneChangeToPeopleAtATime(tx: TxLike): Promise<void> {
  await tx.query(`SELECT 1 FROM identity.role_catalog ORDER BY role_key FOR UPDATE`);
}

/**
 * Add a role a tenant needs and the ten defaults do not carry.
 *
 * The repaired legacy tree supports this too — `settings-admin.js:10-14` merges
 * a `custom_roles` setting into the built-in list — which is why the catalog is
 * a table rather than an enum.
 */
export async function addRole(tx: TxLike, key: string, label: string): Promise<void> {
  if (!/^[a-z][a-z0-9_]{1,30}$/.test(key)) {
    throw new RoleError(
      'A role key is lowercase letters, digits and underscores, starting with a letter.',
    );
  }
  if (label.trim() === '') throw new RoleError('A role needs a label.');

  await tx.query(
    `INSERT INTO identity.role_catalog (tenant_id, id, role_key, label, note)
     VALUES (tenancy.current_tenant_id(), gen_random_uuid(), $1, $2, 'Added by an administrator.')
     ON CONFLICT (tenant_id, role_key) DO NOTHING`,
    [key, label.trim()],
  );
}

/**
 * Withdraw a role without deleting it.
 *
 * A deleted role would orphan every approval-history row naming it, and that
 * history is the only thing a dispute can be settled from. Retiring stops it
 * granting anything — `loadEntitlements` joins on `retired_at IS NULL` — while
 * leaving the record intact.
 */
export async function retireRole(tx: TxLike, key: string): Promise<void> {
  const known = await tx.query('SELECT 1 FROM identity.role_catalog WHERE role_key = $1', [key]);
  if (known.length === 0) throw new RoleNotFound(`no such role: ${key}`);
  await assertSomeoneKeepsPeople(tx, key, false);
  await tx.query(
    `UPDATE identity.role_catalog SET retired_at = now(), updated_at = now()
      WHERE role_key = $1 AND retired_at IS NULL`,
    [key],
  );
}

/**
 * Give a new tenant the provisional role model.
 *
 * Two callers. Provisioning runs it inside the transaction that creates the
 * tenant, so an organisation exists WITH a role model or not at all: a tenant
 * provisioned without one would have an administrator who is entitled to
 * nothing and no screen from which to grant themselves anything. The platform
 * console's role-model repair runs it again against an existing tenant.
 *
 * Idempotent, which the repair depends on: `ON CONFLICT DO NOTHING` throughout,
 * so a re-run is not a duplicate-key failure, and a role that already exists
 * gets no grant from it, so a re-run never undoes what an administrator saved
 * (it used to add back every default grant a saved role lacked). It only adds a
 * default role the tenant does not have at all.
 */
export async function seedDefaultRoles(tx: TxLike): Promise<void> {
  for (const role of DEFAULT_ROLES) {
    // Grants are written only for a role this call creates. A role that already
    // exists carries the tenant's own answer — an administrator may have saved
    // it without a default grant on purpose — and re-seeding (the platform
    // console's role-model repair) must not hand that grant back. A change to
    // the defaults reaches existing tenants through a migration that respects
    // a saved role, as 0120 does, never through a re-seed.
    const created = await tx.query<{ role_key: string }>(
      `INSERT INTO identity.role_catalog (tenant_id, id, role_key, label, note)
       VALUES (tenancy.current_tenant_id(), gen_random_uuid(), $1, $2, $3)
       ON CONFLICT (tenant_id, role_key) DO NOTHING
       RETURNING role_key`,
      [
        role.key,
        role.label,
        'Provisional. Read out of the repaired legacy tree at settings-catalog.js:1 ' +
          'and adopted without anybody signing it off — see OPEN-DECISIONS PO-13a.',
      ],
    );
    if (created.length === 0) continue;

    for (const [kind, keys] of [
      ['module', role.modules],
      ['action', role.actions],
    ] as const) {
      for (const key of keys) {
        await tx.query(
          `INSERT INTO identity.role_grants
             (tenant_id, id, role_key, grant_kind, grant_key)
           VALUES (tenancy.current_tenant_id(), gen_random_uuid(), $1, $2, $3)
           ON CONFLICT (tenant_id, role_key, grant_kind, grant_key) DO NOTHING`,
          [role.key, kind, key],
        );
      }
    }
  }
}

/**
 * Give one principal a set of roles.
 *
 * Used once per tenant, at provisioning, on the first administrator. Without it
 * a newly provisioned organisation has an administrator entitled to nothing and
 * no screen from which to grant themselves anything — `provision_tenant` inserts
 * the principal with the column default, which is an empty role array.
 *
 * Every role is checked against the catalog first. Writing a role string that
 * no catalog row matches would store an entitlement to nothing, and the symptom
 * is a person who appears to hold a role and is refused everywhere.
 */
export async function assignRoles(
  tx: TxLike,
  principalId: string,
  roles: readonly string[],
): Promise<void> {
  const wanted = [...new Set(roles)];
  const known = await tx.query<{ role_key: string }>(
    `SELECT DISTINCT role_key FROM identity.role_catalog
      WHERE role_key = ANY($1::text[]) AND retired_at IS NULL`,
    [wanted],
  );

  // Set membership, not a count comparison.
  //
  // Counting was wrong in two directions and the second one hurt. Too FEW rows
  // is the real case and it reported correctly; too MANY — the same role_key
  // visible more than once — also failed the equality, computed an empty
  // `missing`, and raised the literally meaningless `no such role: `.
  //
  // That is reachable whenever the catalogue is not scoped to one tenant, which
  // is exactly what happens if this ever runs on a connection that bypasses
  // row-level security. RLS is one of three controls here and not one this
  // function should depend on for a coherent error message; a superuser
  // connection is a misconfiguration that ought to say so plainly rather than
  // report a role it can see as missing. Duplicates in `roles` broke it too.
  const found = new Set(known.map((k) => k.role_key));
  const missing = wanted.filter((r) => !found.has(r));
  if (missing.length > 0) {
    throw new RoleError(`no such role: ${missing.join(', ')}`);
  }

  await tx.query(`UPDATE identity.principals SET roles = $2::text[] WHERE id = $1`, [
    principalId,
    wanted,
  ]);
}

/**
 * Everybody in this tenant holding a given role.
 *
 * Used to work out who an approval request lands on. Deliberately returns ids
 * and nothing else — a caller working out who to notify has no business
 * receiving a directory of names and email addresses as a side effect.
 *
 * Tenant-scoped by RLS on `identity.principals`; no explicit tenant predicate
 * is needed and adding one would suggest the policy were optional.
 */
export async function principalsHoldingRole(
  tx: TxLike,
  roleKey: string,
): Promise<readonly string[]> {
  if (roleKey === '') return [];
  const rows = await tx.query<{ id: string }>(
    `SELECT id FROM identity.principals
      WHERE kind = 'staff' AND $1 = ANY(roles)`,
    [roleKey],
  );
  return rows.map((r) => r.id);
}

/**
 * Names for a set of principal ids — what a feed shows beside an event.
 * The display name, or the address when none was given; an id this tenant
 * does not hold is simply absent from the answer.
 */
export async function principalNames(
  tx: TxLike,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.query<{ id: string; name: string }>(
    `SELECT id, COALESCE(display_name, email) AS name
       FROM identity.principals
      WHERE id = ANY($1::uuid[])`,
    [[...new Set(ids)]],
  );
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Every enabled staff login whose roles hold a named power, by a role that is not retired. */
export async function principalsHoldingAction(tx: TxLike, action: string): Promise<readonly string[]> {
  const rows = await tx.query<{ id: string }>(
    `SELECT DISTINCT p.id
       FROM identity.principals p
       JOIN identity.role_grants g
         ON g.tenant_id = p.tenant_id AND g.role_key = ANY(p.roles) AND g.grant_kind = 'action' AND g.grant_key = $1
       JOIN identity.role_catalog c ON c.tenant_id = g.tenant_id AND c.role_key = g.role_key
      WHERE p.kind = 'staff' AND p.disabled_at IS NULL AND c.retired_at IS NULL
      ORDER BY p.id`,
    [action],
  );
  return rows.map((r) => r.id);
}

/**
 * The same people, named — for a screen that says who a decision waits on.
 *
 * Only those who can still act: a disabled principal holds the role on paper
 * and can clear nothing, and "waiting on Rahul" about somebody who left is
 * the wrong answer. The name is `display_name` (0083), or the address when
 * nobody gave one; a caller shows that, never a name guessed from an address.
 * Alphabetical, so the first name shown is the same on every read.
 */
export async function namedHoldersOfRole(
  tx: TxLike,
  roleKey: string,
): Promise<readonly { readonly id: string; readonly name: string }[]> {
  if (roleKey === '') return [];
  const rows = await tx.query<{ id: string; name: string }>(
    `SELECT id, COALESCE(display_name, email) AS name
       FROM identity.principals
      WHERE kind = 'staff' AND disabled_at IS NULL AND $1 = ANY(roles)
      ORDER BY COALESCE(display_name, email), id`,
    [roleKey],
  );
  return rows;
}

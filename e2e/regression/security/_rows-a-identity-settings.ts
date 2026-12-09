import { companyVersion, db, grantsVersion, operationalVersion, seriesFormatVersion, sqlFixture, taxSetupVersion, terminologyRead, tradeVersion } from '../support/db';
import { todayIST } from '../support/ids';
import {
  authz,
  clientPrincipal,
  countWhere,
  expect,
  capturingNow,
  expectRow,
  expectTenantRow,
  makePo,
  makeProject,
  makeVendor,
  idOf,
  markerCount,
  principalIdOf,
  rowHash,
  setHash,
  tenantRowHash,
  row,
  vendorLinkTarget,
  worldVendor,
  type Obj,
  type Sec,
} from './_helpers-a';

/**
 * T-SEC-071 … T-SEC-096: authorization on the identity routes (invites, roles), the per-person shell and
 * notification routes, the company settings and the portal-link routes (plan 70, section (a)).
 *
 * The settings writes that change a whole tenant (modules, numbering, terminology, the tax answers) run in
 * the worker's `settings` tenant, apart from the one the other rows build their records in.
 */

// 071 -------------------------------------------------------------------------
row('T-SEC-071', 'POST /identity/invites', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    // minting an invitation needs `manage_users`: N-07's fix (RPT-C-1's ceiling and redemption checks are separate)
    bugs: ['N-07'],
    prepare: async () => {
      const email = `invitee.${sec.code('i', 20).toLowerCase()}@regress.example`;
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/identity/invites',
        body: { email, kind: 'staff', roles: ['sales'], displayName: 'Invited salesperson' },
        watch: () => markerCount('identity.invites', sec.tenant.id, email),
        after: '1',
      };
    },
  });
});

async function makeRole(sec: Sec, grants: boolean): Promise<string> {
  const key = sec.roleKey();
  await sec.must('admin', 'POST', '/api/v1/identity/roles', { key, label: sec.name('Site coordinator').slice(0, 80) }, [200, 201], 'create role');
  if (grants) await sec.must('admin', 'PUT', `/api/v1/identity/roles/${key}/grants`, { modules: ['dashboard'], actions: [], expectedGrantsVersion: await grantsVersion(sec.tenant.id, key) }, [200, 204], 'grant role');
  return key;
}

// 072 -------------------------------------------------------------------------
row('T-SEC-072', 'PUT /identity/roles/:roleKey/grants', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      const key = await makeRole(sec, true);
      return {
        method: 'PUT',
        status: 200,
        refusal: 'Changing roles needs the "Manage people and roles" permission.',
        path: `/api/v1/identity/roles/${key}/grants`,
        body: { modules: ['dashboard', 'crm', 'boq'], actions: ['export_data'], expectedGrantsVersion: await grantsVersion(sec.tenant.id, key) },
        watch: () => setHash(sec, 'identity.role_grants', 'role_key', key),
        // exactly the set sent (the role was made with `dashboard` alone)
        verify: async () => {
          const rows = await db.many("SELECT grant_kind || ':' || grant_key AS g FROM identity.role_grants WHERE tenant_id = $1 AND role_key = $2 ORDER BY 1", [sec.tenant.id, key]);
          expect(rows.map((r) => String(r['g']))).toEqual(['action:export_data', 'module:boq', 'module:crm', 'module:dashboard']);
        },
      };
    },
  });
});

// 073 -------------------------------------------------------------------------
row('T-SEC-073', 'POST /identity/roles', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      const key = sec.roleKey();
      return {
        method: 'POST',
        status: 201,
        refusal: 'Changing roles needs the "Manage people and roles" permission.',
        path: '/api/v1/identity/roles',
        body: { key, label: 'Site coordinator' },
        watch: () => setHash(sec, 'identity.role_catalog', 'role_key', key),
      };
    },
  });
});

// 074 -------------------------------------------------------------------------
row('T-SEC-074', 'DELETE /identity/roles/:roleKey', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      const key = await makeRole(sec, false);
      return {
        method: 'DELETE',
        status: 200,
        refusal: 'Changing roles needs the "Manage people and roles" permission.',
        path: `/api/v1/identity/roles/${key}`,
        watch: () => setHash(sec, 'identity.role_catalog', 'role_key', key),
        // a role is retired, never deleted: its row stays with a retirement date
        verify: async () => {
          expect(String(await db.value('SELECT (retired_at IS NOT NULL)::text FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = $2', [sec.tenant.id, key])), 'the role is retired').toBe('true');
        },
      };
    },
  });
});

// 075 -------------------------------------------------------------------------
// The plan has bug:CF-RG-04. The symptom is the old accepted write (a rate recorded by the refused roles); CF-RG-04 is fixed
// (app.ts:323 mounts requireAction('manage_settings') in front of /finance/tax-rates), so the fixed branch runs.
row('T-SEC-075', 'POST /finance/tax-rates', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    bugs: ['CF-RG-04'],
    prepare: async () => {
      const key = sec.code('rg_sec', 40).toLowerCase();
      return {
        method: 'POST',
        status: 201,
        refusal: 'You cannot record a tax rate.',
        path: '/api/v1/finance/tax-rates',
        body: { key, rateBp: 1800, effectiveFrom: todayIST() },
        watch: () => markerCount('finance.tax_rates', sec.tenant.id, key),
        after: '1',
      };
    },
  });
});

// ---- the per-person routes ----------------------------------------------------------------------------------

const personal = async (sec: Sec, who: 'zero' | 'sales'): Promise<string> => principalIdOf(sec, who);

// 076 -------------------------------------------------------------------------
row('T-SEC-076', 'POST /shell/history', { fixture: 'sec', audited: false, late: false }, async (sec: Sec) => {
  const zeroId = await personal(sec, 'zero');
  const salesId = await personal(sec, 'sales');
  const entry = { kind: 'page', id: sec.code('page', 40), title: 'Tasks', href: '/tasks' };
  const written = async (principal: string): Promise<{ title: string; href: string } | undefined> => {
    const r = await db.maybe('SELECT title, href FROM workflow.recent_history WHERE tenant_id = $1 AND principal_id = $2 AND record_id = $3', [sec.tenant.id, principal, entry.id]);
    return r === undefined ? undefined : { title: String(r['title']), href: String(r['href']) };
  };
  const zeroBefore = await setHash(sec, 'workflow.recent_history', 'principal_id', zeroId);
  const zero = await sec.call(sec.cred('zero'), 'POST', '/api/v1/shell/history', entry);
  expect(zero.status, zero.text).toBe(200);
  const zeroAfter = await setHash(sec, 'workflow.recent_history', 'principal_id', zeroId);
  expect(zeroAfter, 'the zero-role login wrote its own history row').not.toBe(zeroBefore);
  expect(await written(zeroId), 'and it holds what was sent').toEqual({ title: 'Tasks', href: '/tasks' });
  expect(await written(salesId), 'nothing for the second principal yet').toBeUndefined();

  const salesBefore = await setHash(sec, 'workflow.recent_history', 'principal_id', salesId);
  const sales = await sec.call(sec.cred('sales'), 'POST', '/api/v1/shell/history', entry);
  expect(sales.status, sales.text).toBe(200);
  expect(await setHash(sec, 'workflow.recent_history', 'principal_id', zeroId), 'the second principal did not touch the first one\'s rows').toBe(zeroAfter);
  expect(await setHash(sec, 'workflow.recent_history', 'principal_id', salesId), 'the second principal wrote its own').not.toBe(salesBefore);
  expect(await written(salesId)).toEqual({ title: 'Tasks', href: '/tasks' });
});

// 077 -------------------------------------------------------------------------
row('T-SEC-077', 'PATCH /shell/preferences', { fixture: 'sec', audited: false, late: false }, async (sec: Sec) => {
  const zeroId = await personal(sec, 'zero');
  const salesId = await personal(sec, 'sales');
  const stored = async (principal: string): Promise<{ collapsed: unknown; open: unknown; keys: unknown } | undefined> => {
    const r = await db.maybe(
      `SELECT preferences->'sidebar'->'collapsed' AS collapsed, preferences->'sidebar'->'open' AS open, preferences->'singleKeyShortcuts' AS keys FROM workflow.person_preferences WHERE tenant_id = $1 AND principal_id = $2`,
      [sec.tenant.id, principal],
    );
    return r === undefined ? undefined : { collapsed: r['collapsed'], open: r['open'], keys: r['keys'] };
  };
  const zeroBefore = await setHash(sec, 'workflow.person_preferences', 'principal_id', zeroId);
  const zero = await sec.call(sec.cred('zero'), 'PATCH', '/api/v1/shell/preferences', { sidebar: { collapsed: true, open: ['money'] }, singleKeyShortcuts: true });
  expect(zero.status, zero.text).toBe(200);
  const zeroAfter = await setHash(sec, 'workflow.person_preferences', 'principal_id', zeroId);
  expect(zeroAfter, 'the zero-role login changed its own preferences').not.toBe(zeroBefore);
  expect(await stored(zeroId), 'and the row holds what was sent').toEqual({ collapsed: true, open: ['money'], keys: true });

  const salesBefore = await setHash(sec, 'workflow.person_preferences', 'principal_id', salesId);
  const sales = await sec.call(sec.cred('sales'), 'PATCH', '/api/v1/shell/preferences', { sidebar: { collapsed: false, open: [] }, singleKeyShortcuts: false });
  expect(sales.status, sales.text).toBe(200);
  expect(await setHash(sec, 'workflow.person_preferences', 'principal_id', zeroId), 'the second principal did not touch the first one\'s preferences').toBe(zeroAfter);
  expect(await setHash(sec, 'workflow.person_preferences', 'principal_id', salesId)).not.toBe(salesBefore);
  expect(await stored(salesId)).toEqual({ collapsed: false, open: [], keys: false });
  expect(await stored(zeroId), 'the first one\'s are as they were').toEqual({ collapsed: true, open: ['money'], keys: true });
});

const view = (name: string, shared: boolean): Obj => ({ listKey: 'orders', name, shared, criteria: { state: 'approved' }, columns: null });
const viewRows = (sec: Sec, name: string): Promise<string> => markerCount('workflow.saved_views', sec.tenant.id, name);

/** A view the caller may not delete is answered as one that does not exist (decided 2026-10-21; plan rows 078 and 079). */
function expectNoSuchView(res: { status: number; text: string; body: unknown }, who: string): void {
  expect(res.status, `${who}: ${res.text}`).toBe(404);
  expect((res.body as Obj)['code']).toBe('NOT_FOUND');
  expect((res.body as Obj)['message'], `${who}: the answer the API gives where existence is not to be confirmed`).toBe('No such view.');
}

// 078 -------------------------------------------------------------------------
row('T-SEC-078', 'POST /shell/views', { fixture: 'sec', audited: false, late: false }, async (sec: Sec) => {
  const own = sec.name('My approved orders');
  const shared = sec.name('Approved orders, everyone');
  // 1) zero-role saves an own view
  const mine = await sec.call<{ id: string }>(sec.cred('zero'), 'POST', '/api/v1/shell/views', view(own, false));
  expect(mine.status, mine.text).toBe(201);
  expect(await viewRows(sec, own)).toBe('1');
  // 2) zero-role and sales save a shared view: refused
  for (const who of ['zero', 'sales'] as const) {
    const refused = await sec.call(sec.cred(who), 'POST', '/api/v1/shell/views', view(shared, true));
    expect(refused.status, `${who}: ${refused.text}`).toBe(403);
    expect(refused.body['code']).toBe('FORBIDDEN');
    expect(refused.body['message'], `${who}: the guard's words (services/host/src/api/shell.ts:239)`).toBe('A view for the whole firm needs the settings permission.');
    expect(await viewRows(sec, shared), `${who}'s refused call wrote nothing`).toBe('0');
  }
  // 3) admin saves a shared view
  const made = await sec.call<{ id: string }>(sec.cred('admin'), 'POST', '/api/v1/shell/views', view(shared, true));
  expect(made.status, made.text).toBe(201);
  expect(await viewRows(sec, shared)).toBe('1');
  // 4) zero-role deletes admin's shared view: 404 "No such view."
  const before = await rowHash('workflow.saved_views', idOf(made.body));
  const del = await sec.call(sec.cred('zero'), 'DELETE', `/api/v1/shell/views/${idOf(made.body)}`);
  expectNoSuchView(del, 'zero-role deleting the shared view');
  expect(await rowHash('workflow.saved_views', idOf(made.body))).toBe(before);
  // the two rows: one own (the zero-role login's), one shared (no owner)
  const rows = await db.many('SELECT name, owner_id::text AS owner_id FROM workflow.saved_views WHERE tenant_id = $1 AND (name = $2 OR name = $3) ORDER BY name', [sec.tenant.id, own, shared]);
  expect(rows.map((r) => String(r['name']))).toEqual([own, shared].sort());
  const ownerOf = (name: string): unknown => rows.find((r) => r['name'] === name)?.['owner_id'];
  expect(ownerOf(own), 'the own view belongs to the person who saved it').toBe(await personal(sec, 'zero'));
  expect(ownerOf(shared), 'the shared view belongs to nobody').toBeNull();
});

// 079 -------------------------------------------------------------------------
row('T-SEC-079', 'DELETE /shell/views/:viewId', { fixture: 'sec', audited: false, late: false }, async (sec: Sec) => {
  const own = sec.name('My approved orders');
  const shared = sec.name('Approved orders, everyone');
  const mine = await sec.call<{ id: string }>(sec.cred('zero'), 'POST', '/api/v1/shell/views', view(own, false));
  expect(mine.status, mine.text).toBe(201);
  const mineBefore = await rowHash('workflow.saved_views', idOf(mine.body));
  // 1) another person (sales) cannot delete zero-role's own view; its owner can, and the row is gone
  const other = await sec.call(sec.cred('sales'), 'DELETE', `/api/v1/shell/views/${idOf(mine.body)}`);
  expectNoSuchView(other, 'sales deleting another person\'s own view');
  expect(await rowHash('workflow.saved_views', idOf(mine.body))).toBe(mineBefore);
  const gone = await sec.call(sec.cred('zero'), 'DELETE', `/api/v1/shell/views/${idOf(mine.body)}`);
  expect(gone.status, gone.text).toBe(200);
  expect(gone.body).toEqual({ ok: true });
  expect(await rowHash('workflow.saved_views', idOf(mine.body)), 'the owner\'s delete removed the row').toBe('absent');
  // 2) admin saves a shared view; zero-role, then sales, delete it: 404 "No such view.", the row untouched
  const everyone = await sec.call<{ id: string }>(sec.cred('admin'), 'POST', '/api/v1/shell/views', view(shared, true));
  expect(everyone.status, everyone.text).toBe(201);
  const sharedBefore = await rowHash('workflow.saved_views', idOf(everyone.body));
  for (const who of ['zero', 'sales'] as const) {
    const refused = await sec.call(sec.cred(who), 'DELETE', `/api/v1/shell/views/${idOf(everyone.body)}`);
    expectNoSuchView(refused, `${who} deleting the shared view`);
    expect(await rowHash('workflow.saved_views', idOf(everyone.body))).toBe(sharedBefore);
  }
  // 3) admin deletes the shared view
  const goneShared = await sec.call(sec.cred('admin'), 'DELETE', `/api/v1/shell/views/${idOf(everyone.body)}`);
  expect(goneShared.status, goneShared.text).toBe(200);
  expect(await rowHash('workflow.saved_views', idOf(everyone.body))).toBe('absent');
});

// 080 -------------------------------------------------------------------------
row('T-SEC-080', 'POST /records/:entityType/:entityId/comments', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'designer'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const po = await makePo(sec, { state: 'approved' });
      const body = sec.name('Delivery to the Koramangala site');
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/records/purchase_order/${po.id}/comments`,
        body: { body },
        watch: () => markerCount('workflow.record_comments', sec.tenant.id, body),
        after: '1',
      };
    },
  });
});

/** A comment that mentions people: the one way a notification is written for a staff login without an approval chain. */
async function notify(sec: Sec, ...to: string[]): Promise<void> {
  const po = await makePo(sec, { state: 'approved' });
  await sec.must('proc', 'POST', `/api/v1/records/purchase_order/${po.id}/comments`, { body: sec.name('Please check the delivery'), mentions: to }, [200, 201], 'comment with mentions');
}

const unread = async (recipient: string): Promise<string> => String(await db.value('SELECT count(*)::int FROM workflow.notifications WHERE recipient_id = $1 AND read_at IS NULL', [recipient]));

// 081 -------------------------------------------------------------------------
row('T-SEC-081', 'POST /notifications/read-all', { fixture: 'sec', audited: false, late: false }, async (sec: Sec) => {
  const zeroId = await personal(sec, 'zero');
  const salesId = await personal(sec, 'sales');
  const zeroBeforeNotify = await unread(zeroId);
  const salesBeforeNotify = await unread(salesId);
  await notify(sec, zeroId, salesId);
  const zeroUnread = await unread(zeroId);
  expect(zeroUnread, 'the zero-role login has exactly the one notification the comment made').toBe(String(Number(zeroBeforeNotify) + 1));
  const salesUnread = await unread(salesId);
  expect(salesUnread, 'sales has exactly the one the comment made').toBe(String(Number(salesBeforeNotify) + 1));

  const zero = await sec.call(sec.cred('zero'), 'POST', '/api/v1/notifications/read-all');
  expect(zero.status, zero.text).toBe(200);
  expect(zero.body, 'the answer counts exactly the notifications that were unread').toEqual({ marked: Number(zeroUnread) });
  expect(await unread(zeroId), 'every one of zero-role\'s notifications is read').toBe('0');
  expect(await unread(salesId), 'the second principal\'s are untouched').toBe(salesUnread);
});

// 082 -------------------------------------------------------------------------
row('T-SEC-082', 'POST /notifications/:id/read', { fixture: 'sec', audited: false, late: false }, async (sec: Sec) => {
  const zeroId = await personal(sec, 'zero');
  await notify(sec, zeroId);
  const row = await db.one('SELECT id::text AS id FROM workflow.notifications WHERE recipient_id = $1 AND read_at IS NULL ORDER BY created_at LIMIT 1', [zeroId]);
  const id = String(row['id']);
  const before = await rowHash('workflow.notifications', id);

  const other = await sec.call(sec.cred('sales'), 'POST', `/api/v1/notifications/${id}/read`);
  expect(other.status, `sales naming zero-role's notification: ${other.text}`).toBe(404);
  expect((other.body as Obj)['code']).toBe('NOT_FOUND');
  expect((other.body as Obj)['message'], 'somebody else\'s notification is indistinguishable from none').toBe('no such record');
  expect(await rowHash('workflow.notifications', id), 'untouched by the second principal').toBe(before);

  const own = await sec.call(sec.cred('zero'), 'POST', `/api/v1/notifications/${id}/read`);
  expect(own.status, own.text).toBe(204);
  expect(await rowHash('workflow.notifications', id), 'the owner read it').not.toBe(before);
  expect(String(await db.value('SELECT (read_at IS NOT NULL)::text FROM workflow.notifications WHERE id = $1', [id]))).toBe('true');
});

// ---- the company settings, in the settings tenant -----------------------------------------------------------

// 083 -------------------------------------------------------------------------
row('T-SEC-083', 'PUT /settings/modules/:key', { fixture: 'secSettings', audited: true, late: true }, async (sec: Sec) => {
  const key = 'procurement_plan';
  try {
    await authz(sec, {
      allowed: 'admin',
      refused: ['zero', 'sales'],
      prepare: async () => {
        await sec.must('admin', 'PUT', `/api/v1/settings/modules/${key}`, { enabled: true }, 200, 'switch the module on');
        return { method: 'PUT', status: 200, refusal: 'You cannot change which modules are switched on.', path: `/api/v1/settings/modules/${key}`, body: { enabled: false }, watch: () => setHash(sec, 'tenancy.tenant_modules', 'module_key', key) };
      },
    });
  } finally {
    await sec.must('admin', 'PUT', `/api/v1/settings/modules/${key}`, { enabled: true }, 200, 'put the module back on');
  }
});

// 084 -------------------------------------------------------------------------
row('T-SEC-084', 'PUT /settings/number-series/:moduleType', { fixture: 'secSettings', audited: true, late: true }, async (sec: Sec) => {
  const current = await db.maybe(
    `SELECT separator, padding, include_fy, fy_format, reset_each_fy, starting_number FROM procurement.number_series WHERE tenant_id = $1 AND module_type = 'purchase_order'`,
    [sec.tenant.id],
  );
  const format = {
    separator: String(current?.['separator'] ?? '/'),
    padding: Number(current?.['padding'] ?? 4),
    includeFy: Boolean(current?.['include_fy'] ?? true),
    fyFormat: String(current?.['fy_format'] ?? 'YYYY-YY'),
    resetEachFy: Boolean(current?.['reset_each_fy'] ?? true),
    startingNumber: Number(current?.['starting_number'] ?? 1),
  };
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      const prefix = sec.code('PO', 16);
      return {
        method: 'PUT',
        status: 200,
        refusal: 'You cannot change how documents are numbered.',
        path: '/api/v1/settings/number-series/purchase_order',
        body: { prefix, ...format, expectedFormatVersion: await seriesFormatVersion(sec.tenant.id, 'purchase_order') },
        watch: () => setHash(sec, 'procurement.number_series', 'module_type', 'purchase_order'),
        verify: async () => {
          const r = await db.one(`SELECT prefix, separator, padding::text AS padding FROM procurement.number_series WHERE tenant_id = $1 AND module_type = 'purchase_order'`, [sec.tenant.id]);
          expect({ prefix: r['prefix'], separator: r['separator'], padding: r['padding'] }).toEqual({ prefix, separator: format.separator, padding: String(format.padding) });
        },
      };
    },
  });
});

// 085 -------------------------------------------------------------------------
row('T-SEC-085', 'POST /settings/trade-packages', { fixture: 'secSettings', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      const code = sec.code('TRD', 16);
      return {
        method: 'POST',
        status: 201,
        refusal: 'You cannot change the trade list.',
        path: '/api/v1/settings/trade-packages',
        body: { code, name: sec.name('Acoustic ceilings').slice(0, 80), sortOrder: 40 },
        watch: () => markerCount('projects.trade_packages', sec.tenant.id, code),
        after: '1',
      };
    },
  });
});

// 086 -------------------------------------------------------------------------
row('T-SEC-086', 'PUT /settings/trade-packages/:tradePackageId', { fixture: 'secSettings', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      const code = sec.code('TRD', 16);
      await sec.must('admin', 'POST', '/api/v1/settings/trade-packages', { code, name: sec.name('Acoustic ceilings').slice(0, 80), sortOrder: 40 }, [200, 201], 'add trade package');
      const id = String(await db.value('SELECT id::text FROM projects.trade_packages WHERE tenant_id = $1 AND code = $2', [sec.tenant.id, code]));
      const name = sec.name('Acoustic ceilings and baffles').slice(0, 80);
      return {
        method: 'PUT',
        status: 200,
        refusal: 'You cannot change the trade list.',
        path: `/api/v1/settings/trade-packages/${id}`,
        body: { expectedVersion: await tradeVersion(id), code, name, description: 'Revised scope', sortOrder: 41, isActive: true },
        watch: () => rowHash('projects.trade_packages', id),
        verify: () => expectRow('projects.trade_packages', id, { name, description: 'Revised scope', sort_order: '41', is_active: 'true' }, 'the trade package'),
      };
    },
  });
});

// 087 -------------------------------------------------------------------------
row('T-SEC-087', 'PUT /settings/company', { fixture: 'secSettings', audited: true, late: true }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      const address = sec.name('4th Floor, Koramangala Industrial Layout');
      return {
        method: 'PUT',
        status: 200,
        refusal: 'You cannot change the organisation\'s details.',
        path: '/api/v1/settings/company',
        body: { expectedVersion: await companyVersion(sec.tenant.id), address, phone: '+91 80 4000 1234', email: 'accounts@regress.example' },
        watch: () => tenantRowHash('tenancy.company_profile', sec.tenant.id),
        verify: () => expectTenantRow('tenancy.company_profile', sec.tenant.id, { address, phone: '+91 80 4000 1234', email: 'accounts@regress.example' }, 'the company profile'),
      };
    },
  });
});

// 088 -------------------------------------------------------------------------
row('T-SEC-088', 'PUT /settings/operational', { fixture: 'secSettings', audited: true, late: true }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => ({
      method: 'PUT',
      status: 200,
      refusal: 'You cannot change the operational defaults.',
      path: '/api/v1/settings/operational',
      body: { expectedVersion: await operationalVersion(sec.tenant.id), poTerms: sec.name('Payment 30 days from receipt of the bill').slice(0, 500), crmStaleDays: 21 },
      watch: () => tenantRowHash('tenancy.operational_defaults', sec.tenant.id),
    }),
  });
});

// 089 -------------------------------------------------------------------------
row('T-SEC-089', 'PUT /settings/terminology', { fixture: 'secSettings', audited: true, late: true }, async (sec: Sec) => {
  const word = await db.maybe(`SELECT word FROM tenancy.terminology WHERE tenant_id = $1 AND term_key = 'vendor'`, [sec.tenant.id]);
  const next = word?.['word'] === 'Supplier' ? 'Vendor' : 'Supplier';
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => ({
      method: 'PUT',
      status: 200,
      refusal: 'You cannot change the words this organisation uses.',
      path: '/api/v1/settings/terminology',
      body: { read: await terminologyRead(sec.tenant.id), vendor: next },
      watch: () => setHash(sec, 'tenancy.terminology', 'tenant_id', sec.tenant.id),
      verify: async () => {
        expect(String(await db.value(`SELECT word FROM tenancy.terminology WHERE tenant_id = $1 AND term_key = 'vendor'`, [sec.tenant.id])), 'the vendor word').toBe(next);
      },
    }),
  });
});

const taxSetup = async (sec: Sec): Promise<boolean> =>
  Boolean((await db.maybe('SELECT buyer_turnover_over_194q FROM tenancy.tax_setup WHERE tenant_id = $1', [sec.tenant.id]))?.['buyer_turnover_over_194q']);

// 090 -------------------------------------------------------------------------
row('T-SEC-090', 'PUT /settings/tax-setup', { fixture: 'secSettings', audited: true, late: true }, async (sec: Sec) => {
  let flip = !(await taxSetup(sec));
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      const body = { expectedVersion: await taxSetupVersion(sec.tenant.id), worksContractBundling: true, transporterPanDeclared: true, buyerTurnoverOver10Crore: flip };
      flip = !flip;
      return { method: 'PUT', status: 200, refusal: 'You cannot change the answers about your business.', path: '/api/v1/settings/tax-setup', body, watch: () => tenantRowHash('tenancy.tax_setup', sec.tenant.id) };
    },
  });
});

// 091 -------------------------------------------------------------------------
row('T-SEC-091', 'POST /settings/tax-setup/complete', { fixture: 'secSettings', audited: true, late: true }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      await sec.must('admin', 'PUT', '/api/v1/settings/tax-setup', { expectedVersion: await taxSetupVersion(sec.tenant.id), worksContractBundling: true, transporterPanDeclared: true, buyerTurnoverOver10Crore: false }, [200, 204], 'answer the tax questions');
      return { method: 'POST', status: 200, refusal: 'You cannot change the tax review.', path: '/api/v1/settings/tax-setup/complete', watch: () => tenantRowHash('tenancy.tax_setup', sec.tenant.id) };
    },
  });
});

// 092 -------------------------------------------------------------------------
// The load adds only the values the tenant lacks (WHERE NOT EXISTS, services/finance/src/application/tax-rates.ts:229), so a refused call
// could not be seen to do anything on a tenant that holds them all. Each attempt therefore starts one provisional rate short (removed with
// `sqlFixture`: no route deletes a rate; app_runtime holds DELETE on finance.tax_rates, 0004_tally_voucher_staging.sql:146): an allowed
// load puts it back, a refused one must not. The thresholds cannot be removed (app_runtime has no DELETE on them, 0092:79) and are
// watched all the same.
row('T-SEC-092', 'POST /settings/tax/statutory-values', { fixture: 'secSettings', audited: true, late: true }, async (sec: Sec) => {
  const rates = (): Promise<string> => countWhere(sec, 'finance.tax_rates', 'status', 'provisional');
  const held = async (): Promise<string> => `${await setHash(sec, 'finance.tax_rates', 'tenant_id', sec.tenant.id)}|${await setHash(sec, 'finance.tds_thresholds', 'tenant_id', sec.tenant.id)}`;
  let full: string | null = null;
  // precondition: the settings tenant holds no statutory rate before the first allowed load (nothing else loads them there)
  if (!capturingNow()) expect(await rates(), 'the settings tenant starts with no provisional rate').toBe('0');
  let added: unknown = null;
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      if (full !== null) {
        // an earlier refused attempt left its rate missing: load the catalogue whole again, then remove one
        await sec.must('admin', 'POST', '/api/v1/settings/tax/statutory-values', undefined, 200, 'load the provisional values again');
        expect(await rates(), 'the catalogue is whole before the attempt is prepared').toBe(full);
        await sqlFixture(
          'remove one provisional tax rate: no route deletes one, and the load only adds what is missing',
          sec.tenant.id,
          `DELETE FROM finance.tax_rates WHERE tenant_id = $1 AND id = (SELECT id FROM finance.tax_rates WHERE tenant_id = $1 AND status = 'provisional' ORDER BY key, payee_class NULLS FIRST, effective_from LIMIT 1)`,
        );
        expect(Number(await rates()), 'the catalogue is one rate short before the attempt').toBe(Number(full) - 1);
      }
      return {
        method: 'POST',
        status: 200,
        refusal: 'You cannot change the statutory values.',
        path: '/api/v1/settings/tax/statutory-values',
        watch: held,
        check: (res) => {
          added = res.body['ratesAdded'];
        },
        verify: async () => {
          if (full === null) {
            full = await rates();
            expect(Number(full), 'the first load wrote the catalogue').toBeGreaterThan(0);
            expect(added, 'and said it wrote exactly the rates the tenant now holds').toBe(Number(full));
          } else {
            expect(await rates(), 'the load put the missing rate back').toBe(full);
            expect(added, 'and said it added exactly the one').toBe(1);
          }
        },
      };
    },
  });
});

// ---- portal links -------------------------------------------------------------------------------------------

// 093 -------------------------------------------------------------------------
row('T-SEC-093', 'POST /settings/client-accounts/:principalId/projects', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  const principal = await clientPrincipal(sec);
  await authz(sec, {
    allowed: 'admin',
    // site: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'site'],
    prepare: async () => {
      const project = await makeProject(sec);
      return {
        method: 'POST',
        status: 200,
        refusal: 'You cannot change who sees what.',
        path: `/api/v1/settings/client-accounts/${principal}/projects`,
        body: { projectId: project.id },
        watch: async () => String(await db.value(`SELECT count(*)::int FROM identity.principal_links WHERE principal_id = $1 AND subject_id = $2`, [principal, project.id])),
        after: '1',
      };
    },
  });
});

// 094 -------------------------------------------------------------------------
row('T-SEC-094', 'DELETE /settings/client-accounts/:principalId/projects/:projectId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  const principal = await clientPrincipal(sec);
  await authz(sec, {
    allowed: 'admin',
    // site: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'site'],
    prepare: async () => {
      const project = await makeProject(sec);
      await sec.must('admin', 'POST', `/api/v1/settings/client-accounts/${principal}/projects`, { projectId: project.id }, [200, 201, 204], 'link the client login');
      return {
        method: 'DELETE',
        status: 200,
        refusal: 'You cannot change who sees what.',
        path: `/api/v1/settings/client-accounts/${principal}/projects/${project.id}`,
        watch: async () => String(await db.value(`SELECT count(*)::int FROM identity.principal_links WHERE principal_id = $1 AND subject_id = $2`, [principal, project.id])),
        after: '0',
      };
    },
  });
});

// 095 -------------------------------------------------------------------------
row('T-SEC-095', 'POST /settings/vendor-accounts/:principalId/vendors', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  const principal = await vendorLinkTarget(sec);
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      const vendor = await makeVendor(sec);
      return {
        method: 'POST',
        status: 200,
        refusal: 'You cannot change who sees what.',
        path: `/api/v1/settings/vendor-accounts/${principal}/vendors`,
        body: { vendorId: idOf(vendor) },
        watch: async () => String(await db.value(`SELECT count(*)::int FROM identity.principal_links WHERE principal_id = $1 AND subject_id = $2`, [principal, idOf(vendor)])),
        after: '1',
      };
    },
  });
});

// 096 -------------------------------------------------------------------------
row('T-SEC-096', 'DELETE /settings/vendor-accounts/:principalId/vendors/:vendorId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  const principal = await vendorLinkTarget(sec);
  await authz(sec, {
    allowed: 'admin',
    refused: ['zero', 'sales'],
    prepare: async () => {
      const vendor = await makeVendor(sec);
      await sec.must('admin', 'POST', `/api/v1/settings/vendor-accounts/${principal}/vendors`, { vendorId: idOf(vendor) }, [200, 201, 204], 'link the vendor login');
      return {
        method: 'DELETE',
        status: 200,
        refusal: 'You cannot change who sees what.',
        path: `/api/v1/settings/vendor-accounts/${principal}/vendors/${idOf(vendor)}`,
        watch: async () => String(await db.value(`SELECT count(*)::int FROM identity.principal_links WHERE principal_id = $1 AND subject_id = $2`, [principal, idOf(vendor)])),
        after: '0',
      };
    },
  });
});

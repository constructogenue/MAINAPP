import { companyVersion, db, grantsVersion, operationalVersion, seriesFormatVersion, taxSetupVersion, terminologyRead, tradeVersion } from '../support/db';
import { gstin, isoDate, todayIST } from '../support/ids';
import { expectAudited } from './_helpers-d-audit';
import {
  RS,
  colsHash,
  countWhere,
  idOf,
  makeAcknowledgedBill,
  makePo,
  makeProject,
  makeVendor,
  markerCount,
  principalId,
  rowHash,
  setHash,
  sharedOwnTenant,
  tenantRowHash,
  test,
  type Dsec,
  type Obj,
} from './_helpers-d';

/**
 * T-SEC-420 … 444 and 472: the audit trail of the identity, settings, finance and money actions. See
 * `_helpers-d-audit.ts`. Every row is `bug:RPT-E-3`.
 *
 * The settings that change a whole tenant (modules, numbering, company details, terminology, tax answers, the
 * statutory values) are made in a tenant of this worker's own that the money rows never use, so a switched module or an
 * overwritten registration cannot reach a payment or an invoice.
 */

const bodyId = (res: { body: Obj }): string => String(res.body['id']);

/** The worker's tenant for whole-tenant settings: roles only, no company registration, no statutory values. */
function settingsTenant(testId: string, setTimeout: (ms: number) => void, timeout: number): Promise<Dsec> {
  return sharedOwnTenant('settings', testId, setTimeout, timeout, { registered: false });
}

test('T-SEC-420 · Audit: invitation sent (POST /api/v1/identity/invites)', { tag: ['@bug'] }, async ({ d }) => {
  const email = `invitee.${d.code('i', 20).toLowerCase()}@regress.example`;
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/identity/invites',
    body: { email, kind: 'staff', roles: ['sales'], displayName: 'Invited salesperson' },
    entityType: 'invite',
    verb: 'sent',
    entityId: async () => String(await db.value('SELECT id::text FROM identity.invites WHERE tenant_id = $1 AND email = $2', [d.tenant.id, email])),
    effect: () => markerCount('identity.invites', d.tenant.id, email),
    effectAfter: '1',
    before: null,
    after: [email, 'sales'],
  });
});

async function makeRole(d: Dsec, grants: boolean): Promise<string> {
  const key = d.roleKey();
  await d.must('admin', 'POST', '/api/v1/identity/roles', { key, label: d.name('Site coordinator').slice(0, 80) }, [200, 201], 'create role');
  if (grants) await d.must('admin', 'PUT', `/api/v1/identity/roles/${key}/grants`, { modules: ['dashboard'], actions: [], expectedGrantsVersion: await grantsVersion(d.tenant.id, key) }, [200, 204], 'grant role');
  return key;
}

test('T-SEC-421 · Audit: role grants changed (PUT /api/v1/identity/roles/:roleKey/grants)', { tag: ['@bug'] }, async ({ d }) => {
  const key = await makeRole(d, true);
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'PUT',
    path: `/api/v1/identity/roles/${key}/grants`,
    body: { modules: ['dashboard', 'crm', 'boq'], actions: ['export_data'], expectedGrantsVersion: await grantsVersion(d.tenant.id, key) },
    entityType: 'role',
    verb: 'grants_changed',
    // a role change's trail came with RPT-C-7's fix (`role-change-guard.ts`), ahead of RPT-E-3's general one
    bugs: [],
    entityId: key,
    effect: () => setHash('identity.role_grants', 'role_key', key),
    before: ['dashboard'],
    after: ['dashboard', 'crm', 'boq', 'export_data'],
  });
});

test('T-SEC-422 · Audit: role added (POST /api/v1/identity/roles)', { tag: ['@bug'] }, async ({ d }) => {
  const key = d.roleKey();
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/identity/roles',
    body: { key, label: 'Site coordinator' },
    entityType: 'role',
    verb: 'added',
    // a role change's trail came with RPT-C-7's fix (`role-change-guard.ts`), ahead of RPT-E-3's general one
    bugs: [],
    entityId: key,
    effect: () => setHash('identity.role_catalog', 'role_key', key),
    before: null,
    after: [key, 'Site coordinator'],
  });
});

test('T-SEC-423 · Audit: role deleted (DELETE /api/v1/identity/roles/:roleKey)', { tag: ['@bug'] }, async ({ d }) => {
  const key = await makeRole(d, false);
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/identity/roles/${key}`,
    entityType: 'role',
    verb: 'deleted',
    // a role change's trail came with RPT-C-7's fix (`role-change-guard.ts`), ahead of RPT-E-3's general one
    bugs: [],
    entityId: key,
    effect: () => setHash('identity.role_catalog', 'role_key', key),
    before: [key],
    after: null,
  });
});

test('T-SEC-424 · Audit: tax rate added (POST /api/v1/finance/tax-rates)', { tag: ['@bug'] }, async ({ d }) => {
  const key = d.code('rg_sec', 40).toLowerCase();
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/finance/tax-rates',
    body: { key, rateBp: 1800, effectiveFrom: todayIST() },
    entityType: 'tax_rate',
    verb: 'added',
    entityId: bodyId,
    effect: () => markerCount('finance.tax_rates', d.tenant.id, key),
    effectAfter: '1',
    before: null,
    after: [key],
  });
});

test('T-SEC-425 · Audit: comment added (POST /api/v1/records/:entityType/:entityId/comments)', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'approved' });
  const body = d.name('Delivery to the Koramangala site');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/records/purchase_order/${po.id}/comments`,
    body: { body },
    entityType: 'comment',
    verb: 'added',
    entityId: async () => String(await db.value('SELECT id::text FROM workflow.record_comments WHERE entity_id = $1 AND body = $2', [po.id, body])),
    effect: () => countWhere('workflow.record_comments', 'entity_id', po.id),
    effectAfter: '1',
    before: null,
    after: [body],
  });
});

test('T-SEC-426 · Audit: module switched (PUT /api/v1/settings/modules/:key)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await settingsTenant(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  const key = 'procurement_plan';
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'PUT',
    path: `/api/v1/settings/modules/${key}`,
    body: { enabled: false },
    entityType: 'module',
    verb: 'switched',
    entityId: key,
    effect: async () => String(await db.value(`SELECT enabled::text FROM tenancy.tenant_modules WHERE tenant_id = $1 AND module_key = $2`, [d.tenant.id, key])),
    effectAfter: 'false',
    before: { enabled: true },
    after: { enabled: false },
  });
});

test('T-SEC-427 · Audit: number series changed (PUT /api/v1/settings/number-series/:moduleType)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await settingsTenant(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  // the series of a tenant that has raised nothing yet is its default format: read it from the API, which names it either way
  const seriesOf = async (): Promise<Obj> => {
    const list = await d.must<{ items: Array<{ moduleType: string; format: Obj }> }>('admin', 'GET', '/api/v1/settings/number-series', undefined, 200, 'list the number series');
    const found = list.items.find((i) => i.moduleType === 'purchase_order');
    if (found === undefined) throw new Error('the tenant has no purchase_order series');
    return found.format;
  };
  const current = await seriesOf();
  const prefix = d.code('PO', 16);
  const format = {
    separator: current['separator'],
    padding: current['padding'],
    includeFy: current['includeFy'],
    fyFormat: current['fyFormat'],
    resetEachFy: current['resetEachFy'],
    startingNumber: current['startingNumber'],
  };
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'PUT',
    path: '/api/v1/settings/number-series/purchase_order',
    body: { prefix, ...format, expectedFormatVersion: await seriesFormatVersion(d.tenant.id, 'purchase_order') },
    entityType: 'number_series',
    verb: 'changed',
    entityId: 'purchase_order',
    effect: async () => String((await seriesOf())['prefix']),
    effectAfter: prefix,
    after: [prefix],
  });
});

test('T-SEC-428 · Audit: trade package added (POST /api/v1/settings/trade-packages)', { tag: ['@bug'] }, async ({ d }) => {
  const code = d.code('TRD', 16);
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/settings/trade-packages',
    body: { code, name: d.name('Acoustic ceilings').slice(0, 80), sortOrder: 40 },
    entityType: 'trade_package',
    verb: 'added',
    entityId: bodyId,
    effect: () => markerCount('projects.trade_packages', d.tenant.id, code),
    effectAfter: '1',
    before: null,
    after: [code],
  });
});

test('T-SEC-429 · Audit: trade package edited (PUT /api/v1/settings/trade-packages/:tradePackageId)', { tag: ['@bug'] }, async ({ d }) => {
  const code = d.code('TRD', 16);
  const name = d.name('Acoustic ceilings').slice(0, 80);
  await d.must('admin', 'POST', '/api/v1/settings/trade-packages', { code, name, sortOrder: 40 }, [200, 201], 'add trade package');
  const id = String(await db.value('SELECT id::text FROM projects.trade_packages WHERE tenant_id = $1 AND code = $2', [d.tenant.id, code]));
  const revised = d.name('Acoustic ceilings and baffles').slice(0, 80);
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'PUT',
    path: `/api/v1/settings/trade-packages/${id}`,
    body: { expectedVersion: await tradeVersion(id), code, name: revised, description: 'Revised scope', sortOrder: 41, isActive: true },
    entityType: 'trade_package',
    verb: 'edited',
    entityId: id,
    effect: () => rowHash('projects.trade_packages', id),
    before: [name],
    after: [revised],
  });
});

test('T-SEC-430 · Audit: company profile changed (PUT /api/v1/settings/company)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await settingsTenant(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  const address = d.name('4th Floor, Koramangala Industrial Layout');
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'PUT',
    path: '/api/v1/settings/company',
    body: { expectedVersion: await companyVersion(d.tenant.id), address, phone: '+91 80 4000 1234', email: 'accounts@regress.example' },
    entityType: 'company_profile',
    verb: 'changed',
    entityId: d.tenant.id,
    effect: () => tenantRowHash('tenancy.company_profile', d.tenant.id),
    after: [address],
  });
});

test('T-SEC-431 · Audit: operational defaults changed (PUT /api/v1/settings/operational)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await settingsTenant(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  const poTerms = d.name('Payment 30 days from receipt of the bill').slice(0, 500);
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'PUT',
    path: '/api/v1/settings/operational',
    body: { expectedVersion: await operationalVersion(d.tenant.id), poTerms, crmStaleDays: 21 },
    entityType: 'operational_defaults',
    verb: 'changed',
    entityId: d.tenant.id,
    effect: () => tenantRowHash('tenancy.operational_defaults', d.tenant.id),
    after: [poTerms],
  });
});

test('T-SEC-432 · Audit: terminology changed (PUT /api/v1/settings/terminology)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await settingsTenant(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  // each pair takes one of its two words, so the change is to whichever word the tenant does not use now
  const word = await db.maybe(`SELECT word FROM tenancy.terminology WHERE tenant_id = $1 AND term_key = 'vendor'`, [d.tenant.id]);
  const was = word?.['word'] === 'Supplier' ? 'Supplier' : 'Vendor';
  const next = was === 'Supplier' ? 'Vendor' : 'Supplier';
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'PUT',
    path: '/api/v1/settings/terminology',
    body: { read: await terminologyRead(d.tenant.id), vendor: next },
    entityType: 'terminology',
    verb: 'changed',
    entityId: d.tenant.id,
    effect: async () => String((await db.maybe(`SELECT word FROM tenancy.terminology WHERE tenant_id = $1 AND term_key = 'vendor'`, [d.tenant.id]))?.['word'] ?? 'default'),
    effectAfter: next,
    after: [next],
  });
});

test('T-SEC-433 · Audit: tax answers changed (PUT /api/v1/settings/tax-setup)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await settingsTenant(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  const was = Boolean((await db.maybe('SELECT buyer_turnover_over_194q FROM tenancy.tax_setup WHERE tenant_id = $1', [d.tenant.id]))?.['buyer_turnover_over_194q']);
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'PUT',
    path: '/api/v1/settings/tax-setup',
    body: { expectedVersion: await taxSetupVersion(d.tenant.id), worksContractBundling: true, transporterPanDeclared: true, buyerTurnoverOver10Crore: !was },
    entityType: 'tax_setup',
    verb: 'answers_changed',
    entityId: d.tenant.id,
    effect: () => tenantRowHash('tenancy.tax_setup', d.tenant.id),
  });
});

test('T-SEC-434 · Audit: tax review completed (POST /api/v1/settings/tax-setup/complete)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await settingsTenant(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  await d.must('admin', 'PUT', '/api/v1/settings/tax-setup', { expectedVersion: await taxSetupVersion(d.tenant.id), worksContractBundling: true, transporterPanDeclared: true, buyerTurnoverOver10Crore: false }, [200, 204], 'answer the tax questions');
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/settings/tax-setup/complete',
    entityType: 'tax_setup',
    verb: 'review_completed',
    entityId: d.tenant.id,
    effect: () => tenantRowHash('tenancy.tax_setup', d.tenant.id),
  });
});

test('T-SEC-435 · Audit: statutory values added (POST /api/v1/settings/tax/statutory-values)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await settingsTenant(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/settings/tax/statutory-values',
    entityType: 'statutory_values',
    verb: 'added',
    entityId: d.tenant.id,
    effect: async () => `${String(await db.value('SELECT count(*)::int FROM finance.tax_rates WHERE tenant_id = $1', [d.tenant.id]))}|${String(await db.value('SELECT count(*)::int FROM finance.tds_thresholds WHERE tenant_id = $1', [d.tenant.id]))}`,
  });
});

/** The audit case for a link row: a portal login granted a project or a vendor. */
test('T-SEC-436 · Audit: client given a project (POST /api/v1/settings/client-accounts/:principalId/projects)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const principal = d.world.clientLoginId;
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/settings/client-accounts/${principal}/projects`,
    body: { projectId: project.id },
    entityType: 'principal_link',
    verb: 'granted',
    entityId: async () => String(await db.value('SELECT id::text FROM identity.principal_links WHERE principal_id = $1 AND subject_id = $2', [principal, project.id])),
    effect: () => countWhere('identity.principal_links', 'subject_id', project.id),
    effectAfter: '1',
    before: null,
    after: [principal, project.id],
  });
});

test('T-SEC-437 · Audit: client project revoked (DELETE /api/v1/settings/client-accounts/:principalId/projects/:projectId)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const principal = d.world.clientLoginId;
  await d.must('admin', 'POST', `/api/v1/settings/client-accounts/${principal}/projects`, { projectId: project.id }, [200, 201, 204], 'link the client login');
  const linkId = String(await db.value('SELECT id::text FROM identity.principal_links WHERE principal_id = $1 AND subject_id = $2', [principal, project.id]));
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/settings/client-accounts/${principal}/projects/${project.id}`,
    entityType: 'principal_link',
    verb: 'revoked',
    entityId: linkId,
    effect: () => countWhere('identity.principal_links', 'subject_id', project.id),
    effectAfter: '0',
    before: [principal, project.id],
    after: null,
  });
});

test('T-SEC-438 · Audit: vendor login given a vendor (POST /api/v1/settings/vendor-accounts/:principalId/vendors)', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await makeVendor(d);
  const principal = d.world.linkLoginId;
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/settings/vendor-accounts/${principal}/vendors`,
    body: { vendorId: idOf(vendor) },
    entityType: 'principal_link',
    verb: 'granted',
    entityId: async () => String(await db.value('SELECT id::text FROM identity.principal_links WHERE principal_id = $1 AND subject_id = $2', [principal, idOf(vendor)])),
    effect: () => countWhere('identity.principal_links', 'subject_id', idOf(vendor)),
    effectAfter: '1',
    before: null,
    after: [principal, idOf(vendor)],
  });
});

test('T-SEC-439 · Audit: vendor login revoked (DELETE /api/v1/settings/vendor-accounts/:principalId/vendors/:vendorId)', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await makeVendor(d);
  const principal = d.world.linkLoginId;
  await d.must('admin', 'POST', `/api/v1/settings/vendor-accounts/${principal}/vendors`, { vendorId: idOf(vendor) }, [200, 201, 204], 'link the vendor login');
  const linkId = String(await db.value('SELECT id::text FROM identity.principal_links WHERE principal_id = $1 AND subject_id = $2', [principal, idOf(vendor)]));
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/settings/vendor-accounts/${principal}/vendors/${idOf(vendor)}`,
    entityType: 'principal_link',
    verb: 'revoked',
    entityId: linkId,
    effect: () => countWhere('identity.principal_links', 'subject_id', idOf(vendor)),
    effectAfter: '0',
    before: [principal, idOf(vendor)],
    after: null,
  });
});

test('T-SEC-440 · Audit: bill paid (POST /api/v1/money/bills/:billId/pay)', { tag: ['@bug'] }, async ({ d }) => {
  const bill = await makeAcknowledgedBill(d);
  const reference = d.code('NEFT', 40);
  await expectAudited(d, {
    as: d.cred('accountant'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/money/bills/${bill.id}/pay`,
    body: { paidOn: todayIST(), reference },
    entityType: 'vendor_payment',
    verb: 'paid',
    entityId: async () => String(await db.value('SELECT id::text FROM finance.vendor_payments WHERE bill_id = $1', [bill.id])),
    effect: () => countWhere('finance.vendor_payments', 'bill_id', bill.id),
    effectAfter: '1',
    before: null,
    after: [reference],
  });
});

test('T-SEC-441 · Audit: retention released (POST /api/v1/money/retention/:holdingId/release)', { tag: ['@bug'] }, async ({ d }) => {
  // retention is withheld when a bill is paid: retention on the order, a bill from the vendor, acknowledged, paid
  const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId });
  await d.must('finance', 'POST', '/api/v1/purchase-orders/retention', { purchaseOrderId: po.id, retentionRateBp: 1000 }, [200, 201], 'record retention');
  await makeAcknowledgedBill(d, { po }).then((bill) => d.must('accountant', 'POST', `/api/v1/money/bills/${bill.id}/pay`, { paidOn: todayIST(), reference: d.code('NEFT', 40) }, [200, 201], 'pay the bill'));
  const holdingId = String(await db.value('SELECT id::text FROM procurement.retention_holdings WHERE purchase_order_id = $1', [po.id]));
  const reference = d.code('NEFT', 40);
  await expectAudited(d, {
    as: d.cred('accountant'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/money/retention/${holdingId}/release`,
    body: { releasedOn: todayIST(), reference },
    entityType: 'retention_holding',
    verb: 'released',
    entityId: holdingId,
    effect: () => colsHash('procurement.retention_holdings', holdingId, ['stage', 'version']),
    after: [reference],
  });
});

function invoiceBody(d: Dsec, projectId: string, description: string): Obj {
  return {
    projectId,
    invoiceDate: todayIST(),
    expectedOn: isoDate(30),
    certifiedOn: todayIST(),
    description,
    taxableAmount: RS(100_000),
    placeOfSupply: '29',
    clientGstin: gstin(`${d.tenant.slug}:client`, '29'),
  };
}

async function issuedInvoice(d: Dsec): Promise<{ id: string; description: string }> {
  const project = await makeProject(d);
  const description = d.name('Running account bill 1');
  await d.must('accountant', 'POST', '/api/v1/money/client-invoices', invoiceBody(d, project.id, description), [200, 201], 'raise a tax invoice');
  return { id: String(await db.value('SELECT id::text FROM finance.client_invoices WHERE tenant_id = $1 AND description = $2', [d.tenant.id, description])), description };
}

test('T-SEC-442 · Audit: tax invoice raised (POST /api/v1/money/client-invoices)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const description = d.name('Running account bill 1');
  await expectAudited(d, {
    as: d.cred('accountant'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/money/client-invoices',
    body: invoiceBody(d, project.id, description),
    entityType: 'client_invoice',
    verb: 'raised',
    entityId: bodyId,
    effect: () => markerCount('finance.client_invoices', d.tenant.id, description),
    effectAfter: '1',
    before: null,
    after: [description, RS(100_000)],
  });
});

test('T-SEC-443 · Audit: client receipt recorded (POST /api/v1/money/client-invoices/:invoiceId/receipts)', { tag: ['@bug'] }, async ({ d }) => {
  const invoice = await issuedInvoice(d);
  const reference = d.code('RTGS', 40);
  await expectAudited(d, {
    as: d.cred('accountant'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/money/client-invoices/${invoice.id}/receipts`,
    body: { receivedOn: todayIST(), amount: RS(50_000), reference },
    entityType: 'client_receipt',
    verb: 'recorded',
    entityId: async () => String(await db.value('SELECT id::text FROM finance.client_receipts WHERE invoice_id = $1', [invoice.id])),
    effect: () => countWhere('finance.client_receipts', 'invoice_id', invoice.id),
    effectAfter: '1',
    before: null,
    after: [reference, RS(50_000)],
  });
});

test('T-SEC-444 · Audit: tax invoice cancelled (POST /api/v1/money/client-invoices/:invoiceId/cancel)', { tag: ['@bug'] }, async ({ d }) => {
  const invoice = await issuedInvoice(d);
  const reason = 'Raised against the wrong running account';
  await expectAudited(d, {
    as: d.cred('accountant'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/money/client-invoices/${invoice.id}/cancel`,
    body: { reason },
    entityType: 'client_invoice',
    verb: 'cancelled',
    entityId: invoice.id,
    effect: () => colsHash('finance.client_invoices', invoice.id, ['state', 'cancelled_at', 'cancel_reason']),
    before: ['issued'],
    after: ['cancelled', reason],
  });
});

test('T-SEC-472 · Audit: invitation redeemed (POST /invite/v1/accept)', { tag: ['@bug'] }, async ({ d }) => {
  const invitee = `invitee.${d.code('i', 20).toLowerCase()}@regress.example`;
  const invited = await d.must<{ url: string }>('admin', 'POST', '/api/v1/identity/invites', { email: invitee, kind: 'staff', roles: ['sales'], displayName: 'Invited salesperson' }, 201, 'send the invitation');
  const token = new URL(invited.url).searchParams.get('invite');
  if (token === null) throw new Error(`the invitation carries no token: ${invited.url}`);
  const inviteId = String(await db.value('SELECT id::text FROM identity.invites WHERE tenant_id = $1 AND email = $2', [d.tenant.id, invitee]));
  await expectAudited(d, {
    as: invitee,
    kind: 'staff',
    method: 'POST',
    path: '/invite/v1/accept',
    body: { token },
    status: [201],
    // the actor is the person who redeemed it: a principal that does not exist until the call
    actor: async () => String(await db.value('SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2', [d.tenant.id, invitee])),
    entityType: 'invite',
    verb: 'redeemed',
    entityId: inviteId,
    effect: async () => String(await db.value('SELECT (accepted_at IS NOT NULL)::text FROM identity.invites WHERE id = $1', [inviteId])),
    effectAfter: 'true',
    before: [invitee],
    after: [invitee],
  });
});


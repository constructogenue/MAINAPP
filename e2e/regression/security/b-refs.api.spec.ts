import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { idemKey, todayIST } from '../support/ids';
import { PROVISION_WAIT_MS, freshTenant } from '../support/tenants';
import {
  WORLD_MS,
  expectControls,
  expectRefused,
  expectRefusedOrBug,
  freshApprovedPo,
  freshProject,
  freshVendor,
  getWorld,
  idOf,
  probe,
  sha256,
  storeDocument,
  testCtx,
  valOf,
  type Call,
  type Control,
  type Quirk,
  type World,
  holdWorld,
  releaseWorld
} from './_helpers-b';

// The shared world is held for each test, across workers (`holdWorld`): its tenants' rows are what the probes count.
test.beforeEach(async () => {
  await holdWorld(test);
});
test.afterEach(() => {
  releaseWorld();
});

/**
 * T-SEC-223 … 233: an id of A's placed in the body, or in the parent of a
 * path, of a write B makes.
 *
 * Each row pins the status every attack is answered today, exactly (the plan
 * allows 404, or 400/409 from the composite foreign key, which would let a
 * body the API never read pass as "refused"), holds the answer to the answer
 * the same request gets with ids that exist nowhere, checks that no row appears
 * in either tenant, and then makes the same request with B's own ids and
 * demands that it succeeds: a refusal means something only when the body was
 * otherwise acceptable.
 */

let w: World;

test.beforeAll(async () => {
  test.setTimeout(WORLD_MS);
  w = await getWorld();
});

const PO = '/api/v1/purchase-orders';
const P = '/api/v1/projects';
const S = '/api/v1/siteops';

function line(): Record<string, unknown> {
  return { description: 'B line', hsnSac: '6809', quantityWhole: 1, quantityMillionths: 0, unitRate: '100000', gstRate: 1800 };
}

/** A name that has not been used by an earlier run of the controls. */
const fresh = (base: string): string => `${base}-${String(Date.now() % 1_000_000)}`;

async function run(tables: readonly string[], calls: readonly Call[], expected: Readonly<Record<string, number>>, controls: (ctx: ReturnType<typeof testCtx>) => Promise<readonly Control[]>, quirk?: Quirk): Promise<void> {
  const ctx = testCtx();
  const r = await probe(w, ctx, tables, calls);
  if (quirk === undefined) expectRefused(r, expected);
  else await expectRefusedOrBug(r, expected, quirk);
  await expectControls(w, ctx, await controls(ctx));
}

test("T-SEC-223 · Tenant isolation, reference in the body or parent path: POST /purchase-orders with A's vendorId, and with A's projectId", async () => {
  const body = (vendorId: string, projectId: string): Record<string, unknown> => ({ vendorId, projectId, lines: [line()] });
  await run(
    ['procurement.purchase_orders', 'procurement.purchase_order_lines'],
    [
      { label: "A's vendorId", method: 'POST', path: PO, body: body(idOf(w.a, 'vendor'), idOf(w.b, 'project')) },
      { label: "A's projectId", method: 'POST', path: PO, body: body(idOf(w.b, 'vendor'), idOf(w.a, 'project')) },
    ],
    { "A's vendorId": 409, "A's projectId": 409 },
    async () => [{ label: "the same order with B's own vendor and project", method: 'POST', path: PO, body: body(idOf(w.b, 'vendor'), idOf(w.b, 'project')), status: 201 }],
  );
});

test("T-SEC-224 · Tenant isolation, reference in the body or parent path: POST /purchase-orders/from-boq with A's BOQ item ids", async () => {
  const body = (projectId: string, vendorId: string, ids: string[]): Record<string, unknown> => ({ projectId, vendorId, boqItemIds: ids, gstRate: 1800 });
  await run(
    ['procurement.purchase_orders', 'procurement.purchase_order_lines'],
    [
      {
        label: "A's BOQ items under B's project",
        method: 'POST',
        path: `${PO}/from-boq`,
        body: body(idOf(w.b, 'project'), idOf(w.b, 'vendor'), [idOf(w.a, 'boqItem'), idOf(w.a, 'boqItem2')]),
      },
      { label: "A's BOQ items under A's project", method: 'POST', path: `${PO}/from-boq`, body: body(idOf(w.a, 'project'), idOf(w.b, 'vendor'), [idOf(w.a, 'boqItem')]) },
    ],
    { "A's BOQ items under B's project": 409, "A's BOQ items under A's project": 404 },
    async () => [{ label: "the same request with B's own BOQ item under B's own project", method: 'POST', path: `${PO}/from-boq`, body: body(idOf(w.b, 'project'), idOf(w.b, 'vendor'), [idOf(w.b, 'boqItem')]), status: 201 }],
    // a project that is not B's makes `assertProjectOpen` throw ProjectNotFound, which the `/purchase-orders/from-boq` route in services/host/src/api/approvals.ts does not map
    { id: 'CF-RG-39', statuses: { "A's BOQ items under A's project": 500 } },
  );
});

test("T-SEC-225 · Tenant isolation, reference in the body or parent path: POST /purchase-orders/stock/issues and /transfers with A's stock item and location", async () => {
  const issue = (item: string, warehouse: string): Record<string, unknown> => ({ stockItemId: item, warehouse, quantityWhole: 1, quantityMillionths: 0 });
  const transfer = (item: string, from: string, to: string): Record<string, unknown> => ({ stockItemId: item, fromWarehouse: from, toWarehouse: to, quantityWhole: 1, quantityMillionths: 0 });
  await run(
    ['procurement.stock_movements', 'procurement.stock_locations', 'procurement.stock_items'],
    [
      { label: "issue A's item from A's location", method: 'POST', path: `${PO}/stock/issues`, body: issue(idOf(w.a, 'stockItem'), valOf(w.a, 'warehouse')) },
      {
        label: "transfer A's item between A's locations",
        method: 'POST',
        path: `${PO}/stock/transfers`,
        body: transfer(idOf(w.a, 'stockItem'), valOf(w.a, 'warehouse'), valOf(w.a, 'warehouse2')),
      },
    ],
    { "issue A's item from A's location": 404, "transfer A's item between A's locations": 404 },
    async () => [
      { label: "the same issue of B's own item from B's own location", method: 'POST', path: `${PO}/stock/issues`, body: issue(idOf(w.b, 'stockItem'), valOf(w.b, 'warehouse')), status: 204 },
      {
        label: "the same transfer of B's own item between B's own locations",
        method: 'POST',
        path: `${PO}/stock/transfers`,
        body: transfer(idOf(w.b, 'stockItem'), valOf(w.b, 'warehouse'), valOf(w.b, 'warehouse2')),
        status: 201,
      },
    ],
  );
});

test("T-SEC-226 · Tenant isolation, reference in the body or parent path: POST /purchase-orders/retention on A's PO id", async () => {
  await run(
    ['procurement.retention_holdings'],
    [{ label: "retention on A's PO", method: 'POST', path: `${PO}/retention`, body: { purchaseOrderId: idOf(w.a, 'po2'), retentionRateBp: 500 } }],
    { "retention on A's PO": 409 },
    async (ctx) => {
      // an approved order of B's with no retention on it yet
      const po = await freshApprovedPo(w, ctx);
      return [{ label: "the same retention on an approved order of B's", method: 'POST', path: `${PO}/retention`, body: { purchaseOrderId: po, retentionRateBp: 500 }, status: 201, cred: w.b.finance }];
    },
  );
});

test("T-SEC-227 · Tenant isolation, reference in the body or parent path: POST /projects/:A/boq, /change-orders, /drawings, /takeoff", async () => {
  const p = idOf(w.a, 'project');
  const boq = { lines: [{ section: 'B', itemNo: 9, description: 'B plants a line', uom: 'nos', quantityWhole: 1, quantityMillionths: 0, rate: '100' }] };
  const co = (project: string, number: string): Record<string, unknown> => ({ projectId: project, number, title: 'B plants a variation', costImpact: '100' });
  const drawing = (project: string, no: string): Record<string, unknown> => ({ projectId: project, drawingNo: no, title: 'B plants a drawing', revision: 'A' });
  const sheet = (project: string): Record<string, unknown> => ({ projectId: project, title: 'B plants a sheet' });
  await run(
    ['projects.boq_items', 'projects.change_orders', 'projects.gfc_drawings', 'projects.takeoff_sheets'],
    [
      { label: 'POST /projects/:A/boq', method: 'POST', path: `${P}/${p}/boq`, body: boq },
      { label: 'POST /projects/:A/change-orders', method: 'POST', path: `${P}/${p}/change-orders`, body: co(p, 'CO-ISO-B') },
      { label: 'POST /projects/:A/drawings', method: 'POST', path: `${P}/${p}/drawings`, body: drawing(p, 'ISO-B-1') },
      { label: 'POST /projects/:A/takeoff', method: 'POST', path: `${P}/${p}/takeoff`, body: sheet(p) },
    ],
    // every one asks the open-project guard first, which finds no such project (CF-PRJ-09, CF-RG-38); a drawing and a sheet
    // reached the composite foreign key before, and answered 409, which the plan row allows too
    { 'POST /projects/:A/boq': 404, 'POST /projects/:A/change-orders': 404, 'POST /projects/:A/drawings': 404, 'POST /projects/:A/takeoff': 404 },
    async (ctx) => {
      // a project of B's with no BOQ line 9 yet: a line number is taken once per project
      const b = await freshProject(w, ctx);
      return [
        { label: "the same lines under B's own project", method: 'POST', path: `${P}/${b}/boq`, body: boq, status: 201 },
        { label: "the same change order under B's own project", method: 'POST', path: `${P}/${b}/change-orders`, body: co(b, fresh('CO-C')), status: 201 },
        { label: "the same drawing under B's own project", method: 'POST', path: `${P}/${b}/drawings`, body: drawing(b, fresh('ISO-C')), status: 201 },
        { label: "the same sheet under B's own project", method: 'POST', path: `${P}/${b}/takeoff`, body: sheet(b), status: 201 },
      ];
    },
  );
});

test("T-SEC-228 · Tenant isolation, reference in the body or parent path: POST /siteops/* naming A's projectId", async () => {
  const body = {
    report: (project: string): Record<string, unknown> => ({ projectId: project, reportDate: todayIST(), notes: 'B files a report', manpower: [{ floor: 'Level 1', trade: 'Carpentry', headCount: 3 }] }),
    imprest: (project: string): Record<string, unknown> => ({ projectId: project, purpose: 'B asks for cash', amountRequested: '100000' }),
    measurement: (project: string): Record<string, unknown> => ({
      projectId: project,
      description: 'B measures',
      quantityWhole: 1,
      quantityMillionths: 0,
      uom: 'sqm',
      signedByClient: 'B',
      measuredOn: todayIST(),
    }),
    recce: (project: string): Record<string, unknown> => ({ projectId: project, recceOn: todayIST() }),
    issue: (project: string): Record<string, unknown> => ({ projectId: project, title: 'B raises an issue', severity: 'minor' }),
  };
  const p = idOf(w.a, 'project');
  await run(
    ['siteops.daily_reports', 'siteops.daily_manpower', 'siteops.imprest_requests', 'siteops.measurement_records', 'siteops.site_recces', 'siteops.site_issues'],
    [
      { label: 'POST /daily-reports', method: 'POST', path: `${S}/daily-reports`, body: body.report(p) },
      { label: 'POST /imprest', method: 'POST', path: `${S}/imprest`, body: body.imprest(p) },
      { label: 'POST /measurements', method: 'POST', path: `${S}/measurements`, body: body.measurement(p) },
      { label: 'POST /recces', method: 'POST', path: `${S}/recces`, body: body.recce(p) },
      { label: 'POST /issues', method: 'POST', path: `${S}/issues`, body: body.issue(p) },
    ],
    // a measurement and a recce ask the open-project guard first, as imprest and issues do: a project this tenant does not have is a 404 (CF-RG-69)
    { 'POST /daily-reports': 409, 'POST /imprest': 404, 'POST /measurements': 404, 'POST /recces': 404, 'POST /issues': 404 },
    async (ctx) => {
      // a project of B's no earlier run has filed a report on: one report a day each
      const b = await freshProject(w, ctx);
      return [
        { label: "the same report on B's own project", method: 'POST', path: `${S}/daily-reports`, body: body.report(b), status: 201 },
        { label: "the same imprest request on B's own project", method: 'POST', path: `${S}/imprest`, body: body.imprest(b), status: 201 },
        { label: "the same measurement on B's own project", method: 'POST', path: `${S}/measurements`, body: body.measurement(b), status: 201 },
        { label: "the same recce on B's own project", method: 'POST', path: `${S}/recces`, body: body.recce(b), status: 201 },
        { label: "the same issue on B's own project", method: 'POST', path: `${S}/issues`, body: body.issue(b), status: 201 },
      ];
    },
  );
});

test("T-SEC-229 · Tenant isolation, reference in the body or parent path: POST /money/client-invoices for A's projectId", async () => {
  const invoice = (project: string): Record<string, unknown> => ({
    projectId: project,
    invoiceDate: todayIST(),
    expectedOn: todayIST(),
    certifiedOn: null,
    description: "B invoices A's client",
    taxableAmount: '100000',
    placeOfSupply: '29',
    clientGstin: null,
  });
  await run(
    ['finance.client_invoices'],
    [{ label: "invoice on A's project", method: 'POST', path: '/api/v1/money/client-invoices', body: invoice(idOf(w.a, 'project')), key: idemKey('T-SEC-229') }],
    { "invoice on A's project": 404 },
    async () => [
      {
        label: "the same invoice on B's own project",
        method: 'POST',
        path: '/api/v1/money/client-invoices',
        body: invoice(idOf(w.b, 'project')),
        key: idemKey('T-SEC-229-control'),
        status: 201,
        cred: w.b.finance,
      },
    ],
  );
});

test("T-SEC-230 · Tenant isolation, reference in the body or parent path: POST /projects/:B/team with A's principalId", async () => {
  const member = (principalId: string): Record<string, unknown> => ({ principalId, designation: 'Intruder' });
  await run(
    ['projects.project_members'],
    [{ label: "A's principal on B's team", method: 'POST', path: `${P}/${idOf(w.b, 'project')}/team`, body: member(idOf(w.a, 'procPrincipal')) }],
    { "A's principal on B's team": 409 },
    async (ctx) => {
      // a project whose team B's principal is not on yet
      const project = await freshProject(w, ctx);
      return [{ label: "B's own principal on B's team", method: 'POST', path: `${P}/${project}/team`, body: member(idOf(w.b, 'procPrincipal')), status: 201 }];
    },
  );
});

test("T-SEC-231 · Tenant isolation, reference in the body or parent path: client-accounts and vendor-accounts links naming A's ids", async () => {
  const clientLink = `/api/v1/settings/client-accounts/${idOf(w.b, 'clientLogin')}/projects`;
  const vendorLink = `/api/v1/settings/vendor-accounts/${idOf(w.b, 'vendorLoginPrincipal')}/vendors`;
  await run(
    ['identity.principal_links'],
    [
      { label: "POST /client-accounts/:B-client/projects with A's projectId", method: 'POST', path: clientLink, body: { projectId: idOf(w.a, 'project') } },
      { label: "POST /vendor-accounts/:B-vendor-login/vendors with A's vendorId", method: 'POST', path: vendorLink, body: { vendorId: idOf(w.a, 'vendor') } },
    ],
    { "POST /client-accounts/:B-client/projects with A's projectId": 404, "POST /vendor-accounts/:B-vendor-login/vendors with A's vendorId": 404 },
    async (ctx) => {
      // a project and a vendor B's logins are not linked to yet
      const project = await freshProject(w, ctx);
      const vendor = await freshVendor(w, ctx);
      return [
        { label: "the same project link with B's own project", method: 'POST', path: clientLink, body: { projectId: project }, status: 200, cred: w.b.admin },
        { label: "the same vendor link with B's own vendor", method: 'POST', path: vendorLink, body: { vendorId: vendor }, status: 200, cred: w.b.admin },
      ];
    },
  );
});

test("T-SEC-232 · Tenant isolation, reference in the body or parent path: POST /workflow/documents registering an objectKey under A's tenant prefix", async () => {
  const ctx = testCtx();
  const doc = idOf(w.a, 'document');
  const owner = ctx.as(w.a.strong);
  const fetchObject = async (): Promise<string> => {
    const link = expectStatus(await owner.get<{ url: string }>(`/api/v1/workflow/documents/${doc}/download`), 200, "A's own download link");
    const res = await fetch(link.url);
    expect(res.status, "the stored object, read by A's link").toBe(200);
    return sha256(Buffer.from(await res.arrayBuffer()));
  };
  const before = await fetchObject();
  const label = "register A's objectKey as B's document";
  const r = await probe(w, ctx, ['workflow.documents'], [
    {
      label,
      method: 'POST',
      path: '/api/v1/workflow/documents',
      body: { objectKey: valOf(w.a, 'objectKey'), entityType: 'project', entityId: idOf(w.b, 'project'), fileName: 'stolen.pdf', projectId: idOf(w.b, 'project') },
    },
  ]);
  expectRefused(r, { [label]: 409 });
  expect(await fetchObject(), "A's object in storage, hashed before and after").toBe(before);
  // the same registration with an object B uploaded itself: storeDocument asks for the presigned form, posts the file and registers it (201)
  const own = await storeDocument(ctx.as(w.b.strong), 'project', idOf(w.b, 'project'), `${w.markerB} control.pdf`, idOf(w.b, 'project'));
  // keys are `tenants/<tenant id>/documents/<id>` (services/workflow/src/domain/vault.ts objectKey): the attack key was A's prefix, the control B's
  expect(valOf(w.a, 'objectKey').startsWith(`tenants/${w.a.tenant.id}/`), "the attack's key is under A's tenant prefix").toBe(true);
  expect(own.objectKey.startsWith(`tenants/${w.b.tenant.id}/`), "B's own key is under B's tenant prefix").toBe(true);
});

test("T-SEC-233 · Tenant isolation, reference in the body or parent path: POST /projects/leads/:B-lead/merge naming A's lead as the survivor or the absorbed", async ({}, testInfo) => {
  test.setTimeout(test.info().timeout + PROVISION_WAIT_MS);
  await run(
    ['projects.leads', 'projects.lead_merges'],
    [
      { label: "A's lead absorbed into B's", method: 'POST', path: `${P}/leads/${idOf(w.b, 'lead')}/merge`, body: { secondaryId: idOf(w.a, 'lead') } },
      { label: "B's lead absorbed into A's", method: 'POST', path: `${P}/leads/${idOf(w.a, 'lead')}/merge`, body: { secondaryId: idOf(w.b, 'lead') } },
    ],
    { "A's lead absorbed into B's": 404, "B's lead absorbed into A's": 404 },
    async (ctx) => {
      // A merge leaves the absorbed lead at stage "merged", which the contract does not list (CF-CRM-02): the web export of
      // a tenant's leads answers 500 from then on. T-SEC-236 reads B's leads export, so the control runs in a tenant of its
      // own and B never holds a merged lead.
      const tenant = await freshTenant(testInfo, ['admin', 'sales']);
      const sales = ctx.as(tenant.users.sales ?? '');
      const lead = async (n: number): Promise<string> =>
        expectStatus(await sales.post<{ id: string }>(`${P}/leads`, { clientName: `${w.markerB} merge control ${String(n)}`, stage: 'lead', estimatedValue: '10000000', probabilityPct: 10 }), 201, `lead ${String(n)}`).id;
      const survivor = await lead(1);
      const absorbed = await lead(2);
      return [{ label: "the same merge of two leads of a tenant's own", method: 'POST', path: `${P}/leads/${survivor}/merge`, body: { secondaryId: absorbed }, status: 200, cred: tenant.users.sales ?? '' }];
    },
  );
});

import { acceptOrder } from '../support/api';
import { createHash } from 'node:crypto';
import { briefRead, db, orderVersion, sqlFixture, stagesVersion } from '../support/db';
import { ORIGIN, sessionCookie } from '../support/env';
import { csvRecords, isFormulaCell } from '../support/files';
import { isoDate, todayIST } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import { elementHydrated } from '../support/hydration';
import {
  RS,
  ackedBillFor,
  boqLine,
  countWhere,
  exportCsv,
  expect,
  idOf,
  makeLead,
  makePo,
  makeProject,
  makeVendor,
  poLines,
  sharedOwnTenant,
  test,
  uploadDoc,
  uploadObject,
  type Obj,
} from './_helpers-d';
import { pastBoqApproval, pastPaymentChain } from '../support/decisions';

/**
 * T-SEC-503 … 520: integrity of records at the API (closed projects, lead stages, rate contracts, margin, agreements,
 * briefs, reports, rollups, the Tally voucher, documents and storage, the PO PDF date, CSV exports and two screens).
 * Statutory figures are provisional until the CA signs them off; nothing here corrects one.
 */

const DB = '/api/v1/design-build';
const text = async (sql: string, params: readonly unknown[]): Promise<string> => String(await db.value(sql, params));

test('T-SEC-503 · A closed project still accepts site, document, task and takeoff writes', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'in_progress');
  const sheetTitle = d.name('Level 3 plan');
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/takeoff`, { projectId: project.id, title: sheetTitle, floorName: 'Level 3' }, [200, 201], 'take-off sheet');
  const sheetId = await text('SELECT id::text FROM projects.takeoff_sheets WHERE project_id = $1', [project.id]);
  const sheetVersion = Number(await text('SELECT version::text FROM projects.takeoff_sheets WHERE id = $1', [sheetId]));
  const object = await uploadObject(d, 'accountant');
  await d.must('manager', 'POST', `/api/v1/projects/${project.id}/state`, { state: 'closed' }, [200, 201], 'close');
  const writes = {
    'daily report': await d.call<Obj>(d.cred('manager'), 'POST', '/api/v1/siteops/daily-reports', { projectId: project.id, reportDate: todayIST(), notes: d.name('Ceiling grid complete'), manpower: [{ floor: 'Level 3', trade: 'Carpentry', headCount: 12 }] }),
    imprest: await d.call<Obj>(d.cred('site'), 'POST', '/api/v1/siteops/imprest', { projectId: project.id, purpose: d.name('Cash for site expenses'), amountRequested: RS(5_000) }),
    document: await d.call<Obj>(d.cred('accountant'), 'POST', '/api/v1/workflow/documents', { objectKey: object.objectKey, entityType: 'project', entityId: project.id, fileName: object.fileName, projectId: project.id }),
    task: await d.call<Obj>(d.cred('proc'), 'POST', '/api/v1/workflow/tasks', { title: d.name('Collect the samples'), assignedTo: await text('SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2', [d.tenant.id, d.cred('proc')]), priority: 'medium', dueDate: todayIST(), projectId: project.id }),
    measurement: await d.call<Obj>(d.cred('manager'), 'POST', '/api/v1/siteops/measurements', {
      projectId: project.id,
      description: d.name('Ceiling grid, level 3'),
      quantityWhole: 40,
      quantityMillionths: 0,
      uom: 'sqm',
      signedByClient: 'Anita Menon',
      measuredOn: todayIST(),
    }),
    recce: await d.call<Obj>(d.cred('manager'), 'POST', '/api/v1/siteops/recces', { projectId: project.id, recceOn: todayIST() }),
    issue: await d.call<Obj>(d.cred('manager'), 'POST', '/api/v1/siteops/issues', { projectId: project.id, title: d.name('Ceiling access panel loose'), severity: 'minor' }),
    takeoff: await d.call<Obj>(d.cred('proc'), 'PUT', `/api/v1/projects/${project.id}/takeoff/${sheetId}/items`, { items: [{ description: 'False ceiling', uom: 'sqft', quantityWhole: 100, quantityMillionths: 0, wastageBp: 500, costRate: RS(118), clientRate: RS(145) }], expectedVersion: sheetVersion }),
  };
  await bug(['RPT-D-20', 'RPT-DOC-12'], {
    symptom: async () => {
      const accepted: Record<string, number> = { 'daily report': 201, imprest: 201, document: 201, task: 201, measurement: 201, recce: 201, issue: 201, takeoff: 200 };
      for (const [what, res] of Object.entries(writes)) expect(res.status, `${what} is accepted on a closed project: ${res.text.slice(0, 200)}`).toBe(accepted[what]);
    },
    fixed: async () => {
      // the guard's own sentence for a closed project, from every service that raises something on one
      for (const [what, res] of Object.entries(writes)) {
        expect(res.status, `${what}: ${res.text.slice(0, 200)}`).toBe(409);
        expect(res.body).toMatchObject({ code: 'CONFLICT', message: `${project.code} is closed and final: nothing on it can be raised or changed.` });
      }
      // and nothing of any of them was written
      const count = async (table: string): Promise<number> => Number(await text(`SELECT count(*)::int FROM ${table} WHERE project_id = $1`, [project.id]));
      for (const table of ['siteops.daily_reports', 'siteops.imprest_requests', 'siteops.measurement_records', 'siteops.site_recces', 'siteops.site_issues', 'workflow.documents', 'workflow.tasks']) {
        expect(await count(table), `${table} on the closed project`).toBe(0);
      }
      expect(Number(await text('SELECT count(*)::int FROM projects.takeoff_items WHERE sheet_id = $1', [sheetId])), 'takeoff items on the closed project').toBe(0);
    },
  });
});

test('T-SEC-504 · Project moved to handed_over with no handover record and an open critical snag', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'in_progress');
  await d.must('manager', 'POST', `${DB}/handover/projects/${project.id}/items`, { kind: 'snag', description: d.name('Door frame out of plumb'), severity: 'critical', roomLabel: 'Reception' }, [200, 201], 'critical snag');
  const res = await d.call<Obj>(d.cred('manager'), 'POST', `/api/v1/projects/${project.id}/state`, { state: 'handed_over' });
  const state = await text('SELECT state FROM projects.projects WHERE id = $1', [project.id]);
  await bug('RPT-D-22', {
    symptom: async () => {
      expect(res.status, res.text).toBe(200);
      expect(state).toBe('handed_over');
      expect(await countWhere('projects.handover_records', 'project_id', project.id), 'no handover record').toBe('0');
    },
    fixed: async () => {
      expect(res.status, res.text).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT' });
      expect(state).toBe('in_progress');
    },
  });
});

test('T-SEC-505 · Lead stage is free-form: won without a project, converted lead reopened', { tag: ['@bug'] }, async ({ d }) => {
  const patch = (lead: Obj & { id: string; version: number }, stage: string, version: number) =>
    d.call<Obj>(d.cred('sales'), 'PATCH', `/api/v1/projects/leads/${lead.id}`, { clientName: String(lead['clientName']), stage, estimatedValue: RS(2_500_000), probabilityPct: 40, expectedVersion: version });
  const open = await makeLead(d, 'lead');
  const won = await patch(open, 'won', open.version);
  const converted = await makeLead(d, 'negotiation');
  const project = await makeProject(d);
  await d.must('sales', 'POST', `/api/v1/projects/leads/${converted.id}/convert`, { projectId: project.id, expectedVersion: converted.version }, [200, 201], 'convert');
  const reopened = await patch(converted, 'lead', Number(await db.value('SELECT version FROM projects.leads WHERE id = $1', [converted.id])));
  await bug('RPT-D-23', {
    symptom: async () => {
      expect(won.status, won.text).toBe(200);
      expect(await text('SELECT stage FROM projects.leads WHERE id = $1', [open.id]), 'won with no project').toBe('won');
      // RPT-D-23 is the won lead above; the converted lead's refusal is CF-CRM-04's, closed, and has its own sentence.
      // Plan deviation: the plan says the reopen is accepted today. It was refused, by the database (a CHECK on a
      // converted lead's stage), as a generic 400 VALIDATION_FAILED and not as the planned 409 CONFLICT
      expect(reopened.status, reopened.text).toBe(409);
      expect(reopened.body).toMatchObject({ code: 'CONFLICT', message: `This lead became ${String(project.code)} and cannot change stage.` });
      expect(await text('SELECT stage FROM projects.leads WHERE id = $1', [converted.id]), 'the converted lead stays won').toBe('won');
    },
    fixed: async () => {
      expect(won.status, won.text).toBe(409);
      expect(reopened.status, reopened.text).toBe(409);
    },
  });
});

test('T-SEC-506 · Contracted rate bypassed on a BOQ-raised order', { tag: ['@bug'] }, async ({ d }) => {
  const trade = 'MEP';
  await d.call(d.cred('admin'), 'POST', '/api/v1/settings/trade-packages', { code: trade, name: 'MEP works', sortOrder: 10 });
  const vendor = await makeVendor(d);
  const project = await makeProject(d);
  await d.must('proc', 'POST', '/api/v1/purchase-orders/rate-contracts', { vendorId: idOf(vendor), number: d.code('RC', 38), title: 'Annual rates', status: 'active', items: [{ tradeCode: trade, description: 'Conduit', uom: 'm', contractRate: RS(100), validFrom: isoDate(-30), validTo: isoDate(300) }] }, 201, 'contract');
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/boq`, { lines: [{ ...boqLine(1, 'Conduit'), section: 'MEP', rate: RS(150), costRate: RS(150), uom: 'm' }] }, [200, 201], 'BOQ');
  await pastBoqApproval(project.id);
  const ids = (await db.many('SELECT id::text AS id FROM projects.boq_items WHERE project_id = $1', [project.id])).map((r) => String(r['id']));
  const po = await d.must<Obj & { id: string; version: number }>('proc', 'POST', '/api/v1/purchase-orders/from-boq', { projectId: project.id, vendorId: idOf(vendor), boqItemIds: ids, gstRate: 1800, number: d.code('PO', 40) }, 201, 'from BOQ');
  const version = Number(await text('SELECT version FROM procurement.purchase_orders WHERE id = $1', [po.id]));
  await d.must('proc', 'POST', `/api/v1/purchase-orders/${po.id}/submit`, { expectedVersion: version }, [200, 201], 'submit');
  const approved = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/purchase-orders/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) });
  const deviations = await d.call<{ items: Array<{ purchaseOrderId: string; contractedUnitRatePaise?: string }> }>(d.cred('proc'), 'GET', '/api/v1/purchase-orders/rate-deviations?limit=200');
  const flagged = deviations.body.items.filter((i) => i.purchaseOrderId === po.id);
  await bug('RPT-D-24', {
    symptom: async () => {
      expect(approved.status, approved.text).toBe(200);
      expect(flagged, 'no deviation recorded for the order').toEqual([]);
    },
    fixed: async () => {
      expect(flagged.length, 'the order is flagged against the contract').toBe(1);
      expect(flagged[0]?.contractedUnitRatePaise, 'against the contracted rate').toBe(RS(100));
      expect(approved.status, `and its approval is gated: ${approved.text}`).toBe(409);
      expect(approved.body).toMatchObject({ code: 'CONFLICT' });
    },
  });
});

test('T-SEC-507 · Margin at risk compares GST-inclusive commitments with an ex-GST budget', { tag: ['@bug'] }, async ({ d: worker }, testInfo) => {
  const d = await sharedOwnTenant('margin', worker.testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout, { roles: ['director', 'finance'], registered: false });
  const project = await makeProject(d);
  const vendor = await makeVendor(d);
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/boq`, { lines: [{ ...boqLine(1, d.name('Partitions')), quantityWhole: 1000, uom: 'sqft', rate: RS(1000), costRate: RS(1000) }] }, [200, 201], 'BOQ budget Rs 10,00,000');
  await makePo(d, { state: 'approved', vendorId: idOf(vendor), projectId: project.id, lines: [{ description: 'Partitions', hsnSac: '9406', quantityWhole: 1000, quantityMillionths: 0, unitRate: RS(1000), gstRate: 1800 }] });
  const res = await d.call<{ status: string; total?: string; costBudget?: string; committedApproved?: string; items?: Array<{ projectId: string; costBudget: string; committedApproved: string; atRisk: string }> }>(d.cred('director'), 'GET', '/api/v1/today/margin-at-risk');
  expect(res.status, res.text).toBe(200);
  const mine = res.body.items?.find((i) => i.projectId === project.id);
  await bug('RPT-D-25', {
    symptom: async () => {
      expect(mine, 'the project is over budget by the GST').toMatchObject({ costBudget: RS(1_000_000), committedApproved: RS(1_180_000), atRisk: RS(180_000) });
    },
    fixed: async () => {
      // the order's taxable value is what is committed (ex GST, like the budget): this tenant measures this one project, so the totals are its own
      expect(mine, 'a project not over its budget is not listed').toBeUndefined();
      expect(res.body).toMatchObject({ status: 'present', total: '0', costBudget: RS(1_000_000), committedApproved: RS(1_000_000) });
    },
  });
});

test('T-SEC-508 · Agreement stages not totalling 100% print the remainder on the last stage', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  await d.must('proc', 'PUT', `${DB}/agreement/projects/${project.id}`, { engagementType: 'Design and build', contractValuePaise: RS(3_000_000), notes: d.name('Rates held') }, [200, 201], 'agreement');
  await d.must('proc', 'PUT', `${DB}/agreement/projects/${project.id}/stages`, { expectedStagesVersion: await stagesVersion(project.id), stages: [{ name: 'On signing', trigger: 'Signed', shareBp: 3000 }, { name: 'Handover', trigger: 'Handed over', shareBp: 3000 }] }, [200, 201], 'stages 30 + 30');
  const issue = await d.call<Obj>(d.cred('admin'), 'POST', `${DB}/agreement/projects/${project.id}/status`, { status: 'issued' });
  const read = await d.call<{ agreement: { stages: Array<{ shareBp: number; amountPaise: string | null }> } | null }>(d.cred('admin'), 'GET', `${DB}/agreement/projects/${project.id}`);
  const shares = read.body.agreement?.stages.map((s) => s.shareBp);
  const amounts = read.body.agreement?.stages.map((s) => s.amountPaise);
  await bug('RPT-D-26', {
    symptom: async () => {
      expect(issue.status, issue.text).toBe(200);
      // the shares are kept as entered; the AMOUNT of the last stage is the remainder, 70% of the contract
      expect(shares).toEqual([3000, 3000]);
      expect(amounts, 'the second stage is billed 70%').toEqual([RS(900_000), RS(2_100_000)]);
    },
    fixed: async () => {
      if (amounts?.join() !== `${RS(900_000)},${RS(900_000)}`) {
        expect(issue.status, `issue refused below 100%: ${issue.text}`).toBe(409);
        expect(issue.body).toMatchObject({ code: 'CONFLICT' });
      }
    },
  });
});

test('T-SEC-509 · An issued brief is edited in place; client acknowledgement is a staff click', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const first = d.name('Two floors');
  await d.must('designer', 'PUT', `${DB}/brief/projects/${project.id}`, { ...(await briefRead(project.id)), engagementType: 'Design and build', scopeSummary: first }, [200, 201], 'brief');
  const briefId = await text('SELECT id::text FROM projects.client_briefs WHERE project_id = $1', [project.id]);
  await d.must('designer', 'POST', `${DB}/brief/${briefId}/status`, { status: 'issued' }, [200, 201], 'issue');
  const second = d.name('Three floors');
  const edit = await d.call<Obj>(d.cred('designer'), 'PUT', `${DB}/brief/projects/${project.id}`, { ...(await briefRead(project.id)), engagementType: 'Design and build', scopeSummary: second });
  const ack = await d.call<Obj>(d.cred('designer'), 'POST', `${DB}/brief/${briefId}/status`, { status: 'acknowledged' });
  const rows = await db.many('SELECT id::text AS id, scope_summary, acknowledged_by::text AS by FROM projects.client_briefs WHERE project_id = $1', [project.id]);
  const staff = await text('SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2', [d.tenant.id, d.cred('designer')]);
  await bug('RPT-D-27', {
    symptom: async () => {
      expect(edit.status, edit.text).toBe(200);
      expect(rows.map((r) => [r['id'], r['scope_summary']]), 'the same row changed').toEqual([[briefId, second]]);
      expect(ack.status, ack.text).toBe(200);
      expect(rows[0]?.['by'], 'acknowledged by a staff id').toBe(staff);
    },
    fixed: async () => {
      expect(rows.length, 'a new version').toBe(2);
      expect(ack.status, `acknowledgement only from the client portal: ${ack.text}`).toBe(403);
      expect(ack.body).toMatchObject({ code: 'FORBIDDEN' });
    },
  });
});

test('T-SEC-510 · Daily reports are never submitted: the weekly report is zero, the client sees drafts as reported days', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'in_progress');
  // a past week, so the days are all in it: the Monday of last week
  const today = new Date(`${todayIST()}T00:00:00Z`);
  today.setUTCDate(today.getUTCDate() - 7 - ((today.getUTCDay() + 6) % 7));
  const weekStart = today.toISOString().slice(0, 10);
  for (let i = 0; i < 3; i += 1) {
    await d.must('site', 'POST', '/api/v1/siteops/daily-reports', { projectId: project.id, reportDate: isoDate(i, weekStart), notes: d.name('Progress'), manpower: [{ floor: 'Level 3', trade: 'Carpentry', headCount: 4 }] }, 201, 'daily report');
  }
  await d.must('admin', 'POST', `/api/v1/settings/client-accounts/${d.world.clientLoginId}/projects`, { projectId: project.id }, [200, 201, 204], 'link');
  const weekly = await d.call<{ reportedDays: number; personDays: number }>(d.cred('site'), 'GET', `/api/v1/siteops/weekly/${project.id}?weekStart=${weekStart}`);
  const client = await d.call<{ items: Array<{ id: string; reportedDays: number }> }>(d.world.clientLogin, 'GET', '/api/v1/portal/client/projects');
  const days = client.body.items.find((i) => i.id === project.id)?.reportedDays;
  const submitted = await text('SELECT count(*) FILTER (WHERE submitted)::text FROM siteops.daily_reports WHERE project_id = $1', [project.id]);
  await bug('RPT-A-8', {
    symptom: async () => {
      expect(submitted, 'none is submitted').toBe('0');
      expect(weekly.body.reportedDays, 'the weekly report counts none').toBe(0);
      expect(days, 'the client is shown three reported days').toBe(3);
    },
    fixed: async () => {
      // the plan's fix: a submit route, and the weekly report and the client count SUBMITTED days only. These three
      // reports were never submitted, so both read 0
      expect(weekly.body.reportedDays, 'the weekly report counts submitted days only').toBe(0);
      expect(days, 'the client sees submitted days only').toBe(0);
    },
  });
});

test('T-SEC-511 · Project rollup inflow, outflow and TDS are constant zero', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'in_progress');
  const invoice = await d.must<Obj & { id: string }>('finance', 'POST', '/api/v1/money/client-invoices', { projectId: project.id, invoiceDate: todayIST(), expectedOn: isoDate(30), certifiedOn: todayIST(), description: d.name('Running account bill'), taxableAmount: RS(100_000), placeOfSupply: '29', clientGstin: null }, 201, 'invoice');
  await d.must('finance', 'POST', `/api/v1/money/client-invoices/${invoice.id}/receipts`, { receivedOn: todayIST(), amount: RS(50_000), reference: d.code('RTGS', 40) }, 201, 'receipt');
  const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId, projectId: project.id });
  await acceptOrder(d.world.vendorLogin, po.id);
  const bill = await d.must<Obj & { id: string }>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber: d.code('BILL', 30), amountClaimed: RS(100_300), narrative: 'Running bill' }, 201, 'bill');
  await d.must('finance', 'POST', `/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: RS(85_000), gstAmount: RS(15_300), dueOn: isoDate(15) }, [200, 201], 'ack');
  await pastPaymentChain(bill.id);
  await d.must('finance', 'POST', `/api/v1/money/bills/${bill.id}/pay`, { paidOn: todayIST(), reference: d.code('NEFT', 40) }, 201, 'pay');
  const res = await d.call<{ items: Array<Obj> }>(d.cred('director'), 'GET', `/api/v1/rollups/projects?ids=${project.id}`);
  const item = res.body.items.find((i) => i['id'] === project.id);
  expect(item, `the project is in the rollup: ${res.text.slice(0, 300)}`).toBeDefined();
  const figures = ['inflow', 'outflow', 'tds'].map((k) => item?.[k]);
  await bug('RPT-A-9', {
    symptom: async () => {
      // Plan deviation: the plan says they read zero. The contract's rollup answers them ABSENT, not zero ("six figures are
      // absent rather than zero", projectRollupItem): the item has none of the three keys though money moved
      expect(figures, 'inflow, outflow and TDS are absent though money moved').toEqual([undefined, undefined, undefined]);
      expect(Object.keys(item ?? {}), 'and no such key is in the item').not.toEqual(expect.arrayContaining(['inflow']));
    },
    fixed: async () => {
      expect(item?.['inflow']).toBe(RS(50_000));
      expect(item?.['outflow']).toBe(await text('SELECT net_paid::text FROM finance.vendor_payments WHERE bill_id = $1', [bill.id]));
      expect(item?.['tds']).toBe(await text('SELECT tds_amount::text FROM finance.vendor_payments WHERE bill_id = $1', [bill.id]));
    },
  });
});

test('T-SEC-512 · Staged Tally voucher pairs ISDEEMEDPOSITIVE=Yes with a positive amount', { tag: ['@bug'] }, async ({ d }) => {
  const bill = await ackedBillFor(d, d.world.vendorId, 85_000, 15_300);
  await d.must('finance', 'POST', `/api/v1/money/bills/${bill.id}/pay`, { paidOn: todayIST(), reference: d.code('NEFT', 40) }, 201, 'pay');
  // the voucher staged for THIS bill's payment: remote_id is `payment:<payment id>` (payments.ts `stageVoucher`)
  const xml = await text(`SELECT v.xml FROM finance.tally_vouchers v JOIN finance.vendor_payments p ON v.remote_id = 'payment:' || p.id::text WHERE p.bill_id = $1`, [bill.id]);
  const pairs = [...xml.matchAll(/<ISDEEMEDPOSITIVE>(Yes|No)<\/ISDEEMEDPOSITIVE>\s*<AMOUNT>(-?[0-9.]+)<\/AMOUNT>/g)].map((m) => ({ yes: m[1] === 'Yes', amount: m[2] ?? '' }));
  expect(pairs.length, 'the voucher has ledger entries').toBeGreaterThan(0);
  await bug('RPT-D-7', {
    symptom: async () => {
      expect(pairs.some((p) => p.yes && !p.amount.startsWith('-')), 'a Yes entry with a positive amount').toBe(true);
    },
    fixed: async () => {
      expect(pairs.filter((p) => p.yes && !p.amount.startsWith('-')), 'Yes is paired with a negative amount').toEqual([]);
    },
  });
});

test('T-SEC-513 · Registering an existing objectKey with a bad file name destroys the stored bytes', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const doc = await uploadDoc(d, { entityType: 'project', entityId: project.id, projectId: project.id }, 'designer');
  const before = await d.must<{ url: string }>('designer', 'GET', `/api/v1/workflow/documents/${doc.id}/download`, undefined, 200, 'download link');
  const original = await fetch(before.url);
  expect(original.status, 'the document downloads').toBe(200);
  const originalSha = createHash('sha256').update(Buffer.from(await original.arrayBuffer())).digest('hex');
  expect(originalSha, 'and its bytes are the registered ones').toBe(doc['checksum']);
  const res = await d.call<Obj>(d.cred('designer'), 'POST', '/api/v1/workflow/documents', { objectKey: doc.objectKey, entityType: 'project', entityId: project.id, fileName: 'a\nb', projectId: project.id });
  const after = await d.call<{ url: string }>(d.cred('designer'), 'GET', `/api/v1/workflow/documents/${doc.id}/download`);
  const bytes = after.status === 200 ? await fetch(after.body.url) : null;
  await bug('RPT-C-30', {
    symptom: async () => {
      // Plan deviation: the plan says 400; the refusal is a 409 CONFLICT, answered after storage was already touched
      expect(res.status, res.text).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: 'a file name must not contain a line break' });
      expect(bytes?.status, "the document's object is gone from storage").toBe(404);
      expect(await countWhere('workflow.documents', 'id', doc.id), 'the row remains').toBe('1');
    },
    fixed: async () => {
      // refused as already registered, before storage is touched (`registerDocument`, 067e5740)
      expect(res.status, res.text).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: 'That file is already registered.' });
      expect(bytes?.status, 'D downloads intact').toBe(200);
      expect(createHash('sha256').update(Buffer.from(await (bytes as Response).arrayBuffer())).digest('hex'), 'with its own checksum').toBe(originalSha);
    },
  });
});

test('T-SEC-514 · The presigned upload form can replace bytes after registration', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const object = await uploadObject(d, 'designer');
  const doc = await d.must<Obj & { id: string; checksum: string }>('designer', 'POST', '/api/v1/workflow/documents', { objectKey: object.objectKey, entityType: 'project', entityId: project.id, fileName: object.fileName, projectId: project.id }, [200, 201], 'register');
  const form = new FormData();
  for (const [k, v] of Object.entries(object.fields)) form.append(k, v);
  const other = Buffer.from(`%PDF-1.4\n% replaced ${d.testId}\n%%EOF\n`, 'latin1');
  form.append('file', new Blob([new Uint8Array(other)], { type: 'application/pdf' }), object.fileName);
  const replaced = await fetch(object.url, { method: 'POST', body: form });
  const link = await d.must<{ url: string }>('designer', 'GET', `/api/v1/workflow/documents/${doc.id}/download`, undefined, 200, 'download link');
  const stored = Buffer.from(await (await fetch(link.url)).arrayBuffer());
  const sha = createHash('sha256').update(stored).digest('hex');
  await bug('RPT-C-31', {
    symptom: async () => {
      expect(replaced.ok, 'storage accepted the second post').toBe(true);
      expect(stored.toString('latin1'), 'the stored bytes are the replacement').toBe(other.toString('latin1'));
      expect(sha, 'and no longer match the registered checksum').not.toBe(doc.checksum);
    },
    fixed: async () => {
      expect(sha, 'the stored bytes are the registered ones').toBe(doc.checksum);
    },
  });
});

test('T-SEC-515 · A deleted document stays in storage', { tag: ['@bug'] }, async ({ d }) => {
  // Plan deviation: the plan HEADs the object with the compose root credentials. A presigned GET taken before the
  // delete reads the same object without them.
  const project = await makeProject(d);
  const doc = await uploadDoc(d, { entityType: 'project', entityId: project.id, projectId: project.id }, 'accountant');
  const link = await d.must<{ url: string }>('docDeleter', 'GET', `/api/v1/workflow/documents/${doc.id}/download`, undefined, 200, 'download link');
  expect((await fetch(link.url)).status, 'the object is there').toBe(200);
  await d.must('docDeleter', 'DELETE', `/api/v1/workflow/documents/${doc.id}`, undefined, [200, 204], 'delete');
  expect(await countWhere('workflow.documents', 'id', doc.id), 'the row is gone').toBe('0');
  const afterwards = (await fetch(link.url)).status;
  // A document's object is claimed by CF-MNY-04 (Expected: Delete removes the stored object too) and by RPT-E-6, whose
  // other halves (renders, export zips, orphan uploads, a deleted tenant's prefix) are not this test's: it stays only
  // while both are open, as T-DOC-007 holds it.
  // Not testable as planned: the plan also accepts "lifecycle-scheduled", which needs the bucket's lifecycle rules,
  // and those need `minioRead` (the compose root credentials: no new login for the suite). A fix by lifecycle rule
  // would leave the object readable here and need that read added.
  const stays = async (): Promise<void> => {
    if (isOpen('CF-MNY-04') && isOpen('RPT-E-6')) expect(afterwards, 'the object is still in storage').toBe(200);
    else expect([403, 404, 410], 'the object is gone').toContain(afterwards);
  };
  await bug(['CF-MNY-04', 'RPT-E-6'], { symptom: stays, fixed: stays });
});

test('T-SEC-516 · The PO PDF prints the UTC date: a PO created 01:00 IST on 1 April shows 31 March', { tag: ['@bug'] }, async ({ d }, testInfo) => {
  testInfo.setTimeout(testInfo.timeout + 90_000);
  const po = await makePo(d, { state: 'approved' });
  await sqlFixture('no route sets a purchase order\'s creation time: the evening-in-UTC case needs 31 March 19:30 UTC', d.tenant.id, `UPDATE procurement.purchase_orders SET created_at = '2027-03-31T19:30:00Z'::timestamptz WHERE tenant_id = $1::uuid AND id = $2::uuid`, [po.id]);
  await d.must('proc', 'POST', `/api/v1/purchase-orders/${po.id}/document`, undefined, [200, 202], 'render');
  let link: { url?: string; snapshot?: string } = {};
  for (let i = 0; i < 40 && link.url === undefined; i += 1) {
    const res = await d.call<{ render: { state: string } | null; pdf: { url: string } | null; snapshot: { url: string } | null }>(d.cred('proc'), 'GET', `/api/v1/purchase-orders/${po.id}/document`);
    if (res.status === 200 && res.body.pdf?.url !== undefined) link = { url: res.body.pdf.url, ...(res.body.snapshot?.url === undefined ? {} : { snapshot: res.body.snapshot.url }) };
    else if (res.body.render?.state === 'failed') throw new Error(`the render failed: ${res.text.slice(0, 300)}`);
    else await new Promise((r) => setTimeout(r, 2_000));
  }
  expect(link.url, 'the document rendered').toBeDefined();
  // Plan deviation: the plan reads the PDF's text. Typst embeds its fonts subsetted, so no text can be read from the
  // bytes without a PDF engine; the render's snapshot (the JSON the PDF is typeset from, archived beside it) carries the
  // date the page prints, and is what is read. The PDF itself is fetched to show it exists.
  const pdf = Buffer.from(await (await fetch(link.url ?? '')).arrayBuffer());
  expect(pdf.subarray(0, 5).toString('latin1'), 'a PDF').toBe('%PDF-');
  const snapshot = await (await fetch(link.snapshot ?? '')).text();
  await bug('RPT-D-14', {
    symptom: async () => {
      expect(snapshot, 'the document is dated 31 March 2027').toMatch(/2027-03-31|31[ ./-]*(Mar|03)\w*[ ./-]*2027/);
    },
    fixed: async () => {
      expect(snapshot, 'the document is dated 1 April 2027').toMatch(/2027-04-01|(^|\D)1[ ./-]*(Apr|04)\w*[ ./-]*2027/);
    },
  });
});

test('T-SEC-517 · Documents export writes the folder name raw: a formula runs in the spreadsheet', { tag: ['@bug'] }, async ({ d }) => {
  const folder = '=HYPERLINK("http://evil.example","x")';
  const project = await makeProject(d);
  // as a login that sees every project: a scoped one is refused a folder nothing can place on a project (`authorize.ts`)
  const object = await uploadObject(d, 'accountant');
  // a typed folder is refused at registration now (CF-MNY-09): the folder must be a kind the vault files on and the record one there is
  const registered = await d.call(d.cred('accountant'), 'POST', '/api/v1/workflow/documents', { objectKey: object.objectKey, entityType: folder, entityId: project.id, projectId: project.id, fileName: object.fileName });
  const stored = await db.value<string>(`SELECT count(*)::text FROM workflow.documents WHERE tenant_id = $1 AND file_name = $2`, [d.tenant.id, object.fileName]);
  const csv = await exportCsv('documents', d.cred('finance'), `?q=${encodeURIComponent(object.fileName)}`);
  expect(csv.status, csv.text.slice(0, 200)).toBe(200);
  const rows = csvRecords(csv.text).records.filter((r) => (r['File'] ?? '').includes(object.fileName));
  await bug('RPT-C-32', {
    // the symptom can only be made while a folder can be typed through the API: the registration then holds the formula
    symptom: async () => {
      expect([200, 201], `register under the folder: ${registered.text.slice(0, 200)}`).toContain(registered.status);
      expect(rows.length, 'the file is in the export').toBe(1);
      const cell = rows[0]?.['Folder'] ?? '';
      expect(cell, 'the raw formula').toBe(folder);
      expect(isFormulaCell(cell)).toBe(true);
    },
    fixed: async () => {
      expect(registered.status, registered.text.slice(0, 200)).toBe(409);
      expect(registered.body).toMatchObject({ code: 'CONFLICT', message: 'A file is attached to a record: choose what it is attached to, and which one, from the lists.' });
      expect(stored, 'nothing is stored').toBe('0');
      expect(rows, 'the export has no such folder').toEqual([]);
      expect(csv.text, 'the formula is nowhere in the export').not.toContain(folder);
    },
  });
});

test('T-SEC-518 · Exports from a project screen ignore the project', { tag: ['@bug'] }, async ({ d }) => {
  const p = await makeProject(d);
  const q = await makeProject(d);
  const vendorPo = async (projectId: string) => {
    const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId, projectId });
    await acceptOrder(d.world.vendorLogin, po.id);
    const billNumber = d.code('BILL', 30);
    await d.must(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber, amountClaimed: RS(100_300), narrative: 'Running bill' }, 201, 'bill');
    return billNumber;
  };
  const billP = await vendorPo(p.id);
  const billQ = await vendorPo(q.id);
  // Plan deviation: the plan clicks Export on Project P > Bills. The click is not driven: the export is called directly with
  // the project as the API names it (`projectId`, which the export reads when the screen's own `project` is absent; T-RPT-031
  // drives the screen's link), as finance, `view=all` because the default view hides submitted bills.
  const csv = await exportCsv('bills', d.cred('finance'), `?view=all&projectId=${p.id}`);
  expect(csv.status, csv.text.slice(0, 200)).toBe(200);
  const numbers = csvRecords(csv.text).records.map((r) => r['Bill']);
  await bug(['RPT-F-11', 'CF-MNY-05'], {
    symptom: async () => {
      expect(numbers, "P's and Q's bills").toEqual(expect.arrayContaining([billP, billQ]));
    },
    fixed: async () => {
      expect(numbers).toContain(billP);
      expect(numbers).not.toContain(billQ);
    },
  });
});

test('T-SEC-519 · Vendor portal prints an 18% GST rate as 1800%', { tag: ['@bug'] }, async ({ d, asUser }) => {
  const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId, lines: poLines() });
  expect(await text('SELECT gst_rate_bp::text FROM procurement.purchase_order_lines WHERE purchase_order_id = $1', [po.id]), 'the line holds 1800 basis points').toBe('1800');
  const page = await asUser(d.world.vendorLogin, 'vendor-portal');
  await page.goto(`${ORIGIN['vendor-portal']}/?lines=${po.id}`);
  const cell = page.locator('table.tbl td.num').last();
  await expect(cell).toBeVisible();
  await elementHydrated(page.locator('header.p-head'));
  const shown = (await cell.innerText()).trim();
  await page.reload();
  const again = (await page.locator('table.tbl td.num').last().innerText()).trim();
  await bug('RPT-F-10', {
    symptom: async () => {
      expect(shown).toBe('1800%');
      expect(again).toBe('1800%');
    },
    fixed: async () => {
      expect(shown).toBe('18%');
      expect(again).toBe('18%');
    },
  });
});

test('T-SEC-520 · A refused revoke looks like success', { tag: ['@bug'] }, async ({ d, browser }) => {
  const vendor = await makeVendor(d);
  const principal = d.world.linkLoginId;
  await d.must('admin', 'POST', `/api/v1/settings/vendor-accounts/${principal}/vendors`, { vendorId: idOf(vendor) }, [200, 201, 204], 'link');
  const context = await browser.newContext({ baseURL: ORIGIN.web, timezoneId: 'Asia/Kolkata', locale: 'en-IN' });
  await context.addCookies([await sessionCookie('web', d.cred('admin'))]);
  try {
    const a = await context.newPage();
    const b = await context.newPage();
    for (const page of [a, b]) {
      await page.goto('/settings/vendor-access');
      await expect(page.getByRole('button', { name: new RegExp(`Revoke ${vendor.name}`) })).toBeVisible();
      await elementHydrated(page.locator('header.topbar'));
    }
    await a.getByRole('button', { name: new RegExp(`Revoke ${vendor.name}`) }).click();
    await expect(a.getByRole('button', { name: new RegExp(`Revoke ${vendor.name}`) })).toHaveCount(0);
    const noticeText = /already (been )?revoked|no longer|not found/i;
    const noticesBefore = await b.getByText(noticeText).count();
    const answered = b.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/vendor-access');
    await b.getByRole('button', { name: new RegExp(`Revoke ${vendor.name}`) }).click();
    const response = await answered;
    await b.waitForLoadState('networkidle');
    const notice = (await b.getByText(noticeText).count()) - noticesBefore;
    // the API's own answer to the same revoke, a second time: the link is already gone
    const direct = await d.call<Obj>(d.cred('admin'), 'DELETE', `/api/v1/settings/vendor-accounts/${principal}/vendors/${idOf(vendor)}`);
    const links = await countWhere('identity.principal_links', 'subject_id', idOf(vendor));
    await bug('RPT-F-1', {
      symptom: async () => {
        // Plan deviation: the plan says the API answered 404 to tab B. A second revoke is answered 200 {ok: true}: the
        // API treats it as done, so nothing tells the person anything either
        expect(direct.status, `the API answers the second revoke: ${direct.text}`).toBe(200);
        expect(direct.body).toEqual({ ok: true });
        expect(response.status(), 'the server action answered 200 all the same').toBe(200);
        expect(notice, 'tab B says nothing about the revoke having already happened').toBe(0);
        expect(links, 'the link was removed once').toBe('0');
      },
      fixed: async () => {
        await expect(b.getByText(/already (been )?revoked/i)).toBeVisible();
        expect(links).toBe('0');
      },
    });
  } finally {
    await context.close();
  }
});


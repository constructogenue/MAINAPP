import { acceptOrder } from '../support/api';
import { orderVersion, vendorVersion } from '../support/db';
import { gstin, pan, todayIST } from '../support/ids';
import {
  RS,
  authz,
  clientLogin,
  colsHash,
  countWhere,
  expect,
  expectDeciderCanDecide,
  expectRow,
  idOf,
  makeContract,
  makePo,
  makeProject,
  makeStockItem,
  makeSubmittedBill,
  makeVendor,
  markerCount,
  poChainRoles,
  poDecider,
  poLines,
  receiveStock,
  approvedLine,
  rowHash,
  row,
  uploadDoc,
  worldVendor,
  versionOf,
  type Obj,
  type Sec,
  principalIdOf,
} from './_helpers-a';
import { pastReview } from '../support/decisions';
import { pastBoqApproval } from '../support/decisions';

/**
 * T-SEC-001 … T-SEC-029: authorization on the portal and purchase-order routes
 * (plan 70, section (a)). One row, one route: the allowed role changes the
 * named table; each refused role gets 403 FORBIDDEN and the table is
 * untouched — or, while RPT-B-1 is open, gets the 2xx and changes it.
 * The engine is `authz()` in `_helpers-a.ts`.
 */

// 001 -------------------------------------------------------------------------
row('T-SEC-001', 'POST /portal/vendor/orders/:orderId/acceptance', { fixture: 'sec', audited: false, late: false }, async (sec: Sec) => {
  await authz(sec, {
    refused: ['zero', 'admin', ['client login', async () => clientLogin(sec, idOf(await makeProject(sec)))]],
    prepare: async () => {
      const vendor = await worldVendor(sec);
      const po = await makePo(sec, { state: 'approved', vendorId: vendor.id });
      return {
        method: 'POST',
        status: 201,
        refusal: 'This portal is for vendor accounts.',
        path: `/api/v1/portal/vendor/orders/${po.id}/acceptance`,
        body: { decision: 'accepted', remarks: 'Accepted, delivery in 10 days' },
        as: vendor.login,
        watch: () => countWhere(sec, 'procurement.purchase_order_acceptances', 'purchase_order_id', po.id),
        after: '1',
      };
    },
  });
});

// 002 -------------------------------------------------------------------------
row('T-SEC-002', 'POST /portal/vendor/bills', { fixture: 'sec', audited: false, late: false }, async (sec: Sec) => {
  await authz(sec, {
    refused: ['zero', 'admin', ['client login', async () => clientLogin(sec, idOf(await makeProject(sec)))]],
    prepare: async () => {
      const vendor = await worldVendor(sec);
      const po = await makePo(sec, { state: 'approved', vendorId: vendor.id });
      await acceptOrder(vendor.login, po.id);
      const billNumber = sec.code('VB', 30);
      return {
        method: 'POST',
        status: 201,
        refusal: 'This portal is for vendor accounts.',
        path: '/api/v1/portal/vendor/bills',
        body: { purchaseOrderId: po.id, billNumber, amountClaimed: RS(100_300), narrative: 'Running bill 1' },
        as: vendor.login,
        watch: () => markerCount('procurement.vendor_bills', sec.tenant.id, billNumber),
        after: '1',
      };
    },
  });
});

// 003 -------------------------------------------------------------------------
// The plan has bug:CF-PTL-01: the allowed call answers 500 today (the decided change order carries a BigInt
// the portal route cannot serialise, and the decision rolls back), asserted through bug('CF-PTL-01'); once
// fixed it must answer 200 and the row must read approved, decided by the signatory. The refusals are asserted as planned.
row('T-SEC-003', 'POST /portal/client/projects/:projectId/variations/:changeOrderId/decide', { fixture: 'sec', audited: false, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowedBugs: ['CF-PTL-01'],
    refused: ['zero', 'admin', ['vendor login', async () => (await worldVendor(sec)).login]],
    prepare: async () => {
      const project = await makeProject(sec);
      const co = await sec.must<Obj & { id: string; version: number }>(
        'admin',
        'POST',
        `/api/v1/projects/${project.id}/change-orders`,
        { projectId: project.id, number: sec.code('CO', 30), title: 'Additional scope, partitions', costImpact: RS(120_000) },
        201,
        'raise change order',
      );
      const sent = await sec.must<Obj>('admin', 'POST', `/api/v1/projects/${project.id}/change-orders/${co.id}/submit`, { expectedVersion: co.version }, [200, 201], 'submit change order');
      await pastReview(co.id);
      return {
        method: 'POST',
        status: 200,
        refusal: 'This portal is for client accounts.',
        path: `/api/v1/portal/client/projects/${project.id}/variations/${co.id}/decide`,
        body: { decision: 'approve', signedBy: 'Client project manager', expectedVersion: versionOf(sent) },
        as: await clientLogin(sec, project.id),
        watch: () => rowHash('projects.change_orders', co.id),
        // `signed_by` is the signatory as typed, and `decided_by` who recorded it (RPT-C-28)
        verify: () => expectRow('projects.change_orders', co.id, { state: 'client_approved', signed_by: 'Client project manager' }, 'the change order the client decided'),
      };
    },
  });
});

// 004 -------------------------------------------------------------------------
row('T-SEC-004', 'POST /purchase-orders/price', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const vendor = await makeVendor(sec);
      return {
        method: 'POST',
        status: 200,
        path: '/api/v1/purchase-orders/price',
        body: { vendorId: idOf(vendor), lines: poLines() },
        // the route writes nothing: the answer carries the computed totals
        // 100 sheets at 850 = 85,000 before GST; 18% = 15,300; 100,300 all told
        check: (res) => {
          expect(res.body).toEqual({ taxable: RS(85_000), gst: RS(15_300), gross: RS(100_300) });
        },
      };
    },
  });
});

// 005 -------------------------------------------------------------------------
row('T-SEC-005', 'POST /purchase-orders', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'accountant'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const vendor = await makeVendor(sec);
      const project = await makeProject(sec);
      const number = sec.code('PO', 40);
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/purchase-orders',
        body: { number, vendorId: idOf(vendor), projectId: idOf(project), lines: poLines() },
        watch: () => markerCount('procurement.purchase_orders', sec.tenant.id, number),
        after: '1',
      };
    },
  });
});

// 006 -------------------------------------------------------------------------
row('T-SEC-006', 'PATCH /purchase-orders/:id', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'accountant'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const po = await makePo(sec);
      return {
        method: 'PATCH',
        status: 200,
        path: `/api/v1/purchase-orders/${po.id}`,
        body: { number: po.number, vendorId: po.vendorId, lines: [{ ...poLines()[0], quantityWhole: 200 }], expectedVersion: po.version },
        watch: () => colsHash('procurement.purchase_orders', po.id, ['version', 'taxable', 'gst', 'gross']),
        // 200 sheets at 850 = 170,000; 18% = 30,600; 200,600 all told
        verify: () => expectRow('procurement.purchase_orders', po.id, { taxable: RS(170_000), gst: RS(30_600), gross: RS(200_600), version: String(po.version + 1) }, 'the order'),
      };
    },
  });
});

// 007 -------------------------------------------------------------------------
row('T-SEC-007', 'PATCH /purchase-orders/:id/number', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'accountant'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const po = await makePo(sec);
      const number = sec.code('PON', 40);
      return {
        method: 'PATCH',
        status: 200,
        path: `/api/v1/purchase-orders/${po.id}/number`,
        body: { number, expectedVersion: po.version },
        watch: () => colsHash('procurement.purchase_orders', po.id, ['number', 'version']),
        verify: () => expectRow('procurement.purchase_orders', po.id, { number }, 'the order'),
      };
    },
  });
});

// 008 -------------------------------------------------------------------------
row('T-SEC-008', 'POST /purchase-orders/rate-contracts', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const vendor = await makeVendor(sec);
      const number = sec.code('RC', 38);
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/purchase-orders/rate-contracts',
        body: { vendorId: idOf(vendor), number, title: 'Annual rates, partitions', status: 'draft' },
        watch: () => markerCount('procurement.rate_contracts', sec.tenant.id, number),
        after: '1',
      };
    },
  });
});

// 009 -------------------------------------------------------------------------
row('T-SEC-009', 'PUT /purchase-orders/rate-contracts/:contractId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const rc = await makeContract(sec);
      return {
        method: 'PUT',
        status: 200,
        path: `/api/v1/purchase-orders/rate-contracts/${rc.id}`,
        body: { number: rc.number, title: 'Annual rates, partitions (revised)', status: 'active' },
        watch: () => rowHash('procurement.rate_contracts', rc.id),
        verify: () => expectRow('procurement.rate_contracts', rc.id, { title: 'Annual rates, partitions (revised)', status: 'active' }, 'the rate contract'),
      };
    },
  });
});

// 010 -------------------------------------------------------------------------
row('T-SEC-010', 'DELETE /purchase-orders/rate-contracts/:contractId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const rc = await makeContract(sec);
      return { method: 'DELETE', status: 204, path: `/api/v1/purchase-orders/rate-contracts/${rc.id}`, watch: () => rowHash('procurement.rate_contracts', rc.id), after: 'absent' };
    },
  });
});

// 011 -------------------------------------------------------------------------
row('T-SEC-011', 'POST /purchase-orders/vendors', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const code = sec.code('VEN', 32);
      const seed = sec.name('vendor');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/purchase-orders/vendors',
        body: { name: seed, code, gstin: gstin(seed), pan: pan(seed) },
        watch: () => markerCount('procurement.vendors', sec.tenant.id, code),
        after: '1',
      };
    },
  });
});

// 012 -------------------------------------------------------------------------
row('T-SEC-012', 'PATCH /purchase-orders/vendors/:vendorId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const v = await makeVendor(sec);
      const renamed = `${String(v['name'])} (renamed)`;
      return {
        method: 'PATCH',
        status: 200,
        path: `/api/v1/purchase-orders/vendors/${idOf(v)}`,
        body: { name: renamed, code: String(v['code']), status: 'active', expectedVersion: versionOf(v) },
        watch: () => rowHash('procurement.vendors', idOf(v)),
        verify: () => expectRow('procurement.vendors', idOf(v), { name: renamed, code: String(v['code']) }, 'the vendor'),
      };
    },
  });
});

// 013 -------------------------------------------------------------------------
row('T-SEC-013', 'PUT /purchase-orders/vendors/:vendorId/tds-profile', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'accountant',
    refused: ['zero', 'proc'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const v = await makeVendor(sec);
      return {
        method: 'PUT',
        status: 200,
        path: `/api/v1/purchase-orders/vendors/${idOf(v)}/tds-profile`,
        body: { expectedVersion: await vendorVersion(idOf(v)), tdsSection: '194C', tdsPayeeClass: null, panInoperative: true, constitution: 'company' },
        watch: () => colsHash('procurement.vendors', idOf(v), ['tds_section', 'tds_payee_class', 'pan_inoperative', 'constitution']),
        verify: () => expectRow('procurement.vendors', idOf(v), { tds_section: '194C', pan_inoperative: 'true', constitution: 'company' }, 'the vendor'),
      };
    },
  });
});

// 014 -------------------------------------------------------------------------
row('T-SEC-014', 'DELETE /purchase-orders/vendors/:vendorId', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const v = await makeVendor(sec);
      return { method: 'DELETE', status: 204, path: `/api/v1/purchase-orders/vendors/${idOf(v)}`, watch: () => rowHash('procurement.vendors', idOf(v)), after: 'absent' };
    },
  });
});

// 015 -------------------------------------------------------------------------
row('T-SEC-015', 'POST /purchase-orders/vendors/:vendorId/transporter-declarations', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'accountant',
    refused: ['zero', 'proc'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const v = await makeVendor(sec);
      await sec.must('accountant', 'PUT', `/api/v1/purchase-orders/vendors/${idOf(v)}/tds-profile`, { expectedVersion: await vendorVersion(idOf(v)), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution: 'individual' }, [200, 201], 'tds profile');
      const evidence = await uploadDoc(sec, { entityType: 'vendor', entityId: idOf(v) });
      return {
        method: 'POST',
        status: 201,
        path: `/api/v1/purchase-orders/vendors/${idOf(v)}/transporter-declarations`,
        body: { financialYear: '2026-27', declaredOn: todayIST(), goodsCarriageConfirmed: true, evidenceDocumentId: evidence.id },
        watch: () => countWhere(sec, 'procurement.transporter_declarations', 'vendor_id', idOf(v)),
        after: '1',
      };
    },
  });
});

// 016 -------------------------------------------------------------------------
// The plan has bug:CF-RG-04. The symptom is the old accepted write (the refused roles got 201 and a location was
// registered); CF-RG-04 is fixed (app.ts:321 mounts requireAction('manage_settings')) and not in OPEN_BUGS, so the
// fixed branch runs: 403 in the guard's words, the table untouched.
row('T-SEC-016', 'POST /purchase-orders/stock/locations', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    // site: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'site'],
    bugs: ['CF-RG-04'],
    prepare: async () => {
      const name = sec.name('Site store');
      return {
        method: 'POST',
        status: 201,
        refusal: 'You cannot register a stock location.',
        path: '/api/v1/purchase-orders/stock/locations',
        body: { name, kind: 'store' },
        watch: () => markerCount('procurement.stock_locations', sec.tenant.id, name),
        after: '1',
      };
    },
  });
});

// 017 -------------------------------------------------------------------------
// As 016: bug:CF-RG-04, fixed (app.ts:322); the symptom is the old accepted write, the fixed branch runs.
row('T-SEC-017', 'POST /purchase-orders/stock/locations/:locationId/retire', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'admin',
    // site: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'site'],
    bugs: ['CF-RG-04'],
    prepare: async () => {
      const made = await sec.must<Obj & { id: string }>('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: sec.name('Site store'), kind: 'store' }, [200, 201], 'register location');
      return { method: 'POST', status: 204, refusal: 'You cannot retire a stock location.', path: `/api/v1/purchase-orders/stock/locations/${made.id}/retire`, watch: () => colsHash('procurement.stock_locations', made.id, ['retired_at']) };
    },
  });
});

// 018 -------------------------------------------------------------------------
row('T-SEC-018', 'POST /purchase-orders/stock/items', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const name = sec.name('Gypsum board 12.5 mm');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/purchase-orders/stock/items',
        body: { name, uom: 'sheet', category: 'Materials', reorderWhole: 20 },
        watch: () => markerCount('procurement.stock_items', sec.tenant.id, name),
        after: '1',
      };
    },
  });
});

// 019 -------------------------------------------------------------------------
row('T-SEC-019', 'POST /purchase-orders/stock/receipts', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const item = await makeStockItem(sec);
      const reference = sec.code('GRN', 30);
      const purchaseOrderLineId = await approvedLine(sec, 40, RS(450));
      // stock lands only in a store somebody registered (CF-PO-16)
      await sec.must('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: 'Central store' }, [201, 409], 'register the store');
      return {
        method: 'POST',
        status: 204,
        path: '/api/v1/purchase-orders/stock/receipts',
        body: { stockItemId: item.id, warehouse: 'Central store', quantityWhole: 40, quantityMillionths: 0, reference, purchaseOrderLineId },
        watch: () => markerCount('procurement.stock_movements', sec.tenant.id, reference),
        after: '1',
      };
    },
  });
});

// 020 -------------------------------------------------------------------------
row('T-SEC-020', 'POST /purchase-orders/stock/receipts/:movementId/check-in', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const item = await makeStockItem(sec);
      const movement = await receiveStock(sec, item.id, false);
      const movementId = movement;
      return { method: 'POST', status: 204, path: `/api/v1/purchase-orders/stock/receipts/${movementId}/check-in`, watch: () => colsHash('procurement.stock_movements', movementId, ['checked_in_at', 'checked_in_by']) };
    },
  });
});

// 021 -------------------------------------------------------------------------
row('T-SEC-021', 'POST /purchase-orders/stock/issues', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const item = await makeStockItem(sec);
      await receiveStock(sec, item.id, true);
      const reference = sec.code('ISS', 30);
      return {
        method: 'POST',
        status: 204,
        path: '/api/v1/purchase-orders/stock/issues',
        body: { stockItemId: item.id, warehouse: 'Central store', quantityWhole: 5, quantityMillionths: 0, reference },
        watch: () => markerCount('procurement.stock_movements', sec.tenant.id, reference),
        after: '1',
      };
    },
  });
});

// 022 -------------------------------------------------------------------------
row('T-SEC-022', 'POST /purchase-orders/stock/transfers', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'narrow'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const item = await makeStockItem(sec);
      await receiveStock(sec, item.id, true);
      const reference = sec.code('TRF', 30);
      // stock lands only in a store somebody registered (CF-PO-16)
      await sec.must('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: 'Site store' }, [201, 409], 'register the store');
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/purchase-orders/stock/transfers',
        body: { stockItemId: item.id, fromWarehouse: 'Central store', toWarehouse: 'Site store', quantityWhole: 5, quantityMillionths: 0, reference },
        // a transfer writes an out and an in movement, both carrying the reference
        watch: () => markerCount('procurement.stock_movements', sec.tenant.id, reference),
        after: '2',
      };
    },
  });
});

// 023 -------------------------------------------------------------------------
row('T-SEC-023', 'POST /purchase-orders/bills/:billId/acknowledge', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    // accounts payable: `approve_payment` (Decisions for the owner, cluster 1; the money suites use finance)
    allowed: 'finance',
    refused: ['zero', 'proc'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const bill = await makeSubmittedBill(sec);
      return {
        method: 'POST',
        status: 200,
        path: `/api/v1/purchase-orders/bills/${bill.id}/acknowledge`,
        body: { taxableAmount: RS(85_000), gstAmount: RS(15_300), dueOn: todayIST() },
        watch: () => colsHash('procurement.vendor_bills', bill.id, ['state', 'taxable_amount', 'gst_amount']),
        verify: () => expectRow('procurement.vendor_bills', bill.id, { state: 'acknowledged', taxable_amount: RS(85_000), gst_amount: RS(15_300), due_on: todayIST() }, 'the bill'),
      };
    },
  });
});

// 024 -------------------------------------------------------------------------
row('T-SEC-024', 'POST /purchase-orders/retention', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    // accounts payable: `approve_payment` (Decisions for the owner, cluster 1; the money suites use finance)
    allowed: 'finance',
    refused: ['zero', 'proc'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const po = await makePo(sec, { state: 'approved' });
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/purchase-orders/retention',
        body: { purchaseOrderId: po.id, retentionRateBp: 1000 },
        watch: () => countWhere(sec, 'procurement.retention_holdings', 'purchase_order_id', po.id),
        after: '1',
      };
    },
  });
});

// 025 -------------------------------------------------------------------------
row('T-SEC-025', 'POST /purchase-orders/:id/document', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'sales'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const po = await makePo(sec, { state: 'approved' });
      return { method: 'POST', status: 202, path: `/api/v1/purchase-orders/${po.id}/document`, watch: () => countWhere(sec, 'jobs.document_renders', 'entity_id', po.id) };
    },
  });
});

// 026 -------------------------------------------------------------------------
row('T-SEC-026', 'POST /purchase-orders/:id/submit', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'accountant'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const po = await makePo(sec);
      return { method: 'POST', status: 200, path: `/api/v1/purchase-orders/${po.id}/submit`, body: { expectedVersion: po.version }, watch: () => colsHash('procurement.purchase_orders', po.id, ['state', 'version']), verify: () => expectRow('procurement.purchase_orders', po.id, { state: 'pending_approval', version: String(po.version + 1) }, 'the order') };
    },
  });
});

async function decisionState(sec: Sec, poId: string): Promise<string> {
  return `${await countWhere(sec, 'workflow.approval_history', 'entity_id', poId)}|${await colsHash('procurement.purchase_orders', poId, ['state', 'approval_stage', 'approval_round', 'version'])}`;
}

// 027 -------------------------------------------------------------------------
row('T-SEC-027', 'POST /purchase-orders/:id/approve', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  // CF-RG-101: the allowed caller is the role the chain's stage names (`poDecider`): finance while the entry is open,
  // whichever role the chain names once it is closed; procurement stays a refused caller unless the chain names it
  const stageRole = (await poChainRoles(sec))[0];
  await authz(sec, {
    refused: (['zero', 'proc'] as const).filter((r) => r !== stageRole),
    prepare: async (phase) => {
      // raised and submitted by the project manager, so that procurement is refused for its ROLE (self-approval is checked before entitlement, services/workflow/src/domain/approval.ts:243-244)
      const project = await makeProject(sec);
      const po = await makePo(sec, { state: 'pending', as: 'manager', projectId: idOf(project) });
      // the login with no role on this project's team, so what refuses it is the chain and not the project scope (ADR-0018)
      await sec.must('admin', 'POST', `/api/v1/projects/${idOf(project)}/team`, { principalId: await principalIdOf(sec, 'zero') }, [200, 201], 'put zero on the team');
      const attempt = { method: 'POST', status: 200, refusal: 'approval refused: not-entitled', path: `/api/v1/purchase-orders/${po.id}/approve`, body: { expectedVersion: await orderVersion(po.id) }, watch: () => decisionState(sec, po.id) } as const;
      if (phase === 'refused') return attempt;
      expectDeciderCanDecide();
      return { ...attempt, as: sec.cred(await poDecider(sec)) };
    },
  });
});

// 028 -------------------------------------------------------------------------
row('T-SEC-028', 'POST /purchase-orders/:id/decline', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  // CF-RG-101: the allowed caller is the role the chain's stage names, as at 027
  const stageRole = (await poChainRoles(sec))[0];
  await authz(sec, {
    refused: (['zero', 'proc'] as const).filter((r) => r !== stageRole),
    prepare: async (phase) => {
      // raised by the project manager for the reason given at 027
      const project = await makeProject(sec);
      const po = await makePo(sec, { state: 'pending', as: 'manager', projectId: idOf(project) });
      // the login with no role on this project's team, so what refuses it is the chain and not the project scope (ADR-0018)
      await sec.must('admin', 'POST', `/api/v1/projects/${idOf(project)}/team`, { principalId: await principalIdOf(sec, 'zero') }, [200, 201], 'put zero on the team');
      const attempt = { method: 'POST', status: 200, refusal: 'approval refused: not-entitled', path: `/api/v1/purchase-orders/${po.id}/decline`, body: { remarks: 'Rate above the contract', expectedVersion: await orderVersion(po.id) }, watch: () => decisionState(sec, po.id) } as const;
      if (phase === 'refused') return attempt;
      expectDeciderCanDecide();
      return { ...attempt, as: sec.cred(await poDecider(sec)) };
    },
  });
});

// 029 -------------------------------------------------------------------------
row('T-SEC-029', 'POST /purchase-orders/from-boq', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'proc',
    refused: ['zero', 'accountant'],
    bugs: ['RPT-B-1'],
    prepare: async () => {
      const project = await makeProject(sec);
      const vendor = await makeVendor(sec);
      const lines = [1, 2].map((n) => ({ section: 'Ceilings', itemNo: n, description: `False ceiling item ${String(n)}`, uom: 'sqft', quantityWhole: 100 * n, quantityMillionths: 0, rate: RS(120), costRate: RS(90) }));
      const boq = await sec.must<Obj>('proc', 'POST', `/api/v1/projects/${project.id}/boq`, { lines }, [200, 201], 'add BOQ lines');
      await pastBoqApproval(project.id);
      const items = (boq['items'] ?? boq['lines'] ?? boq['created']) as Obj[] | undefined;
      if (items === undefined || items.length !== 2) throw new Error(`BOQ write did not return the 2 lines: ${JSON.stringify(boq).slice(0, 300)}`);
      const number = sec.code('PO', 40);
      return {
        method: 'POST',
        status: 201,
        path: '/api/v1/purchase-orders/from-boq',
        body: { projectId: project.id, vendorId: idOf(vendor), boqItemIds: items.map(idOf), gstRate: 1800, number },
        watch: () => markerCount('procurement.purchase_orders', sec.tenant.id, number),
        after: '1',
      };
    },
  });
});

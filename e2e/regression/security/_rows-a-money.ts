import { db } from '../support/db';
import { gstin, isoDate, todayIST } from '../support/ids';
import {
  RS,
  authz,
  colsHash,
  countWhere,
  expect,
  expectRow,
  makeAcknowledgedBill,
  makeSubmittedBill,
  makeProject,
  markerCount,
  row,
  type Obj,
  type Sec,
} from './_helpers-a';
import { pastPaymentChain } from '../support/decisions';

/**
 * T-SEC-097 … T-SEC-101: the five money writes, which answer to `approve_payment` and the payments or
 * client-billing module (plan 70, section (a)). Every date is today's, in IST, as these rows are about who may write.
 */

// 097 -------------------------------------------------------------------------
row('T-SEC-097', 'POST /money/bills/:billId/pay', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'accountant',
    refused: ['zero', 'proc'],
    prepare: async () => {
      const bill = await makeAcknowledgedBill(sec);
      const reference = sec.code('NEFT', 40);
      return {
        method: 'POST',
        status: 201,
        refusal: 'You cannot pay bills.',
        path: `/api/v1/money/bills/${bill.id}/pay`,
        body: { paidOn: todayIST(), reference },
        verify: async () => {
          const pay = await db.one('SELECT id::text AS id, paid_on::text AS paid_on, reference, bill_id::text AS bill_id FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2', [sec.tenant.id, bill.id]);
          expect({ paid_on: pay['paid_on'], reference: pay['reference'] }).toEqual({ paid_on: todayIST(), reference });
          await expectRow('procurement.vendor_bills', bill.id, { paid_on: todayIST(), payment_id: String(pay['id']) }, 'the bill');
        },
        watch: async () => `${await countWhere(sec, 'finance.vendor_payments', 'bill_id', bill.id)}|${await colsHash('procurement.vendor_bills', bill.id, ['paid_on', 'payment_id', 'state'])}`,
      };
    },
  });
});

// 098 -------------------------------------------------------------------------
row('T-SEC-098', 'POST /money/retention/:holdingId/release', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'accountant',
    refused: ['zero', 'proc'],
    prepare: async () => {
      // retention is withheld when a bill is paid, so: retention on the order, a bill from the vendor, acknowledged, paid
      const bill = await makeSubmittedBill(sec);
      const po = { id: bill.poId };
      await sec.must('finance', 'POST', '/api/v1/purchase-orders/retention', { purchaseOrderId: po.id, retentionRateBp: 1000 }, [200, 201], 'record retention');
      await sec.must('finance', 'POST', `/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: RS(85_000), gstAmount: RS(15_300), dueOn: isoDate(15) }, [200, 201], 'acknowledge the bill');
      await pastPaymentChain(bill.id);
      await sec.must('accountant', 'POST', `/api/v1/money/bills/${bill.id}/pay`, { paidOn: todayIST(), reference: sec.code('NEFT', 40) }, [200, 201], 'pay the bill');
      const holdingId = String(await db.value('SELECT id::text FROM procurement.retention_holdings WHERE purchase_order_id = $1', [po.id]));
      return {
        method: 'POST',
        status: 201,
        refusal: 'You cannot release retention.',
        path: `/api/v1/money/retention/${holdingId}/release`,
        body: { releasedOn: todayIST(), reference: sec.code('NEFT', 40) },
        watch: async () => `${await countWhere(sec, 'finance.vendor_payments', 'purchase_order_id', po.id)}|${await colsHash('procurement.retention_holdings', holdingId, ['stage', 'version'])}`,
      };
    },
  });
});

async function invoiceBody(sec: Sec, projectId: string, description: string): Promise<Obj> {
  return {
    projectId,
    invoiceDate: todayIST(),
    expectedOn: isoDate(30),
    certifiedOn: todayIST(),
    description,
    taxableAmount: RS(100_000),
    placeOfSupply: '29',
    clientGstin: gstin(`${sec.tenant.slug}:client`, '29'),
  };
}

async function issuedInvoice(sec: Sec): Promise<string> {
  const project = await makeProject(sec);
  const description = sec.name('Running account bill 1');
  await sec.must('accountant', 'POST', '/api/v1/money/client-invoices', await invoiceBody(sec, project.id, description), [200, 201], 'raise a tax invoice');
  return String(await db.value('SELECT id::text FROM finance.client_invoices WHERE tenant_id = $1 AND description = $2', [sec.tenant.id, description]));
}

// 099 -------------------------------------------------------------------------
row('T-SEC-099', 'POST /money/client-invoices', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'accountant',
    // site: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'site'],
    prepare: async () => {
      const project = await makeProject(sec);
      const description = sec.name('Running account bill 1');
      return {
        method: 'POST',
        status: 201,
        refusal: 'You cannot raise invoices.',
        path: '/api/v1/money/client-invoices',
        body: await invoiceBody(sec, project.id, description),
        watch: () => markerCount('finance.client_invoices', sec.tenant.id, description),
        after: '1',
      };
    },
  });
});

// 100 -------------------------------------------------------------------------
row('T-SEC-100', 'POST /money/client-invoices/:invoiceId/receipts', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'accountant',
    // site: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'site'],
    prepare: async () => {
      const invoiceId = await issuedInvoice(sec);
      return {
        method: 'POST',
        status: 201,
        refusal: 'You cannot record receipts.',
        path: `/api/v1/money/client-invoices/${invoiceId}/receipts`,
        body: { receivedOn: todayIST(), amount: RS(50_000), reference: sec.code('RTGS', 40) },
        watch: () => countWhere(sec, 'finance.client_receipts', 'invoice_id', invoiceId),
        after: '1',
      };
    },
  });
});

// 101 -------------------------------------------------------------------------
row('T-SEC-101', 'POST /money/client-invoices/:invoiceId/cancel', { fixture: 'sec', audited: true, late: false }, async (sec: Sec) => {
  await authz(sec, {
    allowed: 'accountant',
    // site: holds the route's module without its power (sales no longer holds the module: N-06)
    refused: ['zero', 'site'],
    prepare: async () => {
      const invoiceId = await issuedInvoice(sec);
      return {
        method: 'POST',
        status: 200,
        refusal: 'You cannot cancel invoices.',
        path: `/api/v1/money/client-invoices/${invoiceId}/cancel`,
        body: { reason: 'Raised against the wrong running account' },
        watch: () => colsHash('finance.client_invoices', invoiceId, ['state']),
        verify: () => expectRow('finance.client_invoices', invoiceId, { state: 'cancelled', cancel_reason: 'Raised against the wrong running account' }, 'the invoice'),
      };
    },
  });
});

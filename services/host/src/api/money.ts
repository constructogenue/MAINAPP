import { paymentHeldBecause } from './decisions.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  HTTP_STATUS,
  cancelClientInvoiceInput,
  moneyPeriod,
  payBillInput,
  raiseClientInvoiceInput,
  recordClientReceiptInput,
  releaseRetentionInput,
  paiseInput,
  createPaymentRequestInput,
  decidePaymentRequestInput,
  remitPaymentRequestInput,
  recordProjectInflowInput,
  type ErrorCode,
} from '@cog/contracts';
import { assertBillableOnProject, billablesOfProject, projectForInvoice } from '@cog/projects';
import { ShownRefusal, financialWindow, projectScopeOf, readPage, scopeParam, tenantOf, txOf, requestIdFor } from '@cog/service-kit';
import { loadEntitlements, loadPrincipalRoles } from '@cog/identity';
import {
  BillNotFound,
  BillRefused,
  NumberSeriesError,
  RetentionNotFound,
  RetentionRefused,
  allocateNumber,
  billForPayment,
  getRetentionHolding,
  listRetention,
  markBillPaid,
  markRetentionReleased,
  orderIdsInScope,
  orderIdsOfProject,
  retentionForRelease,
  financialYearStart,
  todayInIndia,
  type RetentionHolding,
} from '@cog/procurement';
import { currentTenantName, getCompanyProfile, getTaxSetup, moduleEnabled } from '@cog/tenancy';
import { siteCashByMonth } from '@cog/siteops';
import {
  PaymentRuleMissing,
  ProvisionalOutputRefused,
  RetentionReleaseRefused,
  StatementPeriodInvalid,
  ClientInvoiceNotFound,
  TaxInvoiceRefused,
  cancelClientInvoice,
  allocateCommercialDocNumber,
  getClientInvoice,
  recordClientDocumentSend,
  listClientInvoices,
  moneyByMonth,
  prepareClientInvoice,
  receivablesAgeing,
  receivablesSummary,
  recordClientInvoice,
  recordClientReceipt,
  challanFor,
  form26QFor,
  gstEstimateFor,
  parseQuarter,
  quarterOf,
  type Quarter,
  findVendorPayment,
  listVendorPayments,
  paymentsSummary,
  prepareBillPayment,
  prepareRetentionRelease,
  recordBillPayment,
  recordRetentionRelease,
  retentionByOrder,
  retentionTotals,
  listPaymentRequests,
  createPaymentRequest,
  decidePaymentRequest,
  remitPaymentRequest,
  postPaymentRequest,
  listProjectInflows,
  recordProjectInflow,
} from '@cog/finance';

/**
 * Money — paying vendors (§5). Composition: the bill and the payee are
 * procurement's, the tax answers tenancy's, the rules and the payment finance's.
 * The host takes a number and hands each service what it needs; it computes
 * nothing.
 *
 * **Order matters here, and the reason is the transaction.** The tenant
 * middleware rolls a request back only when it answers 5xx; a 409 commits what
 * was written before it. So everything that can refuse a payment — a bill not
 * payable, a rule not loaded, the go-live gate — runs before the
 * first write, and the writes run inside one savepoint that is rolled back
 * before any refusal is answered. A refused payment takes no voucher number.
 */

function requestId(c: Context): string {
  return requestIdFor(c);
}

function refuse(c: Context, code: ErrorCode, message: string): Response {
  return c.json({ code, message, requestId: requestId(c) }, HTTP_STATUS[code] as 400);
}

/** A query value refused on its field, as a contract refusal names it. */
function refuseField(c: Context, path: string, reason: string): Response {
  return c.json(
    { code: 'VALIDATION_FAILED' as const, message: 'Some of the submitted values are not valid.', requestId: requestId(c), details: [{ path, reason }] },
    HTTP_STATUS.VALIDATION_FAILED as 400,
  );
}

/** `YYYY-MM-DD` that names a day of the calendar: 2026-02-30 is not one. */
function isCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

async function mayPay(c: Context): Promise<boolean> {
  const tx = txOf(c);
  const roles = await loadPrincipalRoles(tx, tenantOf(c).principal.id);
  const { actions } = await loadEntitlements(tx, roles);
  return actions.includes('approve_payment');
}

async function mayClientBill(c: Context): Promise<boolean> {
  const tx = txOf(c);
  const roles = await loadPrincipalRoles(tx, tenantOf(c).principal.id);
  const { modules } = await loadEntitlements(tx, roles);
  return modules.includes('client_billing');
}

/**
 * The day in India of an instant Postgres wrote as text (`timestamptz::text`: `2026-04-13 18:30:00.123456+00`). Made ISO
 * (`T` between, `+00:00`) before it is read, since a bare space and a two-digit offset are not a form every engine takes.
 */
function indiaDayOfInstant(pgText: string): string {
  const instant = new Date(pgText.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
  if (Number.isNaN(instant.getTime())) throw new Error(`not an instant: ${JSON.stringify(pgText)}`);
  return todayInIndia(instant);
}

/**
 * The dates a numbered money document can carry (RPT-D-5). Its date files it under a financial year, and a year with no
 * bound on it took one mistyped digit to put a voucher in 2099.
 *
 * Not after today: these record what has happened. Not before the last financial year began: a document older than that
 * is a correction for whoever keeps the books, not a form to type it into. The lower bound is provisional, CA-24: it decides
 * which closed periods a document can still enter.
 */
function documentDateRefusal(what: string, date: string): string | null {
  const today = todayInIndia(new Date());
  if (date > today) return `${what} cannot be dated ${date}: that is after today.`;
  const earliest = `${String(financialYearStart(new Date(`${today}T12:00:00+05:30`)) - 1)}-04-01`;
  if (date < earliest) return `${what} cannot be dated ${date}: that is before ${earliest}, when the last financial year began.`;
  return null;
}

/** A holding as the retention list and the single read both answer it: its order's figures across bills and releases. */
function retentionPositionOf(
  h: RetentionHolding,
  figures: { readonly withheld: string; readonly released: string; readonly held: string; readonly hasHeld: boolean } | undefined,
) {
  const stage = h.stage === 'released' ? ('released' as const) : ('held' as const);
  return {
    id: h.id,
    purchaseOrderId: h.purchaseOrderId,
    orderNumber: h.orderNumber,
    vendorId: h.vendorId,
    vendorName: h.vendorName,
    retentionRateBp: h.retentionRateBp,
    stage,
    withheld: figures?.withheld ?? '0',
    released: figures?.released ?? '0',
    held: figures?.held ?? '0',
    canRelease: stage === 'held' && figures !== undefined && figures.hasHeld,
  };
}

export function moneyRoutes(options: { readonly draftStatutoryOutputs: boolean }): Hono {
  const app = new Hono();
  const environment = { draftStatutoryOutputs: options.draftStatutoryOutputs };

  app.get('/money/payments', async (c) => {
    const page = readPage(c);
    if ('error' in page) return refuse(c, 'VALIDATION_FAILED', page.error);
    const vendorId = c.req.query('vendorId');
    if (vendorId !== undefined && !z.uuid().safeParse(vendorId).success) return refuse(c, 'VALIDATION_FAILED', 'vendorId must be a uuid');
    const tx = txOf(c);
    // a payment reaches its project through its order, which is procurement's to say (ADR-0018)
    const orderIds = await orderIdsInScope(tx, scopeParam(projectScopeOf(c)));
    const paged = await listVendorPayments(tx, page, {
      ...(vendorId === undefined ? {} : { vendorIds: [vendorId] }),
      orderIds,
      q: c.req.query('q'),
    });
    return c.json({ ...paged, summary: await paymentsSummary(tx, todayInIndia(new Date()), orderIds) });
  });

  /**
   * One voucher by its id, as the list gives each (CF-MNY-08): the payment a link names opens wherever the list's pages put
   * it, a back-dated one beyond the first page with them. `authorize` has answered 404 for one outside the caller's projects.
   */
  app.get('/money/payments/:paymentId', async (c) => {
    const paymentId = c.req.param('paymentId');
    if (!z.uuid().safeParse(paymentId).success) return refuse(c, 'NOT_FOUND', 'No such payment.');
    const payment = await findVendorPayment(txOf(c), paymentId);
    return payment === null ? refuse(c, 'NOT_FOUND', 'No such payment.') : c.json(payment);
  });

  app.post('/money/bills/:billId/pay', async (c) => {
    // the power first: a caller without it is refused before anything about the request is checked
    if (!(await mayPay(c))) return refuse(c, 'FORBIDDEN', 'You cannot pay bills.');
    const billId = c.req.param('billId');
    if (!z.uuid().safeParse(billId).success) return refuse(c, 'NOT_FOUND', 'No such bill.');
    const parsed = payBillInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return refuse(c, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'That payment was not recorded.');
    }

    const ctx = tenantOf(c);
    const tx = txOf(c);
    const { paidOn, reference } = parsed.data;
    const paidRefusal = documentDateRefusal('A payment', paidOn);
    if (paidRefusal !== null) return refuse(c, 'VALIDATION_FAILED', paidRefusal);

    // Every refusal first, with nothing written.
    const { bill, payee, retentionRateBp } = await billForPayment(tx, billId);
    // a bill is paid on or after the day it was sent, in India's calendar: a payment dated before it numbers its voucher out
    // of date order and dates its TDS before the claim existed (D-07)
    const submittedOn = indiaDayOfInstant(bill.submittedAt);
    if (paidOn < submittedOn) {
      return refuse(c, 'VALIDATION_FAILED', `The payment date cannot be before the bill was submitted (${submittedOn}).`);
    }
    if (bill.taxableAmount === null || bill.gstAmount === null) {
      return refuse(
        c,
        'CONFLICT',
        'This bill was acknowledged without its taxable value and GST, so the tax on it cannot be worked out.',
      );
    }
    // J-12: a payment goes through its configured chain first. The step is named, so whoever pressed knows who it waits for.
    const held = await paymentHeldBecause(tx, bill.id);
    if (held !== null) return refuse(c, 'CONFLICT', held);
    const facts = {
      bill: {
        id: bill.id,
        billNumber: bill.billNumber,
        purchaseOrderId: bill.purchaseOrderId,
        vendorId: bill.vendorId,
        amountClaimed: bill.amountClaimed,
        taxableAmount: bill.taxableAmount,
        gstAmount: bill.gstAmount,
      },
      payee,
      retentionRateBp,
      paidOn,
      buyerCoveredBy194Q: (await getTaxSetup(tx)).buyerTurnoverOver10Crore,
    };
    const prepared = await prepareBillPayment(tx, facts, environment);
    const company = await currentTenantName(tx);

    // Then the writes, as one: a refusal among them rolls all of them back.
    await tx.query('SAVEPOINT pay_bill');
    try {
      const voucher = await allocateNumber(tx, ctx, 'payment_voucher', new Date(`${paidOn}T12:00:00+05:30`));
      const payment = await recordBillPayment(tx, ctx, facts, prepared, {
        number: voucher.number,
        reference,
        tallyCompany: company,
      });
      await markBillPaid(tx, bill.id, payment.id, paidOn);
      await tx.query('RELEASE SAVEPOINT pay_bill');
      return c.json(payment, 201);
    } catch (error) {
      await tx.query('ROLLBACK TO SAVEPOINT pay_bill');
      throw error;
    }
  });

  /**
   * Retention per order: procurement's holding — the rate and the stage — beside
   * finance's figures from the payments. Host sets them side by side.
   */
  app.get('/money/retention', async (c) => {
    const page = readPage(c);
    if ('error' in page) return refuse(c, 'VALIDATION_FAILED', page.error);
    const stage = c.req.query('stage');
    if (stage !== undefined && stage !== 'held' && stage !== 'released') return refuse(c, 'VALIDATION_FAILED', 'stage must be held or released');
    const tx = txOf(c);
    const scope = scopeParam(projectScopeOf(c));
    const paged = await listRetention(tx, page, { ...(stage === undefined ? {} : { stage }), scope });
    const totals = await retentionByOrder(tx, paged.items.map((h) => h.purchaseOrderId));
    const overall = await retentionTotals(tx, await orderIdsInScope(tx, scope));
    return c.json({
      items: paged.items.map((h) => retentionPositionOf(h, totals.get(h.purchaseOrderId))),
      nextCursor: paged.nextCursor,
      prevCursor: paged.prevCursor,
      count: paged.count,
      position: paged.position,
      summary: { held: overall.held, released: overall.released, holdings: paged.count },
    });
  });

  /**
   * One order's retention by its holding's id, as the list gives each (CF-MNY-08): the position a link names opens wherever
   * the list's pages put it. `authorize` has answered 404 for a holding outside the caller's projects.
   */
  app.get('/money/retention/:holdingId', async (c) => {
    const holdingId = c.req.param('holdingId');
    if (!z.uuid().safeParse(holdingId).success) return refuse(c, 'NOT_FOUND', 'No such retention holding.');
    const tx = txOf(c);
    const holding = await getRetentionHolding(tx, holdingId);
    if (holding === null) return refuse(c, 'NOT_FOUND', 'No such retention holding.');
    const totals = await retentionByOrder(tx, [holding.purchaseOrderId]);
    return c.json(retentionPositionOf(holding, totals.get(holding.purchaseOrderId)));
  });

  /**
   * Release what is held against an order — a payment, not an edit (RET-02).
   * The same order as paying a bill: every refusal first, then the writes in
   * one savepoint.
   */
  app.post('/money/retention/:holdingId/release', async (c) => {
    // the power first: a caller without it is refused before anything about the request is checked
    if (!(await mayPay(c))) return refuse(c, 'FORBIDDEN', 'You cannot release retention.');
    const holdingId = c.req.param('holdingId');
    if (!z.uuid().safeParse(holdingId).success) return refuse(c, 'NOT_FOUND', 'No such retention holding.');
    const parsed = releaseRetentionInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return refuse(c, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'That release was not recorded.');
    }

    const ctx = tenantOf(c);
    const tx = txOf(c);
    const { releasedOn, reference } = parsed.data;
    const releasedRefusal = documentDateRefusal('A release', releasedOn);
    if (releasedRefusal !== null) return refuse(c, 'VALIDATION_FAILED', releasedRefusal);

    const { holding, payee } = await retentionForRelease(tx, holdingId);
    const prepared = await prepareRetentionRelease(tx, holding.purchaseOrderId);
    const company = await currentTenantName(tx);

    await tx.query('SAVEPOINT release_retention');
    try {
      const voucher = await allocateNumber(tx, ctx, 'payment_voucher', new Date(`${releasedOn}T12:00:00+05:30`));
      const payment = await recordRetentionRelease(tx, ctx, {
        number: voucher.number,
        purchaseOrderId: holding.purchaseOrderId,
        vendorId: holding.vendorId,
        payeeName: payee.name,
        payeePan: payee.pan,
        releasedOn,
        reference,
        amount: prepared.amount,
        tallyCompany: company,
      });
      await markRetentionReleased(tx, holdingId);
      await tx.query('RELEASE SAVEPOINT release_retention');
      return c.json(payment, 201);
    } catch (error) {
      await tx.query('ROLLBACK TO SAVEPOINT release_retention');
      throw error;
    }
  });

  /**
   * What a tax invoice on a project may bill (J-15-INV), for whoever raises one (client billing): its milestones and its signed
   * variations. The invoice form read the milestones through Projects, which the person raising invoices need not reach, and
   * offered them none. `authorize` has already answered 404 for a project outside the caller's scope.
   */
  app.get('/money/projects/:projectId/billable', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return refuse(c, 'NOT_FOUND', 'No such project.');
    const tx = txOf(c);
    const billable = await billablesOfProject(tx, projectId);
    // a milestone is billed only while the firm keeps milestones: switched off, their pages answer 404, and what an invoice
    // bills is read there
    return c.json((await moduleEnabled(tx, 'delivery_milestones')) ? billable : { ...billable, milestones: [] });
  });

  /** Client billing: invoices, newest first, and what is invoiced, received and due over all of them. */
  app.get('/money/client-invoices', async (c) => {
    const page = readPage(c);
    if ('error' in page) return refuse(c, 'VALIDATION_FAILED', page.error);
    const projectId = c.req.query('projectId');
    if (projectId !== undefined && !z.uuid().safeParse(projectId).success) return refuse(c, 'VALIDATION_FAILED', 'projectId must be a uuid');
    const tx = txOf(c);
    const state = c.req.query('state');
    if (state !== undefined && state !== 'issued' && state !== 'cancelled') return refuse(c, 'VALIDATION_FAILED', 'state must be issued or cancelled');
    const docTypeRaw = c.req.query('docType');
    if (docTypeRaw !== undefined && docTypeRaw !== 'quote' && docTypeRaw !== 'proforma' && docTypeRaw !== 'tax_invoice') {
      return refuse(c, 'VALIDATION_FAILED', 'docType must be quote, proforma or tax_invoice');
    }
    const scope = scopeParam(projectScopeOf(c));
    const narrow = projectId !== undefined ? { projectIds: [projectId] } : scope === null ? {} : { projectIds: scope };
    const paged = await listClientInvoices(tx, page, { ...narrow, state, docType: docTypeRaw, q: c.req.query('q') });
    // the stats are the firm's, or the project's inside one — never the page's
    return c.json({ ...paged, summary: await receivablesSummary(tx, todayInIndia(new Date()), narrow) });
  });

  /** What clients owe, in ageing buckets; one project's with `?projectId=`. */
  app.get('/money/client-invoices/ageing', async (c) => {
    const projectId = c.req.query('projectId');
    if (projectId !== undefined && !z.uuid().safeParse(projectId).success) {
      return refuse(c, 'VALIDATION_FAILED', 'projectId must be a uuid');
    }
    const scope = scopeParam(projectScopeOf(c));
    return c.json(
      await receivablesAgeing(
        txOf(c),
        todayInIndia(new Date()),
        projectId !== undefined ? { projectIds: [projectId] } : scope === null ? {} : { projectIds: scope },
      ),
    );
  });

  /**
   * One tax invoice by its id, as the list gives each (CF-MNY-08): the invoice a link names opens whatever the list's filter
   * and pages, a cancelled one under State = Issued and a back-dated one beyond the first page with them. After `ageing`: the
   * first route that matches answers, and names the grant (`handlerKey`). `authorize` has answered 404 for one outside the
   * caller's projects.
   */
  app.get('/money/client-invoices/:invoiceId', async (c) => {
    const invoiceId = c.req.param('invoiceId');
    if (!z.uuid().safeParse(invoiceId).success) return refuse(c, 'NOT_FOUND', 'No such invoice.');
    try {
      return c.json(await getClientInvoice(txOf(c), invoiceId));
    } catch (error) {
      if (error instanceof ClientInvoiceNotFound) return refuse(c, 'NOT_FOUND', 'No such invoice.');
      throw error;
    }
  });

  /**
   * Money in and out by month. Finance holds the receipts and the payments;
   * which orders are a project's is procurement's, so for one project the
   * host asks procurement for the order ids and hands them to finance. The
   * window is the financial year to date, or the quarter with `?period=q`.
   */
  app.get('/money/by-month', async (c) => {
    // both halves or neither: `authorize` checked Payments (money out); money in is Client billing's, and a figure
    // with one half left out would read as the whole
    const { modules } = await loadEntitlements(txOf(c), await loadPrincipalRoles(txOf(c), tenantOf(c).principal.id));
    if (!modules.includes('client_billing')) return refuse(c, 'FORBIDDEN', 'You cannot see money in and out.');
    const period = moneyPeriod.safeParse(c.req.query('period') ?? 'fy');
    if (!period.success) return refuse(c, 'VALIDATION_FAILED', 'period must be fy or q');
    const projectId = c.req.query('projectId');
    if (projectId !== undefined && !z.uuid().safeParse(projectId).success) {
      return refuse(c, 'VALIDATION_FAILED', 'projectId must be a uuid');
    }
    const tx = txOf(c);
    const window = financialWindow(todayInIndia(new Date()), period.data);
    const scope = scopeParam(projectScopeOf(c));
    const filter =
      projectId !== undefined
        ? { projectIds: [projectId], orderIds: await orderIdsOfProject(tx, projectId) }
        : scope === null
          ? {}
          : { projectIds: scope, orderIds: (await orderIdsInScope(tx, scope)) ?? [] };
    // site cash spent from imprest is money out too (J-14-MONEY): site operations holds it, by the projects the filter names
    const siteCash = await siteCashByMonth(tx, window, projectId !== undefined ? [projectId] : scope);
    const series = await moneyByMonth(tx, window, filter, siteCash);
    return c.json({ period: window.period, label: window.label, from: window.from, to: window.to, ...series });
  });

  /**
   * Raise a tax invoice. The project is projects', the GSTIN tenancy's, the tax
   * finance's. Every refusal first — no GSTIN, no rate, the go-live gate — then
   * the number and the invoice in one savepoint.
   */
  app.post('/money/client-invoices', async (c) => {
    // the module first: a caller without it is refused before anything about the request is checked
    if (!(await mayClientBill(c))) return refuse(c, 'FORBIDDEN', 'You cannot raise invoices.');
    const parsed = raiseClientInvoiceInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return refuse(c, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'That invoice was not raised.');
    }

    const ctx = tenantOf(c);
    const tx = txOf(c);
    const input = parsed.data;
    const docType = input.docType ?? 'tax_invoice';
    const docNoun = docType === 'quote' ? 'A quotation' : docType === 'proforma' ? 'A proforma invoice' : 'A tax invoice';
    const datedRefusal = documentDateRefusal(docNoun, input.invoiceDate);
    if (datedRefusal !== null) return refuse(c, 'VALIDATION_FAILED', datedRefusal);
    const project = await projectForInvoice(tx, input.projectId);
    if (project === null) return refuse(c, 'NOT_FOUND', 'No such project.');
    // what it bills is the project's own: a milestone of it, or a variation on it the client signed off (J-15-INV); a
    // milestone only while the firm keeps milestones (the billable read offers none then)
    if ((input.milestoneId ?? null) !== null && !(await moduleEnabled(tx, 'delivery_milestones'))) {
      const off = 'Milestones are switched off for this firm, so an invoice cannot bill one.';
      throw new ShownRefusal('VALIDATION_FAILED', off, [{ path: 'milestoneId', reason: off }]);
    }
    await assertBillableOnProject(tx, project.id, { milestoneId: input.milestoneId, changeOrderId: input.changeOrderId });
    const profile = await getCompanyProfile(tx);
    const prepared = await prepareClientInvoice(
      tx,
      {
        docType,
        taxableWire: input.taxableAmount,
        invoiceDate: input.invoiceDate,
        supplierGstin: profile.gstin,
        placeOfSupply: input.placeOfSupply,
      },
      environment,
    );

    await tx.query('SAVEPOINT raise_invoice');
    try {
      const docNumber =
        docType === 'tax_invoice'
          ? (await allocateNumber(tx, ctx, 'tax_invoice', new Date(`${input.invoiceDate}T12:00:00+05:30`))).number
          : await allocateCommercialDocNumber(tx, ctx.tenantId, docType, input.invoiceDate);
      const invoice = await recordClientInvoice(tx, ctx, prepared, {
        docType,
        number: docNumber,
        project: { id: project.id, code: project.code, clientName: project.clientName },
        clientEmail: input.clientEmail ?? '',
        clientGstin: input.clientGstin,
        clientAddress: input.clientAddress ?? null,
        supplier: { name: await currentTenantName(tx), address: profile.address, gstin: profile.gstin, signatory: profile.signatory },
        invoiceDate: input.invoiceDate,
        expectedOn: input.expectedOn,
        validUntil: input.validUntil ?? null,
        certifiedOn: input.certifiedOn,
        description: input.description,
        paymentTerms: input.paymentTerms ?? '',
        lineItems: input.lineItems ?? [],
        tallyCompany: await currentTenantName(tx),
        milestoneId: input.milestoneId ?? null,
        changeOrderId: input.changeOrderId ?? null,
      });
      await tx.query('RELEASE SAVEPOINT raise_invoice');
      return c.json(invoice, 201);
    } catch (error) {
      await tx.query('ROLLBACK TO SAVEPOINT raise_invoice');
      throw error;
    }
  });

  app.post('/money/client-invoices/:invoiceId/receipts', async (c) => {
    // the module first: a caller without it is refused before anything about the request is checked
    if (!(await mayClientBill(c))) return refuse(c, 'FORBIDDEN', 'You cannot record receipts.');
    const invoiceId = c.req.param('invoiceId');
    if (!z.uuid().safeParse(invoiceId).success) return refuse(c, 'NOT_FOUND', 'No such invoice.');
    const parsed = recordClientReceiptInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return refuse(c, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'That receipt was not recorded.');
    }
    const receipt = await recordClientReceipt(txOf(c), tenantOf(c), invoiceId, {
      receivedOn: parsed.data.receivedOn,
      amountWire: parsed.data.amount,
      ...(parsed.data.tdsDeducted === undefined ? {} : { tdsDeductedWire: parsed.data.tdsDeducted }),
      reference: parsed.data.reference,
    });
    return c.json(receipt, 201);
  });

  app.post('/money/client-invoices/:invoiceId/cancel', async (c) => {
    // the module first: a caller without it is refused before anything about the request is checked
    if (!(await mayClientBill(c))) return refuse(c, 'FORBIDDEN', 'You cannot cancel invoices.');
    const invoiceId = c.req.param('invoiceId');
    if (!z.uuid().safeParse(invoiceId).success) return refuse(c, 'NOT_FOUND', 'No such invoice.');
    const parsed = cancelClientInvoiceInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return refuse(c, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'That invoice was not cancelled.');
    }
    return c.json(await cancelClientInvoice(txOf(c), tenantOf(c), invoiceId, parsed.data.reason));
  });

  app.post('/money/client-invoices/:invoiceId/send', async (c) => {
    if (!(await mayClientBill(c))) return refuse(c, 'FORBIDDEN', 'You cannot send client billing documents.');
    const invoiceId = c.req.param('invoiceId');
    if (!z.uuid().safeParse(invoiceId).success) return refuse(c, 'NOT_FOUND', 'No such document.');
    const body = z
      .object({
        recipientEmail: z.email(),
        subject: z.string().max(200).optional(),
        message: z.string().max(2000).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return refuse(c, 'VALIDATION_FAILED', body.error.issues[0]?.message ?? 'Provide a valid client email.');
    }
    const tx = txOf(c);
    const { invoice: updated, totalInr } = await recordClientDocumentSend(tx, invoiceId, body.data.recipientEmail);
    const label =
      updated.docType === 'quote' ? 'Quotation' : updated.docType === 'proforma' ? 'Proforma Invoice' : 'Tax Invoice';
    const escapeHtml = (value: string): string =>
      value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
    const subject = body.data.subject?.trim() || `${label} ${updated.number} — ${updated.projectCode}`;
    const safeClientName = escapeHtml(updated.clientName);
    const safeMessage = body.data.message?.trim()
      ? escapeHtml(body.data.message.trim()).replaceAll('\n', '<br/>')
      : `Please find details of ${escapeHtml(label)} <strong>${escapeHtml(updated.number)}</strong> for project <strong>${escapeHtml(updated.projectCode)}</strong>.`;
    const safeTerms = updated.paymentTerms ? escapeHtml(updated.paymentTerms).replaceAll('\n', '<br/>') : '';
    const senderName = updated.supplier?.name || (await currentTenantName(tx));
    const htmlContent = `<div style="font-family:sans-serif;line-height:1.6">
      <p>Dear ${safeClientName},</p>
      <p>${safeMessage}</p>
      <p><strong>Total Amount:</strong> ${escapeHtml(totalInr)}<br/><strong>Date:</strong> ${escapeHtml(updated.invoiceDate)}<br/><strong>Payment Expected / Valid Until:</strong> ${escapeHtml(updated.validUntil ?? updated.expectedOn)}</p>
      ${safeTerms ? `<p><strong>Payment Terms:</strong> ${safeTerms}</p>` : ''}
      <p>Regards,<br/>${escapeHtml(senderName)}</p>
    </div>`;

    let dispatched = false;
    let channel: 'smtp' | 'brevo' | 'recorded' = 'recorded';
    const brevoKey = process.env['BREVO_API_KEY'];
    const smtpFrom = process.env['SMTP_FROM'];
    if (brevoKey && smtpFrom) {
      try {
        const res = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'api-key': brevoKey, 'content-type': 'application/json' },
          body: JSON.stringify({
            sender: { name: senderName, email: smtpFrom },
            to: [{ email: body.data.recipientEmail, name: updated.clientName }],
            subject,
            htmlContent,
          }),
        });
        if (res.ok) {
          dispatched = true;
          channel = 'brevo';
        }
      } catch {
        // Recorded in DB even if external relay fails
      }
    }
    return c.json({ invoice: updated, dispatched, channel });
  });

  app.post('/money/client-invoices/:invoiceId/convert', async (c) => {
    if (!(await mayClientBill(c))) return refuse(c, 'FORBIDDEN', 'You cannot convert client billing documents.');
    const invoiceId = c.req.param('invoiceId');
    if (!z.uuid().safeParse(invoiceId).success) return refuse(c, 'NOT_FOUND', 'No such document.');
    const body = z
      .object({
        targetType: z.enum(['proforma', 'tax_invoice']),
        invoiceDate: z.iso.date().optional(),
        expectedOn: z.iso.date().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return refuse(c, 'VALIDATION_FAILED', body.error.issues[0]?.message ?? 'Invalid conversion target.');
    }
    const tx = txOf(c);
    const ctx = tenantOf(c);
    await tx.query(`SELECT id FROM finance.client_invoices WHERE id = $1 FOR UPDATE`, [invoiceId]);
    const source = await getClientInvoice(tx, invoiceId);
    if (source.state === 'cancelled') return refuse(c, 'VALIDATION_FAILED', 'Cancelled documents cannot be converted.');
    if (source.docType === 'tax_invoice') return refuse(c, 'VALIDATION_FAILED', 'Tax invoices cannot be converted.');
    if (source.docType === 'proforma' && body.data.targetType === 'proforma') {
      return refuse(c, 'VALIDATION_FAILED', 'This document is already a proforma invoice.');
    }
    const existingConverted = await tx.query<{ id: string; number: string }>(
      `SELECT id, number FROM finance.client_invoices
        WHERE source_doc_id = $1 AND doc_type = $2 AND state <> 'cancelled'
        LIMIT 1`,
      [source.id, body.data.targetType],
    );
    if (existingConverted.length > 0) {
      return refuse(
        c,
        'VALIDATION_FAILED',
        `This document has already been converted to ${existingConverted[0]!.number}.`,
      );
    }
    const invDate = body.data.invoiceDate ?? todayInIndia(new Date());
    const expOn = body.data.expectedOn ?? (source.expectedOn >= invDate ? source.expectedOn : invDate);
    const profile = await getCompanyProfile(tx);
    const prepared = await prepareClientInvoice(
      tx,
      {
        docType: body.data.targetType,
        taxableWire: source.taxable,
        invoiceDate: invDate,
        supplierGstin: profile.gstin,
        placeOfSupply: source.placeOfSupply,
      },
      environment,
    );
    await tx.query('SAVEPOINT convert_invoice');
    try {
      const docNumber =
        body.data.targetType === 'tax_invoice'
          ? (await allocateNumber(tx, ctx, 'tax_invoice', new Date(`${invDate}T12:00:00+05:30`))).number
          : await allocateCommercialDocNumber(tx, ctx.tenantId, 'proforma', invDate);
      const created = await recordClientInvoice(tx, ctx, prepared, {
        docType: body.data.targetType,
        number: docNumber,
        project: { id: source.projectId, code: source.projectCode, clientName: source.clientName },
        clientEmail: source.clientEmail,
        clientGstin: source.clientGstin,
        clientAddress: source.clientAddress,
        supplier: { name: await currentTenantName(tx), address: profile.address, gstin: profile.gstin, signatory: profile.signatory },
        invoiceDate: invDate,
        expectedOn: expOn,
        validUntil: source.validUntil,
        certifiedOn: source.certifiedOn,
        description: source.description,
        paymentTerms: source.paymentTerms,
        lineItems: source.lineItems,
        tallyCompany: await currentTenantName(tx),
        milestoneId: source.milestoneId,
        changeOrderId: source.changeOrderId,
        sourceDocId: source.id,
      });
      await tx.query('RELEASE SAVEPOINT convert_invoice');
      return c.json(created, 201);
    } catch (error) {
      await tx.query('ROLLBACK TO SAVEPOINT convert_invoice');
      throw error;
    }
  });

  /**
   * The TDS challan for a month. The deductor is tenancy's — the TAN on the
   * company profile and the registered name — and the figures finance's.
   */
  app.get('/money/tds/challan', async (c) => {
    const period = c.req.query('period') ?? todayInIndia(new Date()).slice(0, 7);
    const tx = txOf(c);
    const profile = await getCompanyProfile(tx);
    return c.json(await challanFor(tx, period, { tan: profile.tan, name: await currentTenantName(tx) }, environment));
  });

  /** The 26Q deductee lines for a quarter; the current one when none is asked for. */
  app.get('/money/tds/26q', async (c) => {
    const asked = c.req.query('quarter');
    const quarter: Quarter = asked === undefined ? quarterOf(todayInIndia(new Date())) : parseQuarter(asked);
    const tx = txOf(c);
    const profile = await getCompanyProfile(tx);
    return c.json(await form26QFor(tx, quarter, { tan: profile.tan, name: await currentTenantName(tx) }, environment));
  });

  /**
   * GST at the works-contract rate on an estimate's pre-GST total (CF-TST-03): what a BOQ document prints. The figure is
   * finance's, behind the go-live gate; a rate missing or refused answers absent with the reason, so a document is never
   * refused for want of one. The caller names the total it already holds (the BOQ's, from projects).
   */
  app.get('/money/gst/estimate', async (c) => {
    const taxable = paiseInput.safeParse(c.req.query('taxable') ?? '');
    if (!taxable.success || taxable.data.startsWith('-')) {
      return refuseField(c, 'taxable', 'A pre-GST total, in paise and not below nothing, e.g. "56762775".');
    }
    const on = c.req.query('on') ?? todayInIndia(new Date());
    if (!isCalendarDay(on)) return refuseField(c, 'on', 'A day, as YYYY-MM-DD.');
    return c.json(await gstEstimateFor(txOf(c), taxable.data, on, environment));
  });

  app.get('/money/payment-requests', async (c) => {
    const stage = c.req.query('stage');
    return c.json(await listPaymentRequests(txOf(c), { stage }));
  });

  app.post('/money/payment-requests', async (c) => {
    const parsed = createPaymentRequestInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return refuse(c, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid input');
    const requested = BigInt(parsed.data.requestedAmount);
    const tds = BigInt(parsed.data.tdsAmount ?? '0');
    if (requested <= 0n || tds < 0n || tds > requested || requested > 9223372036854775807n) {
      return refuse(c, 'VALIDATION_FAILED', 'Check the requested amount and TDS.');
    }
    return c.json(await createPaymentRequest(txOf(c), tenantOf(c), parsed.data), 201);
  });

  app.post('/money/payment-requests/:requestId/decide', async (c) => {
    const requestIdParam = c.req.param('requestId');
    if (!z.uuid().safeParse(requestIdParam).success) return refuse(c, 'NOT_FOUND', 'Payment request not found.');
    const parsed = decidePaymentRequestInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return refuse(c, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid input');
    const tx = txOf(c);
    const ctx = tenantOf(c);
    const roles = await loadPrincipalRoles(tx, ctx.principal.id);
    const updated = await decidePaymentRequest(tx, ctx, requestIdParam, parsed.data, roles);
    if (!updated) return refuse(c, 'CONFLICT', 'Check the current stage, your role and the requested amount before retrying.');
    return c.json(updated);
  });

  app.post('/money/payment-requests/:requestId/remit', async (c) => {
    const requestIdParam = c.req.param('requestId');
    if (!z.uuid().safeParse(requestIdParam).success) return refuse(c, 'NOT_FOUND', 'Payment request not found.');
    const parsed = remitPaymentRequestInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return refuse(c, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid input');
    const updated = await remitPaymentRequest(txOf(c), requestIdParam, parsed.data);
    if (!updated) return refuse(c, 'CONFLICT', 'Payment request must be approved before remittance.');
    return c.json(updated);
  });

  app.post('/money/payment-requests/:requestId/post', async (c) => {
    const requestIdParam = c.req.param('requestId');
    if (!z.uuid().safeParse(requestIdParam).success) return refuse(c, 'NOT_FOUND', 'Payment request not found.');
    const updated = await postPaymentRequest(txOf(c), requestIdParam);
    if (!updated) return refuse(c, 'NOT_FOUND', 'Payment request not found.');
    return c.json(updated);
  });

  app.patch('/money/payment-requests/:requestId', async (c) => {
    const requestIdParam = c.req.param('requestId');
    if (!z.uuid().safeParse(requestIdParam).success) return refuse(c, 'NOT_FOUND', 'Payment request not found.');
    const body = z
      .object({
        vendorId: z.string().uuid().optional(),
        vendorName: z.string().min(1).max(200).optional(),
        purchaseOrderId: z.string().uuid().nullable().optional(),
        poNumber: z.string().max(80).optional(),
        poValue: z.string().regex(/^\d+$/).optional(),
        projectId: z.string().uuid().nullable().optional(),
        projectName: z.string().max(200).optional(),
        paymentMode: z.string().max(40).optional(),
        utrReference: z.string().max(120).optional(),
        paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        remarks: z.string().max(500).optional(),
      })
      .parse(await c.req.json());

    const rows = await txOf(c).query(
      `UPDATE finance.payment_requests
          SET vendor_id = COALESCE($2::uuid, vendor_id),
              vendor_name = COALESCE($3, vendor_name),
              purchase_order_id = CASE WHEN $4::boolean THEN $5::uuid ELSE purchase_order_id END,
              po_number = COALESCE($6, po_number),
              po_value = COALESCE($7::bigint, po_value),
              project_id = CASE WHEN $8::boolean THEN $9::uuid ELSE project_id END,
              project_name = COALESCE($10, project_name),
              payment_mode = COALESCE($11, payment_mode),
              utr_reference = COALESCE($12, utr_reference),
              paid_on = CASE WHEN $13::boolean THEN $14::date ELSE paid_on END,
              remarks = COALESCE($15, remarks),
              updated_at = now()
        WHERE id = $1
        RETURNING id, request_no AS "requestNo", vendor_id AS "vendorId", vendor_name AS "vendorName",
                  purchase_order_id AS "purchaseOrderId", po_number AS "poNumber", stage`,
      [
        requestIdParam,
        body.vendorId ?? null,
        body.vendorName ?? null,
        body.purchaseOrderId !== undefined,
        body.purchaseOrderId ?? null,
        body.poNumber ?? null,
        body.poValue ?? null,
        body.projectId !== undefined,
        body.projectId ?? null,
        body.projectName ?? null,
        body.paymentMode ?? null,
        body.utrReference ?? null,
        body.paidOn !== undefined,
        body.paidOn ?? null,
        body.remarks ?? null,
      ],
    );
    if (rows.length === 0) return refuse(c, 'NOT_FOUND', 'Payment request not found.');
    return c.json(rows[0]);
  });

  app.get('/money/projects/:projectId/inflows', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return refuse(c, 'NOT_FOUND', 'Project not found.');
    return c.json(await listProjectInflows(txOf(c), projectId));
  });

  app.post('/money/projects/:projectId/inflows', async (c) => {
    const projectId = c.req.param('projectId');
    if (!z.uuid().safeParse(projectId).success) return refuse(c, 'NOT_FOUND', 'Project not found.');
    const parsed = recordProjectInflowInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return refuse(c, 'VALIDATION_FAILED', parsed.error.issues[0]?.message ?? 'Invalid inflow.');
    return c.json(await recordProjectInflow(txOf(c), tenantOf(c), projectId, parsed.data), 201);
  });

  app.onError((error, c) => {
    if (error instanceof ProvisionalOutputRefused) return refuse(c, error.code, error.message);
    if (error instanceof StatementPeriodInvalid) return refuse(c, 'VALIDATION_FAILED', error.message);
    if (error instanceof ClientInvoiceNotFound) return refuse(c, 'NOT_FOUND', 'No such invoice.');
    if (error instanceof TaxInvoiceRefused) return refuse(c, 'CONFLICT', error.message);
    if (error instanceof BillNotFound) return refuse(c, 'NOT_FOUND', 'No such bill.');
    if (error instanceof RetentionNotFound) return refuse(c, 'NOT_FOUND', 'No such retention holding.');
    if (
      error instanceof RetentionRefused ||
      error instanceof RetentionReleaseRefused ||
      error instanceof BillRefused ||
      error instanceof PaymentRuleMissing ||
      error instanceof NumberSeriesError
    ) {
      return refuse(c, 'CONFLICT', error.message);
    }
    throw error;
  });

  return app;
}

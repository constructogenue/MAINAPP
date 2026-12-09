import { bug } from '../support/known-bugs';
import { exportCsv, expect, inr, test, worldMoney, worldRecords, type MoneyWorld, type RecordsWorld, type Sec, type Who } from './_helpers-a';

/**
 * T-SEC-159 … T-SEC-185: the CSV exports (`GET /export/<list>` on the web app, plan 70 section (a)). Each is
 * fetched as every role the row names, with the signed-in person's credential cookie, exactly as the browser
 * does. A role that may export gets the file; one that may not gets 403 and no CSV. While RPT-C-27 is open the
 * second kind gets the same file, byte for byte.
 *
 * Plan deviation: the plan puts these rows in project `ui`. They run in project `api` through `fetch` with the credential
 * cookie, because the route is a plain GET that answers a file or a refusal: nothing on a screen is under test, and a browser
 * would only add the download dialog between the test and the bytes.
 *
 * The tenant holds a record of every kind the lists show (`worldMoney`: a vendor with a PAN, an order, a paid bill, a tax invoice,
 * a document; `worldRecords`: a lead, stock, a daily report, imprest, a measurement, a site survey, a BOQ line, a variation sent to
 * the client, a milestone due this week, an order above its rate contract), so no file is a header row alone. Every export is
 * asked for the world's project (the lists that need one take it; the rest ignore it) and carries an identifying value of its own
 * record, which the allowed file must hold and which a refused role's file must hold today and must not once the route is fixed:
 * the vendor's PAN for the three that carry PAN (vendors, payments, form-26q), the record's own name or number for the others, the
 * figure the world produces for the Reports Centre's money reports.
 */

type Marker = (money: MoneyWorld, records: RecordsWorld) => string;

async function exportRow(sec: Sec, list: string, allowed: Who, refused: readonly Who[], marker: Marker): Promise<void> {
  const m = await worldMoney(sec);
  const r = await worldRecords(sec);
  const value = marker(m, r);
  const query = `?projectId=${m.projectId}`;
  const ok = await exportCsv(list, sec.cred(allowed), query);
  expect(ok.status, `${allowed} GET /export/${list}: ${ok.text.slice(0, 200)}`).toBe(200);
  expect(ok.type).toBe('text/csv; charset=utf-8');
  expect(ok.disposition).toMatch(/^attachment; filename="[A-Za-z0-9-]+-\d{4}-\d{2}-\d{2}\.csv"$/);
  expect(ok.text, `${allowed}'s file holds this tenant's record (${value})`).toContain(value);
  for (const who of refused) {
    const res = await exportCsv(list, sec.cred(who), query);
    await bug('RPT-C-27', {
      symptom: async () => {
        expect(res.status, `${who} GET /export/${list} gets ${String(res.status)} today`).toBe(200);
        expect(res.type).toBe('text/csv; charset=utf-8');
        expect(res.text, `${who}'s file carries the record (${value})`).toContain(value);
        expect(res.text, `${who}'s file is the allowed role's file`).toBe(ok.text);
      },
      fixed: async () => {
        expect(res.status, `${who} GET /export/${list}: ${res.text.slice(0, 200)}`).toBe(403);
        expect(res.type, 'a refusal is not a CSV').not.toContain('text/csv');
        expect(res.disposition).toBe('');
        expect(res.text.trim(), 'a refusal says why').not.toBe('');
        expect(res.text, `none of the file (${value}) reaches the refused role`).not.toContain(value);
        // nor its first line: a list's header row, or a document's letterhead (the BOQ's, the firm's name: CF-TST-03)
        expect(res.text, 'nor its first line').not.toContain(ok.text.split('\r\n')[0]?.replace(/^﻿/, '') ?? '\u0000');
      },
    });
  }
}

// 159 -------------------------------------------------------------------------
test('T-SEC-159 · GET /export/leads needs export_data and the CRM module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'leads', 'accountant', ['sales', 'zero'], (_, r) => r.leadName);
});

// 160 -------------------------------------------------------------------------
test('T-SEC-160 · GET /export/projects needs export_data and the projects module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'projects', 'admin', ['site', 'zero'], (m) => m.projectCode);
});

// 161 -------------------------------------------------------------------------
test('T-SEC-161 · GET /export/orders needs export_data and the purchase-orders module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'orders', 'accountant', ['proc', 'zero'], (m) => m.poNumber);
});

// 162 -------------------------------------------------------------------------
test('T-SEC-162 · GET /export/vendors (it carries PAN) needs export_data and the vendors module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'vendors', 'accountant', ['proc', 'zero'], (m) => m.vendorPan);
});

// 163 -------------------------------------------------------------------------
test('T-SEC-163 · GET /export/bills needs export_data and the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // the default view lists what is still owed: the second bill, acknowledged and not paid
  await exportRow(sec, 'bills', 'accountant', ['proc', 'zero'], (m) => m.openBillNumber);
});

// 164 -------------------------------------------------------------------------
test('T-SEC-164 · GET /export/payments (it carries PAN) needs export_data and the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'payments', 'accountant', ['proc', 'zero'], (m) => m.vendorPan);
});

// 165 -------------------------------------------------------------------------
test('T-SEC-165 · GET /export/retention needs export_data and the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'retention', 'accountant', ['proc', 'zero'], (m) => m.poNumber);
});

// 166 -------------------------------------------------------------------------
test('T-SEC-166 · GET /export/form-26q (it carries PAN) needs export_data and the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'form-26q', 'accountant', ['proc', 'zero'], (m) => m.vendorPan);
});

// 167 -------------------------------------------------------------------------
test('T-SEC-167 · GET /export/client-invoices needs export_data and the client-billing module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // site holds the module without export_data (sales no longer holds the module: N-06)
  await exportRow(sec, 'client-invoices', 'accountant', ['site', 'zero'], (m) => m.invoiceNumber);
});

// 168 -------------------------------------------------------------------------
test('T-SEC-168 · GET /export/rates needs export_data and the estimation module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'rates', 'accountant', ['sales', 'zero'], (_, r) => r.rateOrderNumber);
});

// 169 -------------------------------------------------------------------------
test('T-SEC-169 · GET /export/stock needs export_data and the inventory module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // site holds the module without export_data (sales no longer holds the module: N-06)
  await exportRow(sec, 'stock', 'accountant', ['site', 'zero'], (_, r) => r.stockItemName);
});

// 170 -------------------------------------------------------------------------
test('T-SEC-170 · GET /export/documents needs export_data and the documents module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // site holds the module without export_data (sales no longer holds the module: N-06)
  await exportRow(sec, 'documents', 'accountant', ['site', 'zero'], (m) => m.documentFileName);
});

// 171 -------------------------------------------------------------------------
test('T-SEC-171 · GET /export/site-reports needs export_data and the operations module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'site-reports', 'admin', ['site', 'zero'], (_, r) => r.reportNotes);
});

// 172 -------------------------------------------------------------------------
test('T-SEC-172 · GET /export/imprest needs export_data and the site-controls module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // site holds the module without export_data (sales no longer holds the module: N-06)
  await exportRow(sec, 'imprest', 'accountant', ['site', 'zero'], (_, r) => r.imprestPurpose);
});

// 173 -------------------------------------------------------------------------
test('T-SEC-173 · GET /export/measurements needs export_data and the site-controls module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // site holds the module without export_data (sales no longer holds the module: N-06)
  await exportRow(sec, 'measurements', 'accountant', ['site', 'zero'], (_, r) => r.measurementDescription);
});

// 174 -------------------------------------------------------------------------
test('T-SEC-174 · GET /export/recces needs export_data and the site-controls module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // site holds the module without export_data (sales no longer holds the module: N-06)
  await exportRow(sec, 'recces', 'accountant', ['site', 'zero'], (_, r) => r.recceFloor);
});

// 175 -------------------------------------------------------------------------
test('T-SEC-175 · GET /export/boq (it carries the cost rate) needs export_data and the BOQ module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // The title is the plan's: the file carried the cost rate until CF-TST-03 took it out of the client document. What the
  // refused roles must not get is the document's own content, which the description stands for.
  // site holds the module without export_data (sales no longer holds the module: N-06)
  await exportRow(sec, 'boq', 'accountant', ['site', 'zero'], (_, r) => r.boqDescription);
});

// 176 -------------------------------------------------------------------------
test('T-SEC-176 · GET /export/variations needs export_data and the change-orders module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // site holds the module without export_data (sales no longer holds the module: N-06)
  await exportRow(sec, 'variations', 'accountant', ['site', 'zero'], (_, r) => r.coNumber);
});

// 177 – 185: the Reports Centre's nine, which need view_analytics as well as export_data ------------------------
// The refused login with `export_data` and no `view_analytics` is the accountant: finance holds both since CF-RG-79
// (migration 0124).
test('T-SEC-177 · GET /export/report-receivablesAgeing needs view_analytics and export_data', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'report-receivablesAgeing', 'admin', ['accountant', 'site'], () => inr(11_800_000n));
});

test('T-SEC-178 · GET /export/report-payablesAgeing needs view_analytics and export_data', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'report-payablesAgeing', 'admin', ['accountant', 'site'], () => inr(59_000_000n));
});

test('T-SEC-179 · GET /export/report-moneyByMonth needs view_analytics and export_data', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'report-moneyByMonth', 'admin', ['accountant', 'site'], (m) => inr(m.netPaid));
});

test('T-SEC-180 · GET /export/report-spendByTrade needs view_analytics and export_data', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // the world's order, worth the two bills it takes (`_helpers-a.ts`, RPT-F-6)
  await exportRow(sec, 'report-spendByTrade', 'admin', ['accountant', 'site'], () => inr(118_000_000n));
});

test('T-SEC-181 · GET /export/report-projectRollup needs view_analytics and export_data', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'report-projectRollup', 'admin', ['accountant', 'site'], (m) => m.projectCode);
});

test('T-SEC-182 · GET /export/report-unsignedVariations needs view_analytics and export_data', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'report-unsignedVariations', 'admin', ['accountant', 'site'], (_, r) => r.coNumber);
});

test('T-SEC-183 · GET /export/report-milestonesThisWeek needs view_analytics and export_data', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'report-milestonesThisWeek', 'admin', ['accountant', 'site'], (_, r) => r.milestoneName);
});

test('T-SEC-184 · GET /export/report-siteToday needs view_analytics and export_data', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'report-siteToday', 'admin', ['accountant', 'site'], (m) => `${m.projectCode},Yes`);
});

test('T-SEC-185 · GET /export/report-pipelineSummary needs view_analytics and export_data', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await exportRow(sec, 'report-pipelineSummary', 'admin', ['accountant', 'site'], (_, r) => r.leadName);
});

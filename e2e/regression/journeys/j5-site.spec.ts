import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { elementHydrated, formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import type { ProjectWire } from '../projects/_helpers';
import { card } from '../projects/_helpers';
import {
  REPORTS,
  SITEOPS,
  controlsOf,
  currentWeek,
  dayLabel,
  expectThisWeek,
  expectFormForbidden,
  formHaving,
  imprestRow,
  imprestsOf,
  issuesOf,
  ledgerCell,
  ledgerRow,
  manpowerOf,
  newReportForm,
  press,
  reportRows,
  reportsOf,
  section,
  siteOf,
  submit,
  successOf,
  wide,
} from '../site/_helpers';
import { PROVISION, asApi, bugJoint, journeyTenant, open, principalId, projectAt, userOf } from './_helpers';

/**
 * T-JRN-063 to 071: J5, the site engineer's week, in a tenant of its own (`journeyTenant('site')`: admin, site, manager,
 * finance, director). One serial block: a later row assumes the rows before it passed or reproduced their symptom.
 *
 * Plan deviations written once:
 * - **T-JRN-065, "Finance: listed in both places".** Only the imprest page lists the request. `/approvals` is the purchase-order
 *   queue (`blockedApprovals`; `services/host/src/api/approvals.ts` loads the `purchase_order` chain only), so it does not list
 *   it. That is J-12's root cause (the Imprest sanction chain is never consulted), so the "listed on /approvals" half runs
 *   through `bug('J-12')`, read as the director (rule 27: N-01, N-02 and RPT-B-1 still bear on what finance sees on the page): the symptom is the
 *   queue's empty state, the fixed branch is the request listed there.
 * - **T-JRN-067, the self-sanction.** Three IDs bear on it (J-12 and RPT-C-6: nothing separates the requester from the
 *   sanctioner; RPT-B-1: no route checks a role, and `site` holds no sanction grant). While all three are open the sanction
 *   goes through, as the log says; once any is closed only what every fix shares is asserted (no Sanction control on one's own request, or the one press
 *   refused 403 FORBIDDEN; the request still `requested`, `sanctioned_by` null), and the wording ("someone else needs to sanction this") waits for the fix (rule 24).
 * - **T-JRN-071, the fixed branch.** The plan says "site cash appears in the week's summary" without saying where or how it is
 *   worded, so the fixed branch looks for the reconciled figure, `₹11,450.00`, in the Site-this-week card of the Overview; it
 *   is the one place a week's site summary is drawn, and the wording waits for the fix.
 * - **Dates.** The plan's 2026-09-29 is a literal past day, in the intended period whatever day the run starts on.
 */

test.describe.serial('J5 · the site engineer files, raises, requests cash', () => {
  let t: Tenant;
  let prj: ProjectWire;
  /** The request that is sanctioned for 12,000 (T-JRN-065 to 066) and reconciled (069). */
  let requestId: string;
  /** Whether T-JRN-069 reconciled the request (it needs the sanction above). */
  let reconciled = false;

  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    t = await journeyTenant('site', ['admin', 'site', 'manager', 'finance', 'director']);
    prj = await projectAt(t, { code: 'SIT-01', name: 'Sitaram Pharma packing hall fit-out', clientName: 'Sitaram Pharma Private Limited' });
  });

  const RECORD = 'Record report';
  const REPORT_DAY = '2026-09-29';
  const REPORT_NOTES = 'Conduit runs set out in the wet lab; duct hangers marked at level 1';
  const ISSUE = 'Exhaust duct clashes with sprinkler main in wet lab';
  const PURPOSE = 'Scaffold hire, 3 days';
  const money = (n: string): string => `₹${n}`;

  const requestForm = (page: Page): Locator => formHaving(page, '#amountRequested');
  const statusPill = (page: Page, purpose: string): Locator => ledgerCell(ledgerRow(page, purpose), 'Status').locator('.pill');

  async function openControls(page: Page): Promise<void> {
    await open(page, controlsOf(prj.id));
    await formHydrated(requestForm(page).getByRole('button', { name: 'Request', exact: true }));
  }

  async function requestCash(page: Page, amount: string, purpose: string): Promise<Locator> {
    const form = requestForm(page);
    await form.locator('#amountRequested').fill(amount);
    await form.locator('#purpose').fill(purpose);
    await submit(page, form, 'Request');
    return form;
  }

  test('T-JRN-063 · J5.1 The site engineer files a daily report; it stays Draft', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await asUser(userOf(t, 'site'));
    await wide(page);
    await open(page, `${REPORTS}?new=1&project=${prj.id}#record`);
    const form = newReportForm(page);
    await expect(form).toBeVisible();
    await formHydrated(form.getByRole('button', { name: RECORD, exact: true }));
    await form.locator('#projectId').selectOption({ label: `${prj.code} — ${prj.name}` });
    await form.locator('#reportDate').fill(REPORT_DAY);
    await form.getByRole('button', { name: 'Add a row', exact: true }).click();
    await form.getByLabel('Row 1 floor', { exact: true }).fill('Level 1');
    await form.getByLabel('Row 1 trade', { exact: true }).fill('Electrical');
    await form.getByLabel('Row 1 count', { exact: true }).fill('8');
    await form.getByLabel('Row 2 floor', { exact: true }).fill('Level 1');
    await form.getByLabel('Row 2 trade', { exact: true }).fill('HVAC ducting');
    await form.getByLabel('Row 2 count', { exact: true }).fill('6');
    await form.locator('#notes').fill(REPORT_NOTES);
    await submit(page, form, RECORD);
    await expect(successOf(form)).toHaveText(`Recorded for ${REPORT_DAY}.`);

    // the write landed
    const stored = await reportsOf(t, prj.id);
    expect(stored.map((r) => [r.day, r.notes])).toEqual([[REPORT_DAY, REPORT_NOTES]]);
    const reportId = stored[0]?.id ?? '';
    expect(await manpowerOf(t, reportId)).toEqual([
      ['Level 1', 'Electrical', 8],
      ['Level 1', 'HVAC ducting', 6],
    ]);

    // shown straight away on the firm list, and after a reload
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      const rows = await reportRows(page);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.[0]).toMatch(dayLabel('Tue', 29, 'Sep'));
      expect(rows[0]?.slice(1, 3)).toEqual([prj.code, '14']);
    }

    // and on the project's Site tab: the report is "Draft · 14" (CF-PO-18)
    await open(page, siteOf(prj.id));
    await expect(section(page, `Latest report — ${REPORT_DAY}`)).toHaveCount(1);
    await expect(section(page, `Latest report — ${REPORT_DAY}`)).toContainText('14 on site.');
    const mine = section(page, 'All reports for this project').locator('tbody tr').filter({ hasText: REPORT_DAY });
    await expect(mine).toHaveCount(1);
    await expectNotThrottled(page);
    await bug('CF-PO-18', {
      symptom: async () => {
        await expect(mine.locator('.pill')).toHaveText('Draft');
        await expect(section(page, `Latest report — ${REPORT_DAY}`).locator('.pill')).toHaveText('Draft');
        expect(stored[0]?.submitted).toBe(false);
        await open(page, REPORTS);
        expect((await reportRows(page))[0]?.[3]).toBe('Draft');
      },
      fixed: async () => {
        // a report is a draft until it is filed: the button on its row files it (POST .../daily-reports/:id/submit)
        await expect(mine.locator('.pill')).toHaveText('Draft');
        expect(stored[0]?.submitted).toBe(false);
        await elementHydrated(mine.getByRole('button', { name: 'File this report', exact: true }));
        await press(page, mine.getByRole('button', { name: 'File this report', exact: true }));
        // shown straight away, and after a reload, on the row and in Latest report, and stored as filed
        for (const reloaded of [false, true]) {
          if (reloaded) await page.reload();
          await expect(mine.locator('.pill')).toHaveText('Filed');
          await expect(section(page, `Latest report — ${REPORT_DAY}`).locator('.pill')).toHaveText('Filed');
          await expect(mine.getByRole('button', { name: 'File this report', exact: true })).toHaveCount(0);
        }
        expect((await reportsOf(t, prj.id)).map((r) => [r.day, r.submitted])).toEqual([[REPORT_DAY, true]]);
        await open(page, REPORTS);
        expect((await reportRows(page))[0]?.[3]).toBe('Filed');
      },
    });
  });

  test('T-JRN-064 · J5.2 Hand-off: a blocking issue reaches the PM\'s Overview', async ({ asUser }) => {
    const site = await asUser(userOf(t, 'site'));
    await wide(site);
    await open(site, siteOf(prj.id));
    const raise = formHaving(site, '#title');
    await formHydrated(raise.getByRole('button', { name: 'Raise issue', exact: true }));
    await raise.locator('#title').fill(ISSUE);
    await raise.locator('#severity').selectOption({ label: 'Stops work' });
    await submit(site, raise, 'Raise issue');
    await expect(successOf(raise)).toHaveText('Issue raised.');
    for (const reloaded of [false, true]) {
      if (reloaded) await site.reload();
      const row = section(site, 'Open site issues').locator('tbody tr').filter({ hasText: ISSUE });
      await expect(row).toHaveCount(1);
      await expect(row.locator('.pill')).toHaveText('Stops work');
    }
    const stored = await issuesOf(t, prj.id);
    expect(stored.map((i) => [i.title, i.severity, i.resolvedOn])).toEqual([[ISSUE, 'blocking', null]]);
    expect(stored[0]?.raisedBy).toBe(await principalId(t, userOf(t, 'site')));

    // the next role sees it: the manager's Overview, "Site this week"
    const manager = await asUser(userOf(t, 'manager'));
    for (const reloaded of [false, true]) {
      if (reloaded) await manager.reload();
      else await open(manager, `/projects/${prj.id}`);
      const week = card(manager, 'Site this week');
      await expect(week).toHaveCount(1);
      await expect(week.locator('p.issues-line')).toHaveText(`1 open issue · 1 blocking: ${ISSUE}`);
    }
    await expectNotThrottled(manager);
  });

  test('T-JRN-065 · J5.3 Imprest request reaches the sanctioning manager', { tag: ['@bug'] }, async ({ asUser }) => {
    const site = await asUser(userOf(t, 'site'));
    await wide(site);
    await openControls(site);
    const form = await requestCash(site, '15000', PURPOSE);
    await expect(successOf(form)).toHaveText('Requested.');
    for (const reloaded of [false, true]) {
      if (reloaded) await site.reload();
      await expect(ledgerRow(site, PURPOSE)).toHaveCount(1);
      await expect(statusPill(site, PURPOSE)).toHaveText('Waiting for approval');
      await expect(ledgerCell(ledgerRow(site, PURPOSE), 'Requested')).toHaveText(money('15,000.00'));
    }
    const stored = (await imprestsOf(t, prj.id)).filter((i) => i.purpose === PURPOSE);
    expect(stored.map((i) => [i.requested, i.status, i.version, i.requestedBy])).toEqual([['1500000', 'requested', 1, await principalId(t, userOf(t, 'site'))]]);
    requestId = stored[0]?.id ?? '';

    // finance: the imprest page lists it, with the Sanction control
    const finance = await asUser(userOf(t, 'finance'));
    await wide(finance);
    await open(finance, controlsOf(prj.id));
    await expect(statusPill(finance, PURPOSE)).toHaveText('Waiting for approval');
    // the Sanction control is today's: J-12's fix puts the sanction through a chain, whose controls are unobserved
    if (isOpen('J-12')) await expect(ledgerRow(finance, PURPOSE).getByRole('button', { name: 'Sanction', exact: true })).toBeVisible();
    else await expect(ledgerRow(finance, PURPOSE).locator('form button[type="submit"]')).toHaveCount(1);

    // and /approvals, read as the director: N-01, N-02 and RPT-B-1 each still change what finance
    // sees there, and this half is about J-12 only (rule 27). The page rendered
    // (its h1) before anything is said to be missing from it
    const director = await asUser(userOf(t, 'director'));
    await open(director, '/approvals');
    await expect(director.locator('main header.pgh h1.pt')).toHaveText('Approvals');
    await expectNotThrottled(director);
    await bug('J-12', {
      symptom: async () => {
        await expect(director.locator('main .empty .es-h')).toHaveText('Nothing is waiting');
        await expect(director.getByText(PURPOSE)).toHaveCount(0);
      },
      fixed: async () => {
        await expect(director.getByRole('table', { name: 'Waiting for you' }).getByText(PURPOSE)).toHaveCount(1);
      },
    });
  });

  test('T-JRN-066 · J5.4 Finance sanctions a reduced amount', async ({ asUser }) => {
    const finance = await asUser(userOf(t, 'finance'));
    await wide(finance);
    await open(finance, controlsOf(prj.id));
    const form = ledgerRow(finance, PURPOSE).locator('form');
    // J-12 open: the "Sanction" button. Closed: J-12's fix may rename or add steps, so the row's one submit is pressed
    // (UNOBSERVED: the fixed form itself)
    const sanction = isOpen('J-12') ? form.getByRole('button', { name: 'Sanction', exact: true }) : form.locator('button[type="submit"]');
    await expect(sanction).toHaveCount(1);
    await formHydrated(sanction);
    await form.locator('input[name="amountSanctioned"]').fill('12000');
    await press(finance, sanction);
    const stored = await imprestRow(t, requestId);
    await expect(statusPill(finance, PURPOSE)).toHaveText('Sanctioned');
    expect([stored.status, stored.sanctioned, stored.version, stored.sanctionedBy]).toEqual(['sanctioned', '1200000', 2, await principalId(t, userOf(t, 'finance'))]);

    // site reloads: the request beside what was sanctioned
    const site = await asUser(userOf(t, 'site'));
    await wide(site);
    for (const reloaded of [false, true]) {
      if (reloaded) await site.reload();
      else await open(site, controlsOf(prj.id));
      const row = ledgerRow(site, PURPOSE);
      await expect(statusPill(site, PURPOSE)).toHaveText('Sanctioned');
      await expect(ledgerCell(row, 'Requested')).toHaveText(money('15,000.00'));
      await expect(ledgerCell(row, 'Sanctioned')).toHaveText(money('12,000.00'));
      await expect(row.getByRole('button', { name: 'Reconcile', exact: true })).toBeVisible();
    }
    await expectNotThrottled(site);
  });

  test('T-JRN-067 · J5.5 The requester sanctions their own imprest', { tag: ['@bug'] }, async ({ asUser }) => {
    const own = 'Cash for the wet-lab crew, week 40';
    const site = await asUser(userOf(t, 'site'));
    await wide(site);
    await openControls(site);
    await requestCash(site, '40000', own);
    await expect(ledgerRow(site, own)).toHaveCount(1);
    const form = ledgerRow(site, own).locator('form');
    const sanction = form.getByRole('button', { name: 'Sanction', exact: true });
    // the row is drawn (above), so the count is the control's: one today, and a fix may not draw it for the requester
    const offered = await sanction.count();
    expect(offered).toBeLessThanOrEqual(1);
    if (offered === 1) {
      await formHydrated(sanction);
      await press(site, sanction);
    }
    const stored = (await imprestsOf(t, prj.id)).find((i) => i.purpose === own);
    expect(stored).toBeDefined();
    await expectNotThrottled(site);
    // J-12 and RPT-C-6 (nothing separates the requester from the sanctioner) and RPT-B-1 (no route checks a role) all bear on
    // this answer: today's exact answer while all are open; once any is closed, what every fix shares (rule 24)
    await bugJoint(['J-12', 'RPT-C-6', 'RPT-B-1'], {
      today: async () => {
        expect(offered).toBe(1);
        await expect(statusPill(site, own)).toHaveText('Sanctioned');
        await expect(ledgerCell(ledgerRow(site, own), 'Sanctioned')).toHaveText(money('40,000.00'));
        expect([stored?.status, stored?.sanctioned]).toEqual(['sanctioned', '4000000']);
        expect(stored?.sanctionedBy).toBe(stored?.requestedBy);
      },
      shared: async () => {
        // either no Sanction control is drawn on one's own request, or the one press is refused FORBIDDEN (the wording
        // "someone else needs to sanction this" waits for the fix); in both, nothing was sanctioned
        if (offered === 1) await expectFormForbidden(form);
        expect([stored?.status, stored?.sanctioned, stored?.sanctionedBy]).toEqual(['requested', null, null]);
      },
    });
  });

  test('T-JRN-068 · J5.6 An imprest request cannot be declined', { tag: ['@bug'] }, async ({ asUser }) => {
    const third = 'Petty cash for packing tape and gloves';
    expectStatus(
      await asApi(userOf(t, 'site')).post(`${SITEOPS}/imprest`, { projectId: prj.id, purpose: third, amountRequested: '500000' }),
      201,
      'request the third imprest',
    );
    const finance = await asUser(userOf(t, 'finance'));
    await wide(finance);
    await open(finance, controlsOf(prj.id));
    const row = ledgerRow(finance, third);
    await expect(row.getByRole('button', { name: 'Sanction', exact: true })).toBeVisible();
    await expectNotThrottled(finance);
    await bug('CF-PO-19', {
      symptom: async () => {
        await expect(row.getByRole('button', { name: 'Decline', exact: true })).toHaveCount(0);
      },
      fixed: async () => {
        await row.getByLabel('Reason').fill('Not needed this week');
        await press(finance, row.getByRole('button', { name: 'Decline', exact: true }));
        await finance.reload();
        await expect(statusPill(finance, third)).toHaveText('Declined');
      },
    });
  });

  test('T-JRN-069 · J5.7 Reconcile what was spent', async ({ asUser }) => {
    const site = await asUser(userOf(t, 'site'));
    await wide(site);
    await open(site, controlsOf(prj.id));
    const form = ledgerRow(site, PURPOSE).locator('form');
    await formHydrated(form.getByRole('button', { name: 'Reconcile', exact: true }));
    await form.locator('input[name="amountReconciled"]').fill('11450');
    await press(site, form.getByRole('button', { name: 'Reconcile', exact: true }));
    for (const reloaded of [false, true]) {
      if (reloaded) await site.reload();
      const row = ledgerRow(site, PURPOSE);
      await expect(statusPill(site, PURPOSE)).toHaveText('Reconciled');
      await expect(ledgerCell(row, 'Requested')).toHaveText(money('15,000.00'));
      await expect(ledgerCell(row, 'Sanctioned')).toHaveText(money('12,000.00'));
      await expect(ledgerCell(row, 'Reconciled')).toHaveText(money('11,450.00'));
      await expect(ledgerCell(row, 'Action')).toHaveText('closed');
    }
    const stored = await imprestRow(t, requestId);
    expect([stored.status, stored.reconciled, stored.version, stored.reconciledBy]).toEqual(['reconciled', '1145000', 3, await principalId(t, userOf(t, 'site'))]);
    reconciled = true;
    await expectNotThrottled(site);
  });

  test('T-JRN-070 · J5.8 The weekly roll-up never renders', { tag: ['@bug'] }, async ({ asUser }) => {
    const manager = await asUser(userOf(t, 'manager'));
    await open(manager, siteOf(prj.id));
    await expect(manager.locator('main header.pgh h1.pt')).toHaveText('Site');
    await expect(section(manager, `Latest report — ${REPORT_DAY}`)).toHaveCount(1);
    await expectNotThrottled(manager);
    await bug('CF-PO-17', {
      symptom: async () => {
        await expect(section(manager, 'This week')).toHaveCount(0);
      },
      fixed: async () => {
        // the page reads the CURRENT week; the report of this journey (filed above) is in a past one, so this week has none
        await expectThisWeek(manager, currentWeek(), { days: [], personDays: 0, byTrade: null });
      },
    });
  });

  test('T-JRN-071 · J5.9 Imprest appears in no report or project figure', { tag: ['@bug'] }, async ({ asUser }) => {
    // Reports needs the reports module and view_analytics, which the manager holds neither of (rule 27): the director reads it
    const director = await asUser(userOf(t, 'director'));
    await open(director, '/reports');
    await expect(director.locator('main header.pgh h1.pt')).toHaveText('Reports');
    const reportsText = (await director.locator('main').textContent()) ?? '';
    const manager = await asUser(userOf(t, 'manager'));
    await open(manager, `/projects/${prj.id}`);
    const week = card(manager, 'Site this week');
    // money in and out needs Payments and Client billing, which the manager does not both hold: the director reads it
    await open(director, `/projects/${prj.id}`);
    const cash = card(director, 'Money in and out');
    await expect(week).toHaveCount(1);
    await expect(cash).toHaveCount(1);
    await expect(week.locator('p.issues-line')).toHaveText(`1 open issue · 1 blocking: ${ISSUE}`);
    const weekText = (await week.textContent()) ?? '';
    const cashText = (await cash.textContent()) ?? '';
    await expectNotThrottled(manager);
    await bug('J-14', {
      symptom: async () => {
        for (const text of [reportsText, weekText, cashText]) {
          expect(text).not.toMatch(/imprest/i);
          expect(text).not.toContain('11,450');
          expect(text).not.toContain('12,000');
        }
      },
      fixed: async () => {
        // the wording waits for the fix: the reconciled figure appears in the week's site summary (once T-JRN-069 reconciled)
        if (reconciled) expect(weekText).toContain('₹11,450.00');
        else expect(weekText).not.toContain('₹11,450.00');
      },
    });
  });
});

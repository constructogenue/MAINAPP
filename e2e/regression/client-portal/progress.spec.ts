import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { isoDate } from '../support/ids';
import { briefRead, db, stagesVersion } from '../support/db';
import { expectStatus } from '../support/api';
import { GROUND_CARPENTER, dpr } from '../site/_helpers';
import {
  CO03,
  CP,
  asClient,
  bugJoint,
  clientLogin,
  coRow,
  expectApiNotThrottled,
  expectNoCrash,
  makeProject,
  open,
  projectUrl,
  staff,
  staffDecide,
  statNote,
  statValue,
  waitingCO,
  type PortalProject,
} from './_helpers';

/** T-CP-006 to 009, 052 to 054: Progress (`/projects/[id]`, SCR-004, CTL-333 to 335) and the bar. */

const ELIZABETH = 'elizabeth.kuriakose@anuvanshik-lifesciences.example';

test('T-CP-006 · Progress renders the project\'s figures', async ({ asUser }) => {
  const anu = await db.one(
    `SELECT p.id::text AS id, p.tenant_id::text AS tenant_id, p.name, p.original_value::text AS original_value, t.legal_name AS firm
       FROM projects.projects p JOIN tenancy.tenants t ON t.id = p.tenant_id
      WHERE t.slug = 'bhitarang-interiors' AND p.code = 'ANU-01'`,
  );
  const id = String(anu['id']);
  const tid = String(anu['tenant_id']);
  // the client counts the days the site FILED, not its drafts (RPT-A-8)
  const days = Number(await db.value(`SELECT count(*)::int FROM siteops.daily_reports WHERE tenant_id = $1 AND project_id = $2 AND submitted`, [tid, id]));
  const drawings = Number(await db.value(`SELECT count(*)::int FROM projects.gfc_drawings WHERE tenant_id = $1 AND project_id = $2 AND status = 'active'`, [tid, id]));
  const measured = Number(await db.value(`SELECT count(*)::int FROM siteops.measurement_records WHERE tenant_id = $1 AND project_id = $2`, [tid, id]));
  const last = await db.value(`SELECT max(report_date)::text FROM siteops.daily_reports WHERE tenant_id = $1 AND project_id = $2 AND submitted`, [tid, id]);
  // ANU-01 is ₹6,40,00,000 in the seed, with CO-01 client_approved at −₹18,500 and an agreement nobody signed. The portal's
  // Contract value is what was agreed plus approved variations (CF-PTL-08 / RPT-F-9), asserted in the joint block below.
  expect(String(anu['original_value'])).toBe('6400000000');

  const page = await asUser(ELIZABETH, 'client-portal');
  await open(page, projectUrl(id));
  await expect(page.getByRole('heading', { level: 1, name: 'Progress' })).toBeVisible();
  await expect(page.locator('.p-head b')).toHaveText('Anuvanshik Life Sciences Private Limited');
  await expect(page.locator('.p-head small')).toHaveText(`${String(anu['name'])} · by ${String(anu['firm'])}`);
  // the Design tab carries what the design team sent the client (J-08)
  await expect(page.locator('nav.ptabs a')).toHaveText(['Progress', 'Design', 'Variations', 'Documents', 'Billing']);
  await expect(statValue(page, 'Days reported')).toHaveText(String(days));
  await expect(statNote(page, 'Drawings issued')).toHaveText('current revisions');
  await expect(statValue(page, 'Drawings issued')).toHaveText(String(drawings));
  await expect(statValue(page, 'Measurements signed')).toHaveText(String(measured));
  await expect(statNote(page, 'Measurements signed')).toHaveText('jointly recorded on site');
  await expect(statNote(page, 'Days reported')).toHaveText(last === null ? 'nothing reported yet' : `last on ${String(last)}`);
  await expect(page.getByRole('heading', { name: 'Milestones' })).toBeVisible();
  await expect(statNote(page, 'Milestones reached')).toHaveText('Milestones are not shared with the portal yet.');
  // the API items carry the same figures
  const items = (await asClient(ELIZABETH).get<{ items: PortalProject[] }>(`${CP}/projects`)).body.items;
  expect(items).toHaveLength(1);
  const item = items[0];
  expect([item?.reportedDays, item?.drawingsIssued, item?.measurementsRecorded]).toEqual([days, drawings, measured]);
  // ANU-01's agreement is a draft, so what the client agreed is still the project's own: the original less CO-01.
  await bugJoint(['CF-PTL-08', 'RPT-F-9'], {
    today: async () => {
      await expect(statValue(page, 'Contract value')).toHaveText('₹6,40,00,000.00');
      await expect(statNote(page, 'Contract value')).toHaveText('as signed');
      expect(item?.contractValue).toBe('6400000000');
    },
    shared: async () => {
      // what every fix shares: a contract value is drawn, and the API answered 200 with the project
      await expect(statValue(page, 'Contract value')).not.toHaveText('—');
      expect(item?.id).toBe(id);
    },
    // both closed: the original less CO-01 (−₹18,500.00)
    fixed: async () => {
      await expect(statValue(page, 'Contract value')).toHaveText('₹6,39,81,500.00');
      await expect(statNote(page, 'Contract value')).toHaveText('including approved variations');
    },
  });
});

test('T-CP-007 · Progress for a project with no site reports and no value', async ({ tenant, asUser, testId }) => {
  const pc = await makeProject(tenant, testId, { original: null });
  const cm = await clientLogin(tenant, [pc], testId, { local: 'procurement' });
  const page = await asUser(cm.email, 'client-portal');
  await open(page, projectUrl(pc.id));
  await expect(page.locator('.pgh .ps')).toHaveText('Nothing reported from site yet');
  await expect(statValue(page, 'Days reported')).toHaveText('0');
  await expect(statNote(page, 'Days reported')).toHaveText('nothing reported yet');
  await expect(statValue(page, 'Contract value')).toHaveText('—');
  await expect(statNote(page, 'Contract value')).toHaveText('not recorded yet');
  // read once the page has replaced its loading view, or the absence is the skeleton's
  await expect(page.locator('[aria-busy="true"]:visible'), 'the page, not its loading view').toHaveCount(0);
  expect(await page.locator('body').innerText()).not.toContain('₹0.00');
  expect(await db.value(`SELECT original_value FROM projects.projects WHERE tenant_id = $1 AND id = $2`, [tenant.id, pc.id])).toBeNull();
});

test('T-CP-008 · The project tabs navigate and mark the current one', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const page = await asUser(ca.email, 'client-portal');
  await open(page, projectUrl(pa.id));
  const nav = page.locator('nav[aria-label="Project"]');
  const expected: Array<[string, string]> = [
    ['Progress', `/projects/${pa.id}`],
    ['Variations', `/projects/${pa.id}/variations`],
    ['Documents', `/projects/${pa.id}/documents`],
    ['Billing', `/projects/${pa.id}/billing`],
  ];
  for (const [label, path] of expected) {
    await nav.getByRole('link', { name: label, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page.getByRole('heading', { level: 1, name: label })).toBeVisible();
    // the current tab alone carries aria-current
    await expect(nav.locator('a[aria-current="page"]')).toHaveCount(1);
    await expect(nav.locator('a[aria-current="page"]')).toHaveText(label);
  }
  await expectApiNotThrottled();
});

test('T-CP-009 · The client bar: disabled search, static bell, whose portal', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const page = await asUser(ca.email, 'client-portal');
  await open(page, '/');
  await expect(page.getByLabel('Search in your projects')).toBeDisabled();
  // the icon button is drawn only on narrow windows (CSS), so it is read by its class, not by role
  await expect(page.locator('header.topbar button.search-btn[aria-label="Search"]')).toBeDisabled();
  await expect(page.locator('header.topbar .bell')).toHaveAttribute('aria-label', 'Notifications, 0 unread');
  await expect(page.locator('header.topbar .bell')).toHaveAttribute('role', 'img');
  await expect(page.locator('header.topbar .tenant')).toHaveText(tenant.name);
  await expect(page.locator('header.topbar summary.me')).toHaveAttribute('aria-label', 'Account menu for Rukmini Menon');
  const who = await asClient(ca.email).get<{ kind: string; organisation: string; firm: string }>('/api/v1/portal/whoami');
  expect(who.status).toBe(200);
  expect([who.body.kind, who.body.organisation, who.body.firm]).toEqual(['client', pa.clientName, tenant.name]);
});

test('T-CP-052 · Progress "Contract value" ignores an approved variation', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const admin = staff(tenant, 'admin');
  const co = await waitingCO(admin, pa.id, { ...CO03, number: 'CO-13' });
  const page = await asUser(ca.email, 'client-portal');
  await open(page, projectUrl(pa.id));
  await expect(statValue(page, 'Contract value')).toHaveText('₹6,40,00,000.00');
  await open(page, projectUrl(pa.id, 'variations'));
  await expect(page.locator('div.variation').filter({ hasText: 'CO-13' }).getByText('added to your contract value')).toBeVisible();
  // the client's own decision cannot be saved (CF-PTL-01), so the staff decide route records it
  // recording a client's decision needs `record_client_decision`, a director's (RPT-C-28)
  await staffDecide(staff(tenant, 'director'), co, 'approve', 'By email, 28/09/2026', staff(tenant, 'site'));
  await open(page, projectUrl(pa.id));
  expect((await coRow(tenant.id, co.id)).state).toBe('client_approved');
  expect(await db.value(`SELECT original_value::text FROM projects.projects WHERE tenant_id = $1 AND id = $2`, [tenant.id, pa.id])).toBe('6400000000');
  // CF-PTL-08 and RPT-F-9 are one line (`client-view.ts:63`), so either fix changes the figure (rule 24). Today's exact
  // figure only while both are open; otherwise what every fix shares: the new total is on the screen, as the log expects
  // (the current value, or original and current side by side).
  await bugJoint(['CF-PTL-08', 'RPT-F-9'], {
    today: async () => {
      await expect(statValue(page, 'Contract value')).toHaveText('₹6,40,00,000.00');
      await expect(statNote(page, 'Contract value')).toHaveText('as signed');
    },
    shared: async () => {
      await expect(page.locator('.stats')).toContainText('₹6,40,47,200.00');
    },
  });
});

test('T-CP-053 · Progress shows original_value, not the signed agreement\'s value', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const admin = staff(tenant, 'admin');
  expectStatus(await admin.put(`/api/v1/design-build/agreement/projects/${pa.id}`, { contractValuePaise: '300000000' }), 200, 'record the agreement');
  // not until it is signed: a draft is what staff are working on, and it is not a client's contract value
  {
    const draftPage = await asUser(ca.email, 'client-portal');
    await open(draftPage, projectUrl(pa.id));
    await expect(statValue(draftPage, 'Contract value')).toHaveText('₹6,40,00,000.00');
    await draftPage.close();
  }
  expectStatus(await admin.put(`/api/v1/design-build/agreement/projects/${pa.id}/stages`, { expectedStagesVersion: await stagesVersion(pa.id), stages: [{ name: 'On signing', shareBp: 10000 }] }), 200, 'set the payment stages');
  // the agreement is signed, so "the signed agreement's value" is literally that
  expectStatus(await admin.post(`/api/v1/design-build/agreement/projects/${pa.id}/status`, { status: 'signed', signedOn: isoDate(-1) }), 200, 'sign the agreement');
  expect(await db.value(`SELECT status FROM projects.commercial_agreements WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, pa.id])).toBe('signed');
  expect(await db.value(`SELECT contract_value_paise::text FROM projects.commercial_agreements WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, pa.id])).toBe('300000000');
  expect(await db.value(`SELECT original_value::text FROM projects.projects WHERE tenant_id = $1 AND id = $2`, [tenant.id, pa.id])).toBe('6400000000');
  const page = await asUser(ca.email, 'client-portal');
  await open(page, projectUrl(pa.id));
  // CF-PRJ-07's Expected names only the staff surfaces; the portal's figure is `client-view.ts:63`, which is RPT-F-9's and
  // CF-PTL-08's. So (rule 24) today's figure only while all three are open; once any closes, only what every fix shares
  // (the page draws a contract value and the stored rows are untouched); with all closed, the signed agreement's value.
  await bugJoint(['CF-PRJ-07', 'RPT-F-9', 'CF-PTL-08'], {
    today: async () => {
      await expect(statValue(page, 'Contract value')).toHaveText('₹6,40,00,000.00');
      await expect(statNote(page, 'Contract value')).toHaveText('as signed');
    },
    shared: async () => {
      await expectNoCrash(page);
      await expect(statValue(page, 'Contract value')).not.toHaveText('—');
      expect(await db.value(`SELECT contract_value_paise::text FROM projects.commercial_agreements WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, pa.id])).toBe('300000000');
      expect(await db.value(`SELECT original_value::text FROM projects.projects WHERE tenant_id = $1 AND id = $2`, [tenant.id, pa.id])).toBe('6400000000');
    },
    fixed: async () => {
      await expect(statValue(page, 'Contract value')).toHaveText('₹30,00,000.00');
    },
  });
});

test('T-CP-059 · Days reported and its "last on" date move when the site files a report, and not before', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const site = staff(tenant, 'site');
  const [older, newer] = [isoDate(-3), isoDate(-2)] as const;
  const first = await dpr(site, pa.id, older, [GROUND_CARPENTER]);
  const second = await dpr(site, pa.id, newer, [GROUND_CARPENTER]);
  const client = asClient(ca.email);
  const seen = async (): Promise<{ reportedDays: number; lastReportOn: string | null }> => {
    const item = (await client.get<{ items: PortalProject[] }>(`${CP}/projects`)).body.items.find((i) => i.id === pa.id);
    return { reportedDays: item?.reportedDays ?? -1, lastReportOn: item?.lastReportOn ?? null };
  };
  const page = await asUser(ca.email, 'client-portal');
  // two drafts: the site has written them, and has not filed them, so the client is told of nothing
  await open(page, projectUrl(pa.id));
  await expect(statValue(page, 'Days reported')).toHaveText('0');
  await expect(statNote(page, 'Days reported')).toHaveText('nothing reported yet');
  expect(await seen()).toEqual({ reportedDays: 0, lastReportOn: null });
  // the older one is filed
  expectStatus(await site.post(`/api/v1/siteops/daily-reports/${first.id}/submit`, {}), 200, 'file the first report');
  expect(await db.value(`SELECT submitted FROM siteops.daily_reports WHERE tenant_id = $1 AND id = $2`, [tenant.id, first.id])).toBe(true);
  for (const reloaded of [false, true]) {
    await open(page, projectUrl(pa.id));
    if (reloaded) await page.reload();
    await expect(statValue(page, 'Days reported')).toHaveText('1');
    await expect(statNote(page, 'Days reported')).toHaveText(`last on ${older}`);
  }
  expect(await seen()).toEqual({ reportedDays: 1, lastReportOn: older });
  // the newer one is filed: the count and the date move again
  expectStatus(await site.post(`/api/v1/siteops/daily-reports/${second.id}/submit`, {}), 200, 'file the second report');
  for (const reloaded of [false, true]) {
    await open(page, projectUrl(pa.id));
    if (reloaded) await page.reload();
    await expect(statValue(page, 'Days reported')).toHaveText('2');
    await expect(statNote(page, 'Days reported')).toHaveText(`last on ${newer}`);
  }
  expect(await seen()).toEqual({ reportedDays: 2, lastReportOn: newer });
  await expectApiNotThrottled();
});

test('T-CP-054 · The client portal has no design surface', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const designer = staff(tenant, 'designer');
  expectStatus(await designer.put(`/api/v1/design-build/brief/projects/${pa.id}`, { ...(await briefRead(pa.id)), scopeSummary: 'Level 3 pathology lab, ten rooms' }), 200, 'save the brief');
  const briefs = expectStatus(await designer.get<{ items: Array<{ id: string }> }>(`/api/v1/design-build/brief/projects/${pa.id}`), 200, 'list briefs').items;
  expect(briefs).toHaveLength(1);
  expectStatus(await designer.post(`/api/v1/design-build/brief/${briefs[0]?.id ?? ''}/status`, { status: 'issued' }), 200, 'issue the brief');
  const made = expectStatus(await designer.post<{ id: string }>(`/api/v1/design-build/deliverables/projects/${pa.id}`, { name: 'Level 3 layout plan' }), 201, 'add a deliverable');
  expectStatus(await designer.post(`/api/v1/design-build/deliverables/${made.id}/submit`, {}), 200, 'submit the deliverable');
  expect(await db.value(`SELECT status FROM projects.design_deliverables WHERE tenant_id = $1 AND id = $2`, [tenant.id, made.id])).toBe('submitted');
  expect(await db.value(`SELECT status FROM projects.client_briefs WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, pa.id])).toBe('issued');

  const page = await asUser(ca.email, 'client-portal');
  await open(page, projectUrl(pa.id));
  await bug('J-08', {
    symptom: async () => {
      await expect(page.locator('nav.ptabs a')).toHaveText(['Progress', 'Variations', 'Documents', 'Billing']);
      const text = await page.locator('body').innerText();
      expect(text).not.toContain('Level 3 layout plan');
      expect(text).not.toContain('Level 3 pathology lab, ten rooms');
    },
    fixed: async () => {
      // the Design tab lists the deliverable out for review, with approve and ask for a revision
      await page.locator('nav.ptabs').getByRole('link', { name: 'Design', exact: true }).click();
      await expect(page.getByText('Level 3 layout plan')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Ask for a revision', exact: true })).toBeVisible();
    },
  });
});

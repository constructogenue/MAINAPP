import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { attachSignedApproval } from '../support/evidence';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';

// "Record the decision" is drawn for `record_client_decision`, a director's by default (RPT-C-28), so the staff
// screens these rows read run as the director rather than the administrator.
import {
  SIGNATORY,
  VO1,
  card,
  clientLogin,
  coByNumber,
  coRow,
  decideCO,
  decideForm,
  fillDecision,
  fillRaise,
  listCOs,
  makeProject,
  openRaise,
  pagePath,
  PROJECTS,
  sendForm,
  statDelta,
  statValue,
  submitAndWait,
  waitingCO,
  type ProjectWire,
} from './_helpers';
import { settleChain } from '../support/decisions';

/** T-CO: contract-value arithmetic, and the staff side of a decision taken in the client portal. */

const portalDecide = (projectId: string, changeOrderId: string): string =>
  `/api/v1/portal/client/projects/${projectId}/variations/${changeOrderId}/decide`;

async function raiseInUi(page: Page, projectId: string, v: { number: string; title: string; costImpact: string }): Promise<void> {
  const form = await openRaise(page, projectId);
  await fillRaise(form, v);
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(form.locator('.notice[role="note"]')).toHaveText(`${v.number} raised as a draft.`);
}

test('T-CO-035 · Flow: raise, send, approve, and the credit reduces the contract to the paisa', async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('director');
  await raiseInUi(page, p1.id, { number: 'VO-01', title: VO1.title, costImpact: '4,72,000' });
  await raiseInUi(page, p1.id, { number: 'VO-02', title: 'Omit carpet tiles – pantry', costImpact: '-85,500.50' });

  await page.goto(pagePath(p1.id));
  for (const n of ['VO-01', 'VO-02']) {
    const form = await sendForm(page, n);
    await submitAndWait(page, form.getByRole('button', { name: 'Send for review' }));
    await expect(card(page, n).locator('.pill')).toHaveText('In review');
  }
  // through the firm's review, and with the client (J-12)
  for (const co of (await listCOs(apiAs('admin'), p1.id)).items) await settleChain(tenant, 'change_order', co.id);
  await page.reload();
  for (const n of ['VO-01', 'VO-02']) await expect(card(page, n).locator('.pill')).toHaveText('Waiting for client');
  // the client's signed approvals, attached by site; the form names the newest attached as its evidence (RPT-C-28)
  for (const co of (await listCOs(apiAs('admin'), p1.id)).items) await attachSignedApproval(apiAs('site'), co);
  await page.reload();
  for (const n of ['VO-01', 'VO-02']) {
    const form = await decideForm(page, n);
    await fillDecision(form, 'approve', SIGNATORY);
    await submitAndWait(page, form.getByRole('button', { name: 'Record the decision' }));
    await expect(card(page, n).locator('.pill')).toHaveText('Signed off');
  }

  const check = async (): Promise<void> => {
    // 1200000000 + 47200000 − 8550050 = 1238649950
    await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,23,86,499.50');
    await expect(statDelta(page, 'Contract, with signed-off variations')).toHaveText('2 signed off');
  };
  await check();
  expect((await listCOs(apiAs('admin'), p1.id)).contract).toEqual({
    original: '1200000000',
    current: '1238649950',
    approvedVariations: 2,
    pendingVariations: 0,
  });
  await page.reload();
  await check();
  // both rows are client_approved, each at version 3 (raised 1, sent 2, decided 3)
  for (const n of ['VO-01', 'VO-02']) {
    const row = await coByNumber(p1.id, n);
    expect(row['state'], n).toBe('client_approved');
    // raised, sent, through the review, decided
    expect(row['version'], n).toBe(4);
  }
});

test('T-CO-052 · Staff side: a client\'s portal approval never reaches staff', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await waitingCO(apiAs('admin'), p1.id, VO1);
  expect(vo1.version).toBe(2);
  const client = await clientLogin(tenant, p1.id, testId);
  const res = await api(client.email).post<{ state?: string; code?: string }>(portalDecide(p1.id, vo1.id), {
    decision: 'approve',
    signedBy: 'Rajesh Iyer',
    expectedVersion: 2,
  });
  const row = await coRow(vo1.id);
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  await expectNotThrottled(page);
  await bug(['CF-PTL-01', 'RPT-F-8'], {
    symptom: async () => {
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('INTERNAL');
      expect([row['state'], row['version']]).toEqual(['pending_client', 2]);
      await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Waiting for client');
      await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,20,00,000.00');
    },
    fixed: async () => {
      expect(res.status).toBe(200);
      expect(row['state']).toBe('client_approved');
      await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Signed off');
      await expect(card(page, 'VO-01').locator('p.muted')).toContainText('Rajesh Iyer');
      await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,24,72,000.00');
    },
  });
});

test('T-CO-054 · An approved variation never reaches the project\'s contract value', { tag: ['@bug'] }, async ({ tenant, as, asUser, apiAs, testId }) => {
  const admin = apiAs('admin');
  const p1 = await makeProject(tenant, testId);
  // recorded by the director, who holds `record_client_decision` (RPT-C-28)
  await decideCO(apiAs('director'), await waitingCO(admin, p1.id, VO1), 'approve', apiAs('site'));
  const client = await clientLogin(tenant, p1.id, testId);
  const project = expectStatus(await admin.get<ProjectWire>(`${PROJECTS}/${p1.id}`), 200, 'read P1');
  const portal = expectStatus(
    await api(client.email).get<{ items: Array<{ id: string; contractValue: string | null }> }>('/api/v1/portal/client/projects'),
    200,
    'portal projects',
  );
  const portalP1 = portal.items.filter((i) => i.id === p1.id);
  expect(portalP1).toHaveLength(1);

  const staff = await as('director');
  // Variations itself reads the derived value
  await staff.goto(pagePath(p1.id));
  await expect(statValue(staff, 'Contract, with signed-off variations')).toHaveText('₹1,24,72,000.00');
  const headerLine = staff.locator('header.pgh p.ps .nowrap');
  const headerText = (await headerLine.textContent()) ?? '';
  // the Overview's first tile (contract · ordered · billed)
  await staff.goto(`/projects/${p1.id}`);
  const overview = staff.locator('main .tile').filter({ hasText: 'Ordered and billed' });
  await expect(overview).toHaveCount(1);
  const overviewText = (await overview.textContent()) ?? '';
  // the Projects list's Contract column, narrowed to P1 by search
  await staff.goto(`/projects?q=${encodeURIComponent(p1.code)}`);
  const listRow = staff.locator('main').locator('tr, li').filter({ has: staff.getByRole('link', { name: p1.code, exact: true }) });
  await expect(listRow).toHaveCount(1);
  const listText = (await listRow.textContent()) ?? '';
  // the client portal's Progress
  const cp = await asUser(client.email, 'client-portal');
  await cp.goto(`/projects/${p1.id}`);
  await expectNotThrottled(cp);
  const portalValue = cp.locator('.stat').filter({ has: cp.locator('.l').getByText('Contract value', { exact: true }) }).locator('.v');
  await expect(portalValue).toBeVisible();
  const portalText = (await portalValue.textContent()) ?? '';

  await bug(['RPT-F-9', 'CF-PTL-08'], {
    symptom: async () => {
      expect(headerText).toBe('contract ₹1,20,00,000.00');
      expect(overviewText).toContain('₹1,20,00,000.00');
      expect(overviewText).not.toContain('₹1,24,72,000.00');
      expect(listText).toContain('₹1,20,00,000.00');
      expect(listText).not.toContain('₹1,24,72,000.00');
      expect(portalText).toBe('₹1,20,00,000.00');
      expect(project.originalValue).toBe('1200000000');
      expect(portalP1[0]?.contractValue).toBe('1200000000');
    },
    fixed: async () => {
      for (const [where, text] of [['header', headerText], ['overview', overviewText], ['projects list', listText], ['client portal', portalText]] as const) {
        expect(text, where).toContain('₹1,24,72,000.00');
      }
      expect(portalP1[0]?.contractValue).toBe('1247200000');
    },
  });
});

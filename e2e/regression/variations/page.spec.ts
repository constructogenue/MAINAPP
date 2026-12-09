import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { terminologyRead } from '../support/db';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';

// "Record the decision" is drawn for `record_client_decision`, a director's by default (RPT-C-28), so the staff
// screens these rows read run as the director rather than the administrator.
import {
  PROVISION,
  VO1,
  SIGNATORY,
  ERROR_PAGE,
  card,
  cardNumbers,
  coPath,
  decideCO,
  daysOf,
  handOver,
  listCOs,
  makeProject,
  ownTenantOnce,
  pagePath,
  raiseCO,
  seedFourStates,
  statDelta,
  statValue,
  userOf,
  waitingCO,
} from './_helpers';

/** T-CO: the Variations page (`apps/web/app/(shell)/projects/[projectId]/change-orders/page.tsx`). */

test('T-CO-001 · Variations render with every state and the three stats', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const p1 = await makeProject(tenant, testId);
  const { vo1 } = await seedFourStates(admin, p1.id, apiAs('director'), apiAs('site'));

  // API first: the figures the page draws
  const list = await listCOs(admin, p1.id);
  expect(list.contract).toEqual({ original: '1200000000', current: '1247200000', approvedVariations: 1, pendingVariations: 1 });
  expect(list.items.map((i) => [i.number, i.costImpact, i.state])).toEqual([
    ['VO-01', '47200000', 'client_approved'],
    ['VO-02', '-8550050', 'pending_client'],
    ['VO-03', '12500000', 'draft'],
    ['VO-04', '3800000', 'client_rejected'],
  ]);
  for (const i of list.items) expect(typeof i.costImpact).toBe('string');

  const page = await as('director');
  // every page heading drawn while the page streams in, from the first byte (CF-RG-36)
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { h1sSeen: string[] }).h1sSeen = seen;
    new MutationObserver(() => {
      for (const h of document.querySelectorAll('h1')) {
        const text = (h.textContent ?? '').trim();
        if (text !== '' && !seen.includes(text)) seen.push(text);
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await page.goto(pagePath(p1.id));
  const header = page.locator('header.pgh');
  // the page has streamed in when its own heading is the only one left
  await expect(page.locator('h1')).toHaveText(['Variations']);
  const h1sSeen = await page.evaluate(() => (window as unknown as { h1sSeen: string[] }).h1sSeen);
  await expectNotThrottled(page);
  await bug('CF-RG-36', {
    // before the fix there was no `[projectId]/loading.tsx`, so the projects LIST's fallback stood in while a project's page loaded;
    // the fixed page streams under `projects/[projectId]/loading.tsx`, whose header reads "Loading…"
    symptom: async () => {
      expect(h1sSeen).toEqual(['All projects', 'Variations']);
    },
    fixed: async () => {
      // T17: every heading seen is one of the two, so a third ("All projects" or any other) fails, not only that one
      for (const seen of h1sSeen) expect(['Loading…', 'Variations'], `heading "${seen}"`).toContain(seen);
    },
  });
  await expect(header.locator('nav[aria-label="Breadcrumb"] li')).toHaveText([p1.code, 'Commercial']);
  await expect(header.locator('h1.pt')).toHaveText('Variations');
  await expect(header.getByRole('link', { name: 'Export', exact: true })).toHaveAttribute('href', `/export/variations?projectId=${p1.id}`);
  await expect(header.getByRole('link', { name: 'New variation', exact: true })).toHaveCount(1);

  await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,24,72,000.00');
  await expect(statDelta(page, 'Contract, with signed-off variations')).toHaveText('1 signed off');
  await expect(statValue(page, 'Waiting for the client')).toHaveText('1');
  await expect(statDelta(page, 'Waiting for the client')).toHaveText('1 variation VO-02');
  await expect(statValue(page, 'Declined or withdrawn')).toHaveText('1');
  await expect(statDelta(page, 'Declined or withdrawn')).toHaveText('VO-04');

  expect(await cardNumbers(page)).toEqual(['VO-01', 'VO-02', 'VO-03', 'VO-04']);

  const c1 = card(page, 'VO-01');
  await expect(c1.locator('.pill')).toHaveText('Signed off');
  await expect(c1.locator('.num > .num')).toHaveText('₹4,72,000.00');
  await expect(c1.locator('.num small')).toHaveText('added to the contract value');
  await expect(c1.locator('form')).toHaveCount(0);
  const days = await daysOf(vo1.id, 'decided_at');
  if (days.utc === days.ist) {
    await expect(c1.locator('p.muted')).toHaveText(`${SIGNATORY} · ${days.utc}`);
  } else {
    // between 00:00 and 05:30 IST the card prints the UTC day (rule 14)
    await expectNotThrottled(page);
    await bug('O-14', {
      symptom: async () => {
        await expect(c1.locator('p.muted')).toHaveText(`${SIGNATORY} · ${days.utc}`);
      },
      fixed: async () => {
        await expect(c1.locator('p.muted')).toHaveText(`${SIGNATORY} · ${days.ist}`);
      },
    });
  }

  const c2 = card(page, 'VO-02');
  await expect(c2.locator('.pill')).toHaveText('Waiting for client');
  // the formatter prints an ASCII hyphen-minus (packages/money/src/format.ts:98)
  await expect(c2.locator('.num > .num')).toHaveText('-₹85,500.50');
  await expect(c2.locator('.num small')).toHaveText('a credit against the contract');
  await expect(c2.getByRole('button', { name: 'Record the decision' })).toHaveCount(1);

  const c3 = card(page, 'VO-03');
  await expect(c3.locator('.pill')).toHaveText('Draft');
  await expect(c3.getByRole('button', { name: 'Send for review' })).toHaveCount(1);

  const c4 = card(page, 'VO-04');
  await expect(c4.locator('.pill')).toHaveText('Declined by client');
  // nothing to send or decide; it can be revised or withdrawn (CF-PRJ-17)
  await expect(c4.getByRole('button', { name: 'Send for review' })).toHaveCount(0);
  await expect(c4.getByRole('button', { name: 'Record the decision' })).toHaveCount(0);
  await expect(c4.getByRole('button', { name: 'Revise' })).toHaveCount(1);
});

test('T-CO-002 · With no original value, the contract stat is absent', async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const pn = await makeProject(tenant, testId, { original: null });
  const vo = await waitingCO(admin, pn.id, { number: 'VO-01', title: 'Additional glass partition – MD cabin', costImpact: '5000000' });
  // recorded by the director, who holds `record_client_decision` (RPT-C-28)
  await decideCO(apiAs('director'), vo, 'approve', apiAs('site'));

  const list = await listCOs(admin, pn.id);
  expect(list.contract).toEqual({ original: null, current: null, approvedVariations: 1, pendingVariations: 0 });

  const page = await as('director');
  await page.goto(pagePath(pn.id));
  await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('—');
  await expect(statDelta(page, 'Contract, with signed-off variations')).toHaveText('1 signed off');
});

test('T-CO-003 · Roles that hold `change_orders` see Variations, and zero-role does not', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const p1 = await makeProject(tenant, testId);
  await seedFourStates(admin, p1.id, apiAs('director'), apiAs('site'));
  const menuEntry = (page: import('@playwright/test').Page) => page.locator(`nav.side-nav[aria-label="Main"] a[href="${pagePath(p1.id)}"]`);

  // roles holding `change_orders`; sales no longer does (N-06, migration 0124)
  for (const role of ['designer', 'engineer', 'finance', 'site'] as const) {
    const page = await as(role);
    await page.goto(pagePath(p1.id));
    await expect(menuEntry(page), `${role} sees the menu entry`).toHaveCount(1);
    await expect(statValue(page, 'Contract, with signed-off variations'), role).toHaveText('₹1,24,72,000.00');
    expect(await cardNumbers(page), role).toEqual(['VO-01', 'VO-02', 'VO-03', 'VO-04']);
    expect((await apiAs(role).get(coPath(p1.id))).status, `${role} GET`).toBe(200);
  }

  const zero = await as('zero');
  await zero.goto(pagePath(p1.id));
  const res = await apiAs('zero').get(coPath(p1.id));
  await expectNotThrottled(zero);
  await bug('N-01', {
    symptom: async () => {
      await expect(menuEntry(zero)).toHaveCount(0);
      expect(await cardNumbers(zero)).toEqual(['VO-01', 'VO-02', 'VO-03', 'VO-04']);
      await expect(card(zero, 'VO-02').getByRole('button', { name: 'Record the decision' })).toHaveCount(1);
      await expect(card(zero, 'VO-03').getByRole('button', { name: 'Send for review' })).toHaveCount(1);
      expect(res.status).toBe(200);
    },
    fixed: async () => {
      await expect(menuEntry(zero)).toHaveCount(0);
      await expect(zero.locator('div.variation')).toHaveCount(0);
      await expect(zero.locator('main').getByText(/Refused|could not be found|Not here/).first()).toBeVisible();
      expect(res.status).toBe(403);
    },
  });
});

test('T-CO-005 · A handed-over project\'s variations page', async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  // RPT-D-22 path: handed over through the state route, with no handover record
  const p = await makeProject(tenant, testId);
  await waitingCO(admin, p.id, VO1);
  const ph = await handOver(tenant, p);

  const page = await as('director');
  await page.goto(pagePath(ph.id));
  const banner = page.locator('.notice.info');
  await expect(banner.locator('.t')).toHaveText(`Read-only · handed over on ${String(ph.handedOverOn)}`);
  await expect(banner.locator('p')).toHaveText(
    `Snags, final bills and retention are still worked from here, from Money. Nothing else on ${ph.code} can be raised or changed; everything stays readable and exportable.`,
  );
  const header = page.locator('header.pgh');
  await expect(header.getByRole('link', { name: 'New variation' })).toHaveCount(0);
  await expect(header.getByRole('link', { name: 'Export', exact: true })).toHaveAttribute('href', `/export/variations?projectId=${ph.id}`);
  await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Waiting for client');
});

test.describe('own tenant: terminology', () => {
  // Settings › Terminology is tenant-wide: on the pool it would rename every parallel test's page
  const own = ownTenantOnce('terms', ['admin'], async (t) => {
    expectStatus(await api(userOf(t, 'admin')).put('/api/v1/settings/terminology', { read: await terminologyRead(t.id), variation: 'Change order' }), 200, 'choose "Change order"');
  });
  let terms: Tenant;
  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    terms = await own();
  });

  test('T-CO-006 · Tenant terminology renames the page', async ({ asUser, testId }) => {
    const p1 = await makeProject(terms, testId);
    const page = await asUser(userOf(terms, 'admin'));
    await page.goto(pagePath(p1.id));
    // the route's streaming fallback (`projects/[projectId]/loading.tsx`) draws a "Loading…" h1 first; the
    // strict locator below must not run until the page has replaced it
    await expect(page.getByRole('heading', { level: 1, name: 'Change orders', exact: true })).toBeVisible();
    await expect(page.locator('header.pgh h1.pt')).toHaveText('Change orders');
    await expect(page.locator('section.card h2.ct')).toHaveText('Change orders0 on this project');
    await expect(page.locator('section.card h2.ct .sub')).toHaveText('0 on this project');
    await expect(page.locator('.empty .es-h')).toHaveText('No change orders');
  });
});

test('T-CO-007 · L1 Variations: empty state', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  const empty = page.locator('.empty');
  await expect(empty.locator('.es-h')).toHaveText('No variations');
  await expect(empty.locator('p').first()).toHaveText('Raise one when the scope changes; the client signs it off in their portal.');
  await expect(empty.getByRole('link', { name: 'New variation' })).toHaveAttribute('href', `${pagePath(p1.id)}?new=1#raise`);
  await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,20,00,000.00');
  await expect(statDelta(page, 'Contract, with signed-off variations')).toHaveText('0 signed off');
  await expect(statValue(page, 'Waiting for the client')).toHaveText('0');
  await expect(statDelta(page, 'Waiting for the client')).toHaveCount(0);
  await expect(statValue(page, 'Declined or withdrawn')).toHaveText('0');
  await expect(statDelta(page, 'Declined or withdrawn')).toHaveCount(0);
  await expect(page.locator('div.variation')).toHaveCount(0);
});

test('T-CO-008 · L4 Variations: listed in natural number order', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const p1 = await makeProject(tenant, testId);
  await raiseCO(admin, p1.id, { number: 'VO-2', title: 'Omit carpet tiles – pantry', costImpact: '-8550050' });
  await raiseCO(admin, p1.id, { number: 'VO-10', title: 'Extra power points – workstations', costImpact: '1850000' });
  await raiseCO(admin, p1.id, { number: 'VO-1', title: 'Additional glass partition – MD cabin', costImpact: '47200000' });

  const page = await as('director');
  await page.goto(pagePath(p1.id));
  await expect(page.locator('div.variation')).toHaveCount(3);
  const shown = await cardNumbers(page);
  const listed = (await listCOs(admin, p1.id)).items.map((i) => i.number);
  await expectNotThrottled(page);
  await bug('CF-RG-27', {
    // `ORDER BY number` on a text column: VO-10 before VO-2, on the page and in the API
    symptom: async () => {
      expect({ shown, listed }).toEqual({ shown: ['VO-1', 'VO-10', 'VO-2'], listed: ['VO-1', 'VO-10', 'VO-2'] });
    },
    fixed: async () => {
      expect({ shown, listed }).toEqual({ shown: ['VO-1', 'VO-2', 'VO-10'], listed: ['VO-1', 'VO-2', 'VO-10'] });
    },
  });
});

test('T-CO-010 · L7 Variations: an unreachable API is not "No variations"', async ({ tenant, asUser, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(`${pagePath(p1.id)}?new=1`);
  await expect(page.locator('main').getByText('The API is not reachable', { exact: false }).first()).toBeVisible();
  await expect(page.getByText('No variations')).toHaveCount(0);
  await expect(page.locator('.stat')).toHaveCount(0);
  await expect(page.locator('main form')).toHaveCount(0);
  await expect(page.getByText(ERROR_PAGE)).toHaveCount(0);
});

test('T-CO-061 · A variation carries no attachment (declared absence)', async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const p1 = await makeProject(tenant, testId);
  // recorded by the director, who holds `record_client_decision` (RPT-C-28)
  await decideCO(apiAs('director'), await waitingCO(admin, p1.id, VO1), 'approve', apiAs('site'));

  const page = await as('director');
  await page.goto(pagePath(p1.id));
  const main = page.locator('main');
  const c1 = card(page, 'VO-01');
  await expect(c1.locator('.pill')).toHaveText('Signed off');
  await expect(c1.locator('a, button, input')).toHaveCount(0);
  await expect(main.locator('input[type="file"]')).toHaveCount(0);
  await expect(main.locator('a[download]')).toHaveCount(0);
  await expect(main.getByRole('link', { name: /upload|attach|download|signed copy/i })).toHaveCount(0);
  await expect(main.getByRole('button', { name: /upload|attach|download|signed copy/i })).toHaveCount(0);
  // the only file control is the CSV export
  await expect(main.locator('a[href^="/export/"]')).toHaveCount(1);
  await expect(main.getByRole('link', { name: 'Export', exact: true })).toHaveAttribute('href', `/export/variations?projectId=${p1.id}`);
});

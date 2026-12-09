import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { field } from '../settings/_helpers-b';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  PROJECTS,
  PROVISION,
  asApi,
  clientAccess,
  journeyTenant,
  open,
  principalId,
  projectAt,
  userOf,
} from './_helpers';
import {
  briefRooms,
  briefRows,
  changeOrderCount,
  deliverableRow,
  formWith,
  noteOf,
  originalValue,
  portalMentions,
  reviewRows,
  rowWith,
  selectionRow,
  substitutionRows,
} from './_helpers-j3j4';

/**
 * J3 (T-JRN-045 to 050): the designer's side of a design-build job and what the client portal shows of it.
 * One serial journey in a tenant of its own (see `_helpers.ts`). The optional modules are already on:
 * `provisionTenant` enables them all.
 */

const ROOM = 'Wet lab, level 1';
const DELIVERABLE = 'Wet lab layout plan';
const CHAIR = 'Task chair, mesh back';
const ALTERNATIVE = 'Task chair, mesh back, with adjustable lumbar and headrest';

let tenant: Tenant;
let project: { id: string; code: string };
let client: { email: string };
let designerId: string;
let deliverableId = '';
let selectionId = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  tenant = await journeyTenant('design', ['admin', 'designer']);
  const p = await projectAt(tenant, { code: 'ANV-01', name: 'Anuvanshik Lifesciences wet lab fit-out', clientName: 'Anuvanshik Lifesciences Pvt Ltd' });
  project = { id: p.id, code: p.code };
  client = await clientAccess(tenant, p.id, 'Elizabeth Kuriakose');
  designerId = await principalId(tenant, userOf(tenant, 'designer'));
});

const brief = (): string => `/projects/${project.id}/brief`;
const design = (): string => `/projects/${project.id}/design`;
const selections = (): string => `/projects/${project.id}/selections`;

test('T-JRN-045 · J3.1 The designer issues the brief; the client cannot see it', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'designer'));
  await open(page, brief());
  await expect(page.getByRole('heading', { level: 1, name: 'Brief' })).toBeVisible();
  // Plan deviation (written in _helpers-j3j4.ts): the brief itself is saved first, because the room form needs one
  const briefForm = await formWith(page, 'scopeSummary', 'Save the brief');
  await field(briefForm, 'engagementType').fill('Turnkey fit-out');
  await briefForm.getByRole('button', { name: 'Save the brief', exact: true }).click();
  // the first save replaces the empty state, and its form with it, so the message is never drawn (CF-RG-23's mechanism)
  await expect(page.locator('main section.card h2.ct', { hasText: 'Version 1' })).toBeVisible();
  await bug('CF-RG-23', {
    symptom: async () => {
      await expect(page.locator('main').getByText('Saved as version 1.', { exact: true })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.locator('main').getByText('Saved as version 1.', { exact: true })).toHaveCount(1);
    },
  });

  const roomForm = await formWith(page, 'roomName', 'Save this room');
  await field(roomForm, 'roomName').fill(ROOM);
  await field(roomForm, 'areaSqft').fill('1200');
  await roomForm.getByRole('button', { name: 'Save this room', exact: true }).click();
  await expect(noteOf(roomForm)).toHaveText(`${ROOM} saved.`);

  // the form only issues (a hidden `status=issued`, RPT-D-27): there is nothing to choose, the button is pressed alone
  const ack = await formWith(page, 'status', 'Record it');
  await ack.getByRole('button', { name: 'Record it', exact: true }).click();
  // an issued version draws no issue form: its answer is said where the shell says an answer whose form has gone
  await expect(page.locator('main > .stack .notice')).toHaveText('Recorded as issued.');

  const check = async (): Promise<void> => {
    await expect(page.locator('main dl.kv dd .pill').first()).toHaveText('issued');
    await expect(rowWith(page, ROOM).locator('td[data-p="4"]').first()).toHaveText('1200 sq ft');
  };
  await check();
  await page.reload();
  await check();
  const briefs = await briefRows(tenant, project.id);
  expect(briefs.map((b) => [b['status'], b['version']])).toEqual([['issued', 1]]);
  expect(await briefRooms(tenant, String(briefs[0]?.['id']))).toEqual([{ room_name: ROOM, area_sqft: 1200 }]);

  const cp = await asUser(client.email, 'client-portal');
  const seen = await portalMentions(cp, project.id, ROOM);
  await expectNotThrottled(cp);
  await bug('J-08', {
    symptom: async () => {
      expect(seen.tabs).toEqual(['Progress', 'Variations', 'Documents', 'Billing']);
      expect(seen.found, 'no tab of the portal mentions the issued brief').toBe(false);
    },
    fixed: async () => {
      expect(seen.found, 'a portal tab shows the issued brief').toBe(true);
    },
  });
});

test('T-JRN-046 · J3.2 A new draft deliverable already reads "1 issued"', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'designer'));
  await open(page, design());
  const form = await formWith(page, 'includedRevisionsLimit', 'Add it');
  await field(form, 'name').fill(DELIVERABLE);
  await field(form, 'stage').fill('Concept');
  await field(form, 'dueDate').fill('2026-10-10');
  await field(form, 'includedRevisionsLimit').fill('2');
  await form.getByRole('button', { name: 'Add it', exact: true }).click();
  await expect(noteOf(form)).toHaveText(`${DELIVERABLE} added, with 2 revisions included.`);

  const row = rowWith(page, DELIVERABLE);
  const check = async (): Promise<void> => {
    await expect(row.locator('td[data-p="2"] .pill')).toHaveText('Draft');
    await expect(row.locator('td[data-p="1"]')).toContainText('Concept');
    await expect(row.locator('td[data-p="4"]').nth(1)).toHaveText('2026-10-10');
  };
  await check();
  await page.reload();
  await check();
  const d = await deliverableRow(tenant, project.id, DELIVERABLE);
  deliverableId = String(d['id']);
  expect([d['status'], d['stage'], d['due_date'], d['included_revisions_limit'], d['version_label']]).toEqual(['draft', 'Concept', '2026-10-10', 2, 'v1.0']);
  await expectNotThrottled(page);
  await bug('J-13', {
    symptom: async () => {
      await expect(row.locator('td[data-p="4"]').first()).toHaveText('v1.0 (1 issued)');
      await expect(row.locator('td[data-label="Included"]')).toHaveText('1 of 2');
      expect(d['revision_count']).toBe(1);
    },
    fixed: async () => {
      await expect(row.locator('td[data-p="4"]').first()).toHaveText('v1.0 (0 issued)');
      await expect(row.locator('td[data-label="Included"]')).toHaveText('0 of 2');
      expect(d['revision_count']).toBe(0);
    },
  });
});

test('T-JRN-047 · J3.3 Issue for review; the client portal has no deliverable', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'designer'));
  await open(page, design());
  const row = rowWith(page, DELIVERABLE);
  const issue = row.getByRole('button', { name: 'Issue for review', exact: true });
  await expect(issue).toBeVisible();
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === design());
  await issue.click();
  await answered;
  const check = async (): Promise<void> => {
    await expect(row.locator('td[data-p="2"] .pill')).toHaveText('Out for review');
  };
  await check();
  await page.reload();
  await check();
  expect((await deliverableRow(tenant, project.id, DELIVERABLE))['status']).toBe('submitted');

  const cp = await asUser(client.email, 'client-portal');
  const seen = await portalMentions(cp, project.id, DELIVERABLE);
  await expectNotThrottled(cp);
  await bug('J-08', {
    symptom: async () => {
      expect(seen.found, 'no tab of the portal mentions the deliverable').toBe(false);
    },
    fixed: async () => {
      expect(seen.found, 'a portal tab lets the client review the deliverable').toBe(true);
    },
  });
});

test('T-JRN-048 · J3.4 A client approval recorded by staff reads as internal', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'designer'));
  await open(page, design());
  const row = rowWith(page, DELIVERABLE);
  const form = await formWith(page, 'decision', 'Record it');
  await field(form, 'decision').selectOption('approved');
  await form.getByRole('button', { name: 'Record it', exact: true }).click();
  const check = async (): Promise<void> => {
    await expect(row.locator('td[data-p="2"] .pill')).toHaveText('Approved');
    await expect(row.locator('td[data-p="4"]').last()).toHaveText('Frozen');
  };
  await check();
  await page.reload();
  await check();
  const reviews = await reviewRows(tenant, deliverableId);
  expect(reviews).toHaveLength(1);
  expect(reviews[0]?.['decision']).toBe('approved');
  expect((await deliverableRow(tenant, project.id, DELIVERABLE))['status']).toBe('approved');
  await expectNotThrottled(page);
  await bug('J-13', {
    symptom: async () => {
      await expect(row.locator('td[data-p="1"] .muted').last()).toHaveText('Last: Approved by the internal reviewer');
      expect(reviews[0]?.['reviewer_kind']).toBe('internal');
    },
    fixed: async () => {
      await expect(row.locator('td[data-p="1"] .muted').last()).toContainText('client');
      await expect(row.locator('td[data-p="1"] .muted').last()).not.toContainText('internal');
      expect(reviews[0]?.['reviewer_kind']).toBe('client');
      expect(reviews[0]?.['reviewer_id']).toBe(designerId);
    },
  });
});

test('T-JRN-049 · J3.5 A selection frozen for the client clears a Client action', async ({ asUser }) => {
  const designer = asApi(userOf(tenant, 'designer'));
  const made = expectStatus(
    await designer.post<{ id: string }>(`/api/v1/design-build/selections/projects/${project.id}`, {
      itemName: CHAIR,
      roomLabel: ROOM,
      unitPricePaise: '1875000',
      quantity: 14,
      leadTimeWeeks: 14,
    }),
    201,
    'propose the chair',
  );
  selectionId = made.id;

  const page = await asUser(userOf(tenant, 'designer'));
  const waiting = async (): Promise<string> => {
    await open(page, `/projects/${project.id}/client-actions`);
    return (await page.locator('main section.card h2.ct').filter({ hasText: 'Waiting on the client' }).innerText()).trim();
  };
  expect(await waiting()).toBe('Waiting on the client — 1');
  await expect(page.locator('main table.tbl tbody tr', { hasText: CHAIR })).toHaveCount(1);

  await open(page, selections());
  const row = rowWith(page, CHAIR);
  await expect(row.locator('td[data-p="2"] .pill')).toHaveText('Waiting on the client');
  const form = await formWith(page, 'selectionId', 'Record');
  await field(form, 'decision').selectOption('approved');
  await form.getByRole('button', { name: 'Record', exact: true }).click();
  const check = async (): Promise<void> => {
    await expect(row.locator('td[data-p="2"] .pill')).toHaveText('Approved and frozen');
  };
  await check();
  await page.reload();
  await check();
  const s = await selectionRow(tenant, project.id, CHAIR);
  expect([s['status'], s['is_frozen'], s['unit_price_paise'], s['quantity'], s['lead_time_weeks']]).toEqual(['approved', true, '1875000', 14, 14]);

  expect(await waiting()).toBe('Waiting on the client — 0');
  await page.reload();
  await expect(page.locator('main section.card h2.ct').filter({ hasText: 'Waiting on the client' })).toHaveText('Waiting on the client — 0');
  await expectNotThrottled(page);
});

test('T-JRN-050 · J3.6 A costlier alternative drops its delay and raises no variation', { tag: ['@bug'] }, async ({ asUser }) => {
  const valueBefore = await originalValue(tenant, project.id);
  const coBefore = await changeOrderCount(tenant, project.id);
  const page = await asUser(userOf(tenant, 'designer'));
  await open(page, selections());
  const proposal = await formWith(page, 'proposedSpec', 'Propose an alternative');
  await field(proposal, 'proposedSpec').fill(ALTERNATIVE);
  await field(proposal, 'direction').selectOption('more');
  await field(proposal, 'priceDelta').fill('2,500');
  await field(proposal, 'leadTimeDeltaDays').fill('7');
  await proposal.getByRole('button', { name: 'Propose an alternative', exact: true }).click();
  await expect(page.locator('main .notice', { hasText: '1 alternative waiting for a decision.' })).toBeVisible();
  expect(await substitutionRows(tenant, selectionId)).toEqual([
    { status: 'pending', proposed_spec: ALTERNATIVE, price_delta_paise: '250000', lead_time_delta_days: 7 },
  ]);

  const decide = await formWith(page, 'substitutionId', 'Record');
  await field(decide, 'approve').selectOption('yes');
  await decide.getByRole('button', { name: 'Record', exact: true }).click();
  const row = rowWith(page, CHAIR).first();
  await expect(row.locator('td[data-label="Unit price"]')).toHaveText('₹21,250.00');
  await page.reload();
  await expect(rowWith(page, CHAIR).first().locator('td[data-label="Unit price"]')).toHaveText('₹21,250.00');
  const s = await selectionRow(tenant, project.id, CHAIR);
  expect(s['unit_price_paise']).toBe('2125000');
  expect((await substitutionRows(tenant, selectionId)).map((r) => r['status'])).toEqual(['approved']);
  await expectNotThrottled(page);
  await bug('J-09', {
    symptom: async () => {
      await expect(rowWith(page, CHAIR).first().locator('td[data-label="Lead time"]')).toHaveText('14 weeks');
      expect(s['lead_time_weeks']).toBe(14);
      expect(await changeOrderCount(tenant, project.id)).toBe(coBefore);
      expect(await originalValue(tenant, project.id)).toBe(valueBefore);
    },
    fixed: async () => {
      await expect(rowWith(page, CHAIR).first().locator('td[data-label="Lead time"]')).toHaveText('15 weeks');
      expect(s['lead_time_weeks']).toBe(15);
      expect(await changeOrderCount(tenant, project.id)).toBe(coBefore + 1);
      const co = await asApi(userOf(tenant, 'admin')).get<{ items: Array<{ costImpact: string }> }>(`${PROJECTS}/${project.id}/change-orders`);
      expect(co.body.items.map((i) => i.costImpact)).toEqual(['3500000']);
    },
  });
});

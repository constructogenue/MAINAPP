import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import {
  CLIENT_ACTIONS,
  DB,
  addDeliverable,
  addSelection,
  asApi,
  bookTime,
  expectNotThrottled,
  h1,
  draftBrief,
  issueDrawing,
  makeProject,
  open,
  raiseClaim,
  raiseItem,
  submitDeliverable,
  userOf,
} from './_helpers-c';
import { stagesVersion } from '../support/db';

/**
 * T-DB-345: every design-build tab fits a phone (375 x 812) with no sideways page scroll.
 *
 * The data on every tab is built through the API (as admin, which holds every module): a brief with a statement and a room,
 * a deliverable out for review and one in draft, a proposed selection, an approved one with a pending alternative, an
 * agreement with its payment stages, a joinery package, a milestone, a snag, a warranty claim, a booked hour and a drawing.
 * The twelve tabs are the plan's: Brief, Design, Selections, Commercials, Procurement plan, Joinery, Milestones, Handover,
 * Warranty, Timesheets, Client actions and Drawings.
 */

const PHONE = { width: 375, height: 812 } as const;

const TABS: ReadonlyArray<readonly [string, string]> = [
  ['brief', 'Brief'],
  ['design', 'Design'],
  ['selections', 'Selections'],
  ['commercials', 'Commercials'],
  ['procurement', 'Procurement plan'],
  ['joinery', 'Joinery'],
  ['milestones', 'Milestones'],
  ['handover', 'Handover'],
  ['warranty', 'Warranty'],
  ['timesheets', 'Timesheets'],
  ['client-actions', 'Client actions'],
  ['drawings', 'Drawings'],
];

async function seedEveryTab(tenant: Parameters<typeof makeProject>[0], projectId: string): Promise<void> {
  const admin = asApi(userOf(tenant, 'admin'));
  // a DRAFT brief: its room and statement are added now, and an issued one is frozen and refuses both (RPT-D-27); the draft
  // is also the one that draws every brief form this test counts
  const briefId = await draftBrief(admin, projectId, 'Fit-out of level 4: open office, boardroom and pantry');
  expectStatus(await admin.post(`${DB}/brief/${briefId}/statements`, { kind: 'assumption', body: 'Landlord power available on 1 December' }), 201, 'add statement');
  expectStatus(await admin.put(`${DB}/brief/${briefId}/rooms`, { roomName: 'Boardroom', areaSqft: 420, headcount: 14 }), 201, 'add room');
  const d1 = await addDeliverable(admin, projectId, { name: 'Ground floor layout – GFC', stage: 'GFC' });
  await submitDeliverable(admin, d1);
  await addDeliverable(admin, projectId, { name: 'Reception elevation', stage: 'Concept' });
  await addSelection(admin, projectId, { itemName: 'Task chair, mesh back', roomLabel: 'Open office', leadTimeWeeks: 8, unitPricePaise: '1000000', quantity: 10 });
  const approved = await addSelection(admin, projectId, { itemName: 'Boardroom table, walnut', roomLabel: 'Boardroom', leadTimeWeeks: 12, unitPricePaise: '25000000', quantity: 1 });
  expectStatus(await admin.post(`${DB}/selections/${approved}/decide`, { decision: 'approved' }), 200, 'approve selection');
  expectStatus(await admin.post(`${DB}/selections/${approved}/substitutions`, { proposedSpec: 'Boardroom table, oak', reason: 'Lead time', priceDeltaPaise: '-500000', leadTimeDeltaDays: -14 }), 201, 'propose alternative');
  expectStatus(await admin.put(`${DB}/agreement/projects/${projectId}`, { engagementType: 'Turnkey design and build', contractValuePaise: '296000000', notes: 'Per the signed LOI' }), 200, 'save agreement');
  expectStatus(
    await admin.put(`${DB}/agreement/projects/${projectId}/stages`, {
      expectedStagesVersion: await stagesVersion(projectId),
      stages: [
        { name: 'Mobilisation advance', trigger: 'On signing', shareBp: 2000 },
        { name: 'Handover', trigger: 'Handover certificate', shareBp: 8000 },
      ],
    }),
    200,
    'set stages',
  );
  expectStatus(await admin.post(`${DB}/joinery/projects/${projectId}`, { name: 'Reception desk', roomLabel: 'Reception', workshop: 'Sai Woodcraft' }), 201, 'add joinery package');
  expectStatus(
    await admin.post(`${DB}/milestones/projects/${projectId}`, { name: 'Glazing installed', trade: 'Glazing', plannedStart: '2025-03-01', plannedFinish: '2025-03-15' }),
    201,
    'add milestone',
  );
  await raiseItem(admin, projectId, { severity: 'critical', description: 'Glass door floor spring leaking oil', roomLabel: 'Boardroom' });
  await raiseClaim(admin, projectId, { title: 'Boardroom door not closing', reportedOn: '2025-01-10', respondBy: '2025-01-17' });
  await bookTime(admin, projectId, { workDate: '2026-09-24', minutes: 90, stage: 'GFC', description: 'Reception elevation revisions' });
  await issueDrawing(admin, projectId, { drawingNo: 'A-101', title: 'Ground floor furniture layout', revision: 'R0' });
  expect((await admin.get(CLIENT_ACTIONS(projectId))).status).toBe(200);
}

/** Every submit button of the page's forms: visible, inside the 375 px window, and at least 44 px tall. */
async function expectReachableSubmits(page: Page, tab: string): Promise<number> {
  const buttons = page.locator('main form button[type="submit"]');
  const count = await buttons.count();
  for (let i = 0; i < count; i += 1) {
    const button = buttons.nth(i);
    await button.scrollIntoViewIfNeeded();
    await expect(button, `${tab}: submit ${String(i + 1)} of ${String(count)} is visible`).toBeVisible();
    const box = await button.boundingBox();
    expect(box, `${tab}: submit ${String(i + 1)} has a box`).not.toBeNull();
    if (box === null) continue;
    const label = (await button.innerText()).trim();
    expect(box.height, `${tab}: "${label}" is at least 44 px tall`).toBeGreaterThanOrEqual(44);
    expect(box.x, `${tab}: "${label}" starts inside the window`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${tab}: "${label}" ends inside the window`).toBeLessThanOrEqual(PHONE.width);
    // nothing sits on top of it: the element at its centre is the button or part of it
    const covered = await button.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return top === null || !(top === el || el.contains(top));
    });
    expect(covered, `${tab}: "${label}" is not covered`).toBe(false);
  }
  return count;
}

test('T-DB-345 · Every design-build tab fits a phone with no sideways page scroll', { tag: ['@device'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await seedEveryTab(tenant, p1.id);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.setViewportSize(PHONE);
  const submits: Record<string, number> = {};
  const rowSubmits: Record<string, number> = {};
  for (const [segment, title] of TABS) {
    await open(page, `/projects/${p1.id}/${segment}`);
    await expect(h1(page), `${segment}: the tab opened`).toHaveText(title);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${segment}: the page scrolls sideways by ${String(overflow)} px`).toBeLessThanOrEqual(0);
    submits[segment] = await expectReachableSubmits(page, segment);
    // the buttons that sit inside a table row: the row forms, which `expectReachableSubmits` has just measured
    rowSubmits[segment] = await page.locator('main tbody tr form button[type="submit"]').count();
  }
  // every tab drew the forms its data calls for (a tab with none would have passed the loop above for the wrong reason);
  // Procurement plan is read-only and has no form. Selections, Milestones, Warranty and Joinery carry theirs in their rows.
  // The counts follow two fixes. CF-PRJ-25: the seeded brief has one room and one statement, and each now carries a Remove
  // form (a room's Rename is a type="button" until opened, so it is not a submit): the brief's four (record it, save the
  // room, add a statement, change the brief) become 4 + 1 room Remove + 1 statement Remove = 6, and the room's Remove sits in a
  // table row, so the brief's row submits go from 0 to 1 (the statement's is a list item, not a row). CF-PRJ-21: only the next
  // stage of a package can be signed off, so the one seeded package (nine stages) draws one stage form instead of nine; the
  // joinery tab's 10 (9 stage forms + "Start a package") becomes 1 + 1 = 2, and its row submits 9 become 1.
  expect(submits).toEqual({
    brief: 6,
    design: 3,
    selections: 4,
    commercials: 3,
    procurement: 0,
    joinery: 2,
    milestones: 2,
    handover: 3,
    warranty: 2,
    timesheets: 1,
    'client-actions': 1,
    drawings: 2,
  });
  expect(rowSubmits).toEqual({
    brief: 1,
    design: 2,
    selections: 3,
    commercials: 0,
    procurement: 0,
    joinery: 1,
    milestones: 1,
    handover: 1,
    warranty: 1,
    timesheets: 0,
    'client-actions': 0,
    drawings: 1,
  });
  await expectNotThrottled(page);
});

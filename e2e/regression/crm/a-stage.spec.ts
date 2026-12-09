import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { isoDate, uniqueCode, uniqueName } from '../support/ids';
import { bug } from '../support/known-bugs';
import {
  LEADS,
  PROVISION,
  STAGE_LABEL,
  STANDARD,
  activityCount,
  editForm,
  expectNoCrash,
  fact,
  field,
  handOver,
  headerPill,
  leadRow,
  logActivity,
  notThrottled,
  notice,
  open,
  openLead,
  optionsOf,
  ownLeadsTenant,
  refusal,
  section,
  serverToday,
  userOf,
  waitAnswered,
  type LeadWire,
  type Stage,
} from './_helpers-a';

/**
 * T-CRM-100…109: changing a lead's stage through Edit lead (`crm/forms.tsx`
 * EditLeadForm, `crm/actions.ts` updateLead, `services/projects/src/application/leads.ts`
 * updateLead). CF-CRM-01: the Stage select keeps the option it was mounted with,
 * and React resets the form after every action, so it shows the old stage after a
 * save and the next save writes it back.
 *
 * Tenant: `ownLeadsTenant` (`_helpers-a.ts`), one tenant per worker shared by
 * a-detail, a-edit, a-stage and a-board-work, whose rows assert only on the
 * leads they create (or on a before/after figure read in the same test). It is
 * not the module's pool tenant because the lead page finds its lead inside
 * `listLeads?limit=200`, a window a shared tenant reused across runs would outgrow.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownLeadsTenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function setup(asUser: (c: string) => Promise<Page>, testId: string, stage: Stage = 'lead'): Promise<{ page: Page; lead: LeadWire; form: Locator }> {
  const { tenant } = await tenantOf();
  const lead = await openLead(api(userOf(tenant, 'sales')), { clientName: uniqueName('Tarangini Biotech Private Limited', testId), ...STANDARD, stage });
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, `/crm/${lead.id}`);
  return { page, lead, form: editForm(page) };
}

async function saveStage(form: Locator, stage: Stage): Promise<void> {
  await field(form, 'stage').selectOption(stage);
  await form.getByRole('button', { name: 'Save lead' }).click();
}

/** The neutral notice that holds a closed lead's reason, titled with its stage. */
function reasonNotice(page: Page, label: string): Locator {
  return page.locator('main > .notice, main .notice').filter({ has: page.locator('strong.t', { hasText: new RegExp(`^${label}$`) }) });
}

/**
 * T-CRM-100…102 and 106: one open stage to another. The pill and the stored row
 * are right in both branches; the select right after the save is CF-CRM-01.
 */
async function openToOpen(page: Page, lead: LeadWire, form: Locator, to: Stage, from: Stage): Promise<void> {
  await saveStage(form, to);
  await expect(notice(form)).toHaveText('Saved.');
  await expect(headerPill(page)).toHaveText(STAGE_LABEL[to]);
  const selectAfterSave = await field(form, 'stage').inputValue();
  expect(await leadRow(lead.id)).toMatchObject({ stage: to, version: 2, closed_on: null });
  await notThrottled(page);
  await bug('CF-CRM-01', {
    symptom: async () => {
      expect(selectAfterSave).toBe(from);
    },
    fixed: async () => {
      expect(selectAfterSave).toBe(to);
    },
  });
  await page.reload();
  await expect(headerPill(page)).toHaveText(STAGE_LABEL[to]);
  await expect(field(editForm(page), 'stage')).toHaveValue(to);
}

test('T-CRM-100 · Stage from New to Qualified (tester\'s item 1)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await openToOpen(page, lead, form, 'qualified', 'lead');
});

test('T-CRM-101 · Stage from New to Proposal sent', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await openToOpen(page, lead, form, 'proposal_shared', 'lead');
});

test('T-CRM-102 · Stage from New to Negotiating', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await openToOpen(page, lead, form, 'negotiation', 'lead');
});

test('T-CRM-103 · Stage from New to Won', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await notThrottled(page);
  await bug('RPT-D-23', {
    // Won was a stage the form set: a lead Won with no project, offered nothing to hand over
    symptom: async () => {
      await saveStage(form, 'won');
      await expect(notice(form)).toHaveText('Saved.');
      await expect(headerPill(page)).toHaveText('Won');
      // a lead marked Won is not handed over: CF-CRM-03 draws only what the server would take
      await expect(page.locator('main header.pgh').getByRole('button', { name: 'Hand over to delivery' })).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Attach to the project it became' })).toBeVisible();
      // closed_on is the server's day in India, read from the database
      expect(await leadRow(lead.id)).toMatchObject({ stage: 'won', version: 2, closed_on: await serverToday(), converted_project_id: null });
    },
    // a lead is won by its handover, which makes its project: the form does not offer Won, the handover is offered
    // instead, and the lead is as it was
    fixed: async () => {
      await expect(field(form, 'stage').locator('option[value="won"]')).toHaveCount(0);
      await expect(page.locator('main header.pgh').getByRole('button', { name: 'Hand over to delivery' })).toHaveCount(1);
      await page.reload();
      await expect(headerPill(page)).toHaveText('New');
      await expect(field(editForm(page), 'stage').locator('option[value="won"]')).toHaveCount(0);
      expect(await leadRow(lead.id)).toMatchObject({ stage: 'lead', version: 1, closed_on: null, converted_project_id: null });
    },
  });
});

/** T-CRM-104 and 105: into a closed stage through Edit lead, where no reason is asked for. */
async function openToClosed(page: Page, lead: LeadWire, form: Locator, to: 'rejected' | 'unqualified', nextStep: string | null): Promise<void> {
  const offered = (await optionsOf(field(form, 'stage'))).map(([v]) => v).includes(to);
  if (offered) {
    await saveStage(form, to);
    await waitAnswered(page, form);
    await expectNoCrash(page);
  }
  const saved = offered && (await notice(form).count()) === 1 ? ((await notice(form).textContent()) ?? '') : '';
  const selectAfterSave = offered ? await field(form, 'stage').inputValue() : '';
  const row = await leadRow(lead.id);
  const closing = (await activityCount(lead.id, 'lost')) + (await activityCount(lead.id, 'stage_change'));
  await notThrottled(page);
  await bug(['CF-CRM-01', 'CF-CRM-05'], {
    symptom: async () => {
      expect(offered).toBe(true);
      expect(saved).toBe('Saved.');
      expect(selectAfterSave).toBe(to);
      expect(row).toMatchObject({ stage: to, lost_reason: '', next_followup_on: nextStep, version: 2 });
      expect(closing).toBe(0);
      for (const reload of [false, true]) {
        if (reload) await page.reload();
        await expect(headerPill(page)).toHaveText(STAGE_LABEL[to]);
        await expect(reasonNotice(page, STAGE_LABEL[to])).toHaveCount(0);
        await expect(section(page, 'Close as lost')).toHaveCount(0);
        if (nextStep !== null) await expect(fact(page, 'Next step')).toHaveText(nextStep);
      }
    },
    fixed: async () => {
      // the closed stage is refused without a reason, or not offered on Edit lead at all
      if (offered) await expect(refusal(form)).toContainText(/reason/i);
      expect(row).toMatchObject({ stage: 'lead', version: 1, lost_reason: '' });
    },
  });
}

test('T-CRM-104 · Stage from New to Lost through Edit lead', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant } = await tenantOf();
  const lead = await openLead(api(userOf(tenant, 'sales')), { clientName: uniqueName('Tarangini Biotech Private Limited', testId), ...STANDARD });
  // five days ahead: a future step whatever day the suite runs
  const nextStep = isoDate(5);
  await logActivity(api(userOf(tenant, 'sales')), lead.id, { kind: 'call', summary: 'Spoke to the FM about phasing', occurredOn: isoDate(0), nextFollowupOn: nextStep, nextFollowupKind: 'call' });
  const fresh = { ...lead, version: Number((await leadRow(lead.id))['version']) };
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, `/crm/${lead.id}`);
  await expect(fact(page, 'Next step')).toHaveText(nextStep);
  await openToClosed(page, fresh, editForm(page), 'rejected', nextStep);
});

test('T-CRM-105 · Stage from New to Not a fit through Edit lead', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await openToClosed(page, lead, form, 'unqualified', null);
});

test('T-CRM-106 · Stage from Qualified back to New', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId, 'qualified');
  await openToOpen(page, lead, form, 'lead', 'qualified');
});

test('T-CRM-107 · A stage change made in Edit lead is never put on the timeline', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await saveStage(form, 'qualified');
  await expect(notice(form)).toHaveText('Saved.');
  await page.reload();
  await expect(headerPill(page)).toHaveText('Qualified');
  const timeline = section(page, 'What has happened');
  const changes = await activityCount(lead.id, 'stage_change');
  await notThrottled(page);
  await bug('CF-CRM-05', {
    symptom: async () => {
      await expect(timeline.locator('.empty .es-h')).toHaveText('Nothing logged yet');
      expect(changes).toBe(0);
    },
    fixed: async () => {
      const entry = timeline.locator('ol.timeline > li').filter({ has: page.locator('.timeline-kind', { hasText: /^Stage change$/ }) });
      await expect(entry).toHaveCount(1);
      await expect(entry).toContainText('New');
      await expect(entry).toContainText('Qualified');
      expect(changes).toBe(1);
    },
  });
});

test('T-CRM-108 · Save, then save again without a reload, reverts the stage', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { page, lead, form } = await setup(asUser, testId);
  await saveStage(form, 'proposal_shared');
  await expect(notice(form)).toHaveText('Saved.');
  expect(await leadRow(lead.id)).toMatchObject({ stage: 'proposal_shared', version: 2 });
  // without reloading: an unrelated change
  await field(form, 'city').fill('Navi Mumbai');
  await form.getByRole('button', { name: 'Save lead' }).click();
  // the second save has landed when the Scope fact reads its city
  await expect(fact(page, 'Scope')).toHaveText('Office fit-out, Navi Mumbai');
  const row = await leadRow(lead.id);
  await notThrottled(page);
  await bug('CF-CRM-01', {
    symptom: async () => {
      // the fresh hidden version lets the stale stage through
      expect(row).toMatchObject({ stage: 'lead', version: 3, city: 'Navi Mumbai' });
      await expect(headerPill(page)).toHaveText('New');
      await page.reload();
      await expect(headerPill(page)).toHaveText('New');
    },
    fixed: async () => {
      expect(row).toMatchObject({ stage: 'proposal_shared', version: 3, city: 'Navi Mumbai' });
      await expect(headerPill(page)).toHaveText('Proposal sent');
      await page.reload();
      await expect(headerPill(page)).toHaveText('Proposal sent');
    },
  });
});

test('T-CRM-109 · With a reload between saves, every stage change persists', async ({ asUser, testId }) => {
  const { page, lead } = await setup(asUser, testId);
  // the stages a save can set: Won is not one of them, a lead is won by its handover (RPT-D-23)
  const path: Stage[] = ['qualified', 'proposal_shared', 'negotiation'];
  for (const [i, stage] of path.entries()) {
    const form = editForm(page);
    await saveStage(form, stage);
    await expect(notice(form)).toHaveText('Saved.');
    await page.reload();
    await expect(headerPill(page)).toHaveText(STAGE_LABEL[stage]);
    await expect(field(editForm(page), 'stage')).toHaveValue(stage);
    expect(await leadRow(lead.id)).toMatchObject({ stage, version: i + 2 });
  }
  // and Won is reached by handing the lead over, which makes its project
  const { tenant } = await tenantOf();
  const sales = api(userOf(tenant, 'sales'));
  const current = expectStatus(await sales.get<LeadWire>(`${LEADS}/${lead.id}`), 200, `read lead ${lead.id}`);
  const projectId = await handOver(sales, current, uniqueCode('HO', testId, 32), uniqueName('Tarangini Biotech lab fit-out', testId));
  // made through the API, so the page is read again to show it, and once more to show it kept
  for (let read = 0; read < 2; read += 1) {
    await page.reload();
    await expect(headerPill(page)).toHaveText('Won');
  }
  expect(await leadRow(lead.id)).toMatchObject({ stage: 'won', converted_project_id: projectId });
});

import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { formHydrated } from '../support/hydration';
import { optionsOf } from './_helpers-a';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  GENERIC_INVALID,
  PROVISION,
  activities,
  apiOf,
  expectNoCrash,
  field,
  forms,
  handedOverLead,
  leadRow,
  lostLead,
  lostLeadNoReason,
  okNotice,
  openHandover,
  openLead,
  openLeadPage,
  ownTenant,
  reasonNotice,
  refusal,
  stagePill,
  submitForm,
  userOf,
  waitAnswered,
  wonLead,
  type Stage,
} from './_helpers-b';

/**
 * T-CRM-110…133: stage changes through Edit lead (`crm/forms.tsx` EditLeadForm,
 * `crm/actions.ts` updateLead), and the stale Stage select after Close as lost and
 * Hand over (CF-CRM-01's "Related").
 *
 * Every test runs in this worker's own tenant (`ownTenant`), not the pooled one:
 * the lead page finds its lead inside a 200-row window, which a shared tenant can
 * overflow.
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

const LABEL: Record<Stage, string> = {
  lead: 'New',
  qualified: 'Qualified',
  proposal_shared: 'Proposal sent',
  negotiation: 'Negotiating',
  won: 'Won',
  unqualified: 'Not a fit',
  rejected: 'Lost',
};

async function salesPage(asUser: (c: string) => Promise<Page>, leadId: string): Promise<Page> {
  const page = await asUser(userOf(own, 'sales'));
  await openLeadPage(page, leadId);
  return page;
}

/** Edit lead › Stage `to` › Save lead, and wait for the answer. */
async function saveStage(page: Page, to: Stage): Promise<void> {
  const edit = forms.edit(page);
  await field(edit, 'stage').selectOption(to);
  await submitForm(edit);
  await waitAnswered(page, edit);
  await expectNoCrash(page);
}

test('T-CRM-110 · A reopened lead falls out of the pipeline on the next unrelated save', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await lostLeadNoReason(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  // 1. Reload, Stage Proposal sent › Save lead: accepted, no reason blocks it
  await page.reload();
  await formHydrated(forms.edit(page).locator('input[name="clientName"]'));
  await saveStage(page, 'proposal_shared');
  const edit = forms.edit(page);
  await expect(okNotice(edit)).toHaveText('Saved.');
  await expect(stagePill(page)).toHaveText('Proposal sent');
  expect((await leadRow(lead.id))['stage']).toBe('proposal_shared');

  // 2. Without reloading, City → Pune › Save lead
  await field(edit, 'city').fill('Pune');
  await submitForm(edit);
  await expect.poll(async () => (await leadRow(lead.id))['version']).toBe(lead.version + 2);
  expect((await leadRow(lead.id))['city']).toBe('Pune');
  await expectNotThrottled(page);
  await bug('CF-CRM-01', {
    symptom: async () => {
      // the stale select posted `rejected` back: the live Kalpavriksha case
      await expect(stagePill(page)).toHaveText('Lost');
      expect((await leadRow(lead.id))['stage']).toBe('rejected');
      await page.reload();
      await expect(stagePill(page)).toHaveText('Lost');
    },
    fixed: async () => {
      await expect(stagePill(page)).toHaveText('Proposal sent');
      expect((await leadRow(lead.id))['stage']).toBe('proposal_shared');
      await page.reload();
      await expect(stagePill(page)).toHaveText('Proposal sent');
    },
  });
});

/** T-CRM-111…115: from Lost (with a reason) to an open stage or Won, through Edit lead. */
async function fromLostWithReason(asUser: (c: string) => Promise<Page>, testId: string, to: Stage): Promise<void> {
  const reason = 'Lost on price to Zenith Interiors';
  const lead = await lostLead(apiOf(own, 'sales'), testId, reason);
  const before = await leadRow(lead.id);
  expect(before['stage']).toBe('rejected');
  const page = await salesPage(asUser, lead.id);
  await saveStage(page, to);
  const edit = forms.edit(page);
  await expectNotThrottled(page);
  await bug('CF-CRM-04', {
    symptom: async () => {
      await expect(refusal(edit).locator('strong.t')).toHaveText(GENERIC_INVALID);
      await expect(refusal(edit).locator('p')).toHaveText('Nothing was saved.');
      await expect(stagePill(page)).toHaveText('Lost');
      expect(await leadRow(lead.id)).toEqual(before);
      await page.reload();
      await expect(stagePill(page)).toHaveText('Lost');
    },
    fixed: async () => {
      // reopened, the reason cleared: the issue allowed a sentence instead, and this is the one that was built
      const saved = (await okNotice(edit).count()) === 1;
      expect(saved, 'reopened').toBe(true);
      if (saved) {
        await expect(stagePill(page)).toHaveText(LABEL[to]);
        const row = await leadRow(lead.id);
        expect(row['stage']).toBe(to);
        expect(row['lost_reason']).toBe('');
        // recorded: the version moved on by one and the move has its activity row
        expect(row['version']).toBe(Number(before['version']) + 1);
        expect((await activities(lead.id)).filter((a) => a['kind'] === 'stage_change')).toHaveLength(1);
        await page.reload();
        await expect(stagePill(page)).toHaveText(LABEL[to]);
      } else {
        await expect(refusal(edit)).toHaveCount(1);
        await expect(refusal(edit).locator('strong.t')).not.toHaveText(GENERIC_INVALID);
        expect(await leadRow(lead.id)).toEqual(before);
      }
    },
  });
}

test('T-CRM-111 · From Lost (with a reason) to New is refused generically', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromLostWithReason(asUser, testId, 'lead');
});

test('T-CRM-112 · From Lost to Qualified is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromLostWithReason(asUser, testId, 'qualified');
});

test('T-CRM-113 · From Lost to Proposal sent is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromLostWithReason(asUser, testId, 'proposal_shared');
});

test('T-CRM-114 · From Lost to Negotiating is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromLostWithReason(asUser, testId, 'negotiation');
});

test('T-CRM-115 · From Lost to Won is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await bug('RPT-D-23', {
    // Won was a stage the form set, a lost lead's too (CF-CRM-04's reopening)
    symptom: async () => {
      await fromLostWithReason(asUser, testId, 'won');
    },
    // a lead is won by its handover: a lost lead's form does not offer Won, and the lead is as it was
    fixed: async () => {
      const lead = await lostLead(apiOf(own, 'sales'), testId, 'Lost on price to Zenith Interiors');
      const before = await leadRow(lead.id);
      const page = await salesPage(asUser, lead.id);
      await expectNotThrottled(page);
      await expect(field(forms.edit(page), 'stage').locator('option[value="won"]')).toHaveCount(0);
      expect(await leadRow(lead.id)).toEqual(before);
    },
  });
});

test('T-CRM-116 · From Lost to Not a fit succeeds, keeping the reason', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const reason = 'Lost on price to Zenith Interiors';
  const lead = await lostLead(apiOf(own, 'sales'), testId, reason);
  const page = await salesPage(asUser, lead.id);
  await saveStage(page, 'unqualified');
  const edit = forms.edit(page);
  await expect(okNotice(edit)).toHaveText('Saved.');
  await expect(stagePill(page)).toHaveText('Not a fit');
  await expect(reasonNotice(page, 'Not a fit').locator('p')).toHaveText(reason);
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe('unqualified');
  expect(row['lost_reason']).toBe(reason);
  expect(row['version']).toBe(lead.version + 1);
  const selectAfter = await field(edit, 'stage').inputValue();
  await page.reload();
  await expect(stagePill(page)).toHaveText('Not a fit');
  await expect(reasonNotice(page, 'Not a fit').locator('p')).toHaveText(reason);
  await expectNotThrottled(page);
  await bug('CF-CRM-01', {
    symptom: async () => {
      expect(selectAfter).toBe('rejected');
    },
    fixed: async () => {
      expect(selectAfter).toBe('unqualified');
    },
  });
});

test('T-CRM-117 · A Lost lead\'s other fields can still be edited', async ({ asUser, testId }) => {
  const lead = await lostLead(apiOf(own, 'sales'), testId, 'Lost on price to Zenith Interiors');
  const page = await salesPage(asUser, lead.id);
  const edit = forms.edit(page);
  await expect(field(edit, 'stage')).toHaveValue('rejected');
  await field(edit, 'city').fill('Pune');
  await submitForm(edit);
  await waitAnswered(page, edit);
  await expect(okNotice(edit)).toHaveText('Saved.');
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe('rejected');
  expect(row['city']).toBe('Pune');
  await page.reload();
  await expect(stagePill(page)).toHaveText('Lost');
  await expect(field(forms.edit(page), 'city')).toHaveValue('Pune');
});

test('T-CRM-118 · From Lost with no reason to Negotiating succeeds (why the tester saw it both ways)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await lostLeadNoReason(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await saveStage(page, 'negotiation');
  const edit = forms.edit(page);
  await expect(okNotice(edit)).toHaveText('Saved.');
  await expect(stagePill(page)).toHaveText('Negotiating');
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe('negotiation');
  expect(row['closed_on']).toBeNull();
  const selectAfter = await field(edit, 'stage').inputValue();
  await page.reload();
  await expect(stagePill(page)).toHaveText('Negotiating');
  await expectNotThrottled(page);
  await bug('CF-CRM-01', {
    symptom: async () => {
      expect(selectAfter).toBe('rejected');
    },
    fixed: async () => {
      expect(selectAfter).toBe('negotiation');
    },
  });
});

/** T-CRM-119…122: from Won (never converted) back to an open stage. */
async function fromWonToOpen(asUser: (c: string) => Promise<Page>, testId: string, to: Stage): Promise<void> {
  const lead = await wonLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  await saveStage(page, to);
  const edit = forms.edit(page);
  await expect(okNotice(edit)).toHaveText('Saved.');
  await expect(stagePill(page)).toHaveText(LABEL[to]);
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe(to);
  expect(row['closed_on']).toBeNull();
  const selectAfter = await field(edit, 'stage').inputValue();
  await page.reload();
  await expect(stagePill(page)).toHaveText(LABEL[to]);
  await expectNotThrottled(page);
  await bug('CF-CRM-01', {
    symptom: async () => {
      expect(selectAfter).toBe('won');
    },
    fixed: async () => {
      expect(selectAfter).toBe(to);
    },
  });
}

test('T-CRM-119 · From Won (unconverted) to New', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromWonToOpen(asUser, testId, 'lead');
});

test('T-CRM-120 · From Won to Qualified', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromWonToOpen(asUser, testId, 'qualified');
});

test('T-CRM-121 · From Won to Proposal sent', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromWonToOpen(asUser, testId, 'proposal_shared');
});

test('T-CRM-122 · From Won to Negotiating', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromWonToOpen(asUser, testId, 'negotiation');
});

/** T-CRM-123, 124: from Won to a closed-lost stage through Edit lead, where no reason is asked. */
async function fromWonToClosed(asUser: (c: string) => Promise<Page>, testId: string, to: 'rejected' | 'unqualified'): Promise<void> {
  const lead = await wonLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const edit = forms.edit(page);
  // CF-CRM-05's fix may take the lost stages off the Edit form ("or the Edit form does not offer lost stages")
  const offered = await field(edit, 'stage').locator(`option[value="${to}"]`).count();
  if (offered === 1) await saveStage(page, to);
  const selectAfter = await field(edit, 'stage').inputValue();
  await expectNotThrottled(page);
  // CF-CRM-01: the Stage select snaps back to the old stage after the save
  await bug('CF-CRM-01', {
    symptom: async () => {
      expect(offered).toBe(1);
      expect(selectAfter).toBe('won');
    },
    fixed: async () => {
      // the select shows the stage just saved (or the lost stage was never offered)
      if (offered === 1) expect(selectAfter).toBe(to);
    },
  });
  // CF-CRM-05: a lost stage is saved with no reason
  await bug('CF-CRM-05', {
    symptom: async () => {
      expect(offered).toBe(1);
      await expect(okNotice(edit)).toHaveText('Saved.');
      await expect(stagePill(page)).toHaveText(LABEL[to]);
      // no reason notice: there is no reason
      await expect(page.locator('main .notice:not(.bad)').filter({ has: page.locator('strong.t', { hasText: new RegExp(`^${LABEL[to]}$`) }) })).toHaveCount(0);
      const row = await leadRow(lead.id);
      expect(row['stage']).toBe(to);
      expect(row['lost_reason']).toBe('');
      await page.reload();
      await expect(stagePill(page)).toHaveText(LABEL[to]);
    },
    fixed: async () => {
      // a reason is demanded: the lost stage is not offered here, or the save is refused asking for one
      if (offered === 1) {
        await expect(refusal(edit)).toHaveCount(1);
        const title = refusal(edit).locator('strong.t');
        await expect(title).not.toHaveText(GENERIC_INVALID);
        await expect(title).toContainText(/reason/i);
      }
      const row = await leadRow(lead.id);
      expect(row['stage']).toBe('won');
      await page.reload();
      await expect(stagePill(page)).toHaveText('Won');
    },
  });
}

test('T-CRM-123 · From Won to Lost through Edit lead', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromWonToClosed(asUser, testId, 'rejected');
});

test('T-CRM-124 · From Won to Not a fit through Edit lead', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromWonToClosed(asUser, testId, 'unqualified');
});

/** T-CRM-125…130: a handed-over lead's stage, through Edit lead. */
async function fromHandedOver(asUser: (c: string) => Promise<Page>, testId: string, to: Stage): Promise<void> {
  const { lead, projectId, code } = await handedOverLead(apiOf(own, 'sales'), testId);
  const before = await leadRow(lead.id);
  expect(before['stage']).toBe('won');
  expect(before['converted_project_id']).toBe(projectId);
  const page = await salesPage(asUser, lead.id);
  const edit = forms.edit(page);
  // the fix may stop offering the stage select on a converted lead
  const selectable =
    (await field(edit, 'stage').count()) === 1 &&
    (await field(edit, 'stage').isEnabled()) &&
    // a lost stage is not offered to a lead that is not lost (CF-CRM-05)
    (await optionsOf(field(edit, 'stage'))).map(([v]) => v).includes(to);
  if (selectable) await saveStage(page, to);
  await expectNotThrottled(page);
  await bug('CF-CRM-04', {
    symptom: async () => {
      await expect(refusal(edit).locator('strong.t')).toHaveText(GENERIC_INVALID);
      await expect(stagePill(page)).toHaveText('Won');
    },
    fixed: async () => {
      if (selectable) {
        // "This lead became HO-… and cannot change stage"
        await expect(refusal(edit).locator('strong.t')).toContainText(code);
      }
    },
  });
  // unchanged, whichever branch ran
  expect(await leadRow(lead.id)).toEqual(before);
  await page.reload();
  await expect(stagePill(page)).toHaveText('Won');
}

test('T-CRM-125 · From handed over to New is refused generically', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromHandedOver(asUser, testId, 'lead');
});

test('T-CRM-126 · From handed over to Qualified is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromHandedOver(asUser, testId, 'qualified');
});

test('T-CRM-127 · From handed over to Proposal sent is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromHandedOver(asUser, testId, 'proposal_shared');
});

test('T-CRM-128 · From handed over to Negotiating is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromHandedOver(asUser, testId, 'negotiation');
});

test('T-CRM-129 · From handed over to Lost is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromHandedOver(asUser, testId, 'rejected');
});

test('T-CRM-130 · From handed over to Not a fit is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await fromHandedOver(asUser, testId, 'unqualified');
});

test('T-CRM-131 · A handed-over lead\'s notes can still be edited', async ({ asUser, testId }) => {
  const { lead, projectId } = await handedOverLead(apiOf(own, 'sales'), testId);
  const page = await salesPage(asUser, lead.id);
  const edit = forms.edit(page);
  await expect(field(edit, 'stage')).toHaveValue('won');
  await field(edit, 'notes').fill('Kick-off on 6 Oct');
  await submitForm(edit);
  await waitAnswered(page, edit);
  await expect(okNotice(edit)).toHaveText('Saved.');
  const row = await leadRow(lead.id);
  expect(row['notes']).toBe('Kick-off on 6 Oct');
  expect(row['stage']).toBe('won');
  expect(row['converted_project_id']).toBe(projectId);
  await page.reload();
  await expect(field(forms.edit(page), 'notes')).toHaveValue('Kick-off on 6 Oct');
  await expect(stagePill(page)).toHaveText('Won');
});

test('T-CRM-132 · Close as lost, then Save lead without a reload, posts the stale stage', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const page = await salesPage(asUser, lead.id);
  // 1. Close as lost (Lost, reason "Budget frozen till Q1")
  const lost = forms.lost(page);
  await field(lost, 'stage').selectOption('rejected');
  await field(lost, 'reason').fill('Budget frozen till Q1');
  await submitForm(lost);
  await expect(stagePill(page)).toHaveText('Lost');
  expect((await leadRow(lead.id))['stage']).toBe('rejected');

  // 2. Without reloading, Edit lead › City Pune › Save lead
  const edit = forms.edit(page);
  const stageShown = await field(edit, 'stage').inputValue();
  await field(edit, 'city').fill('Pune');
  await submitForm(edit);
  await waitAnswered(page, edit);
  await expectNoCrash(page);
  await expectNotThrottled(page);
  // CF-CRM-01: the select still shows the stage the page was opened with
  await bug('CF-CRM-01', {
    symptom: async () => {
      expect(stageShown).toBe('negotiation');
    },
    fixed: async () => {
      expect(stageShown).toBe('rejected');
    },
  });
  // CF-CRM-04: a Lost lead refuses every save from Edit lead, generically
  await bug('CF-CRM-04', {
    symptom: async () => {
      await expect(refusal(edit).locator('strong.t')).toHaveText(GENERIC_INVALID);
      const row = await leadRow(lead.id);
      expect(row['stage']).toBe('rejected');
      expect(row['city']).toBe('Bengaluru');
    },
    fixed: async () => {
      await expect(okNotice(edit)).toHaveText('Saved.');
      const row = await leadRow(lead.id);
      expect(row['stage']).toBe('rejected');
      expect(row['city']).toBe('Pune');
    },
  });
  await page.reload();
  await expect(stagePill(page)).toHaveText('Lost');
});

test('T-CRM-133 · Hand over, then Save lead without a reload, posts the stale stage', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const page = await salesPage(asUser, lead.id);
  // 1. Hand over to delivery (code HO-<id>, both boxes)
  const drawer = await openHandover(page);
  await field(drawer, 'code').fill(`HO-${lead.id.slice(0, 8)}`);
  await field(drawer, 'scopeConfirmed').check();
  await field(drawer, 'commercialsConfirmed').check();
  await submitForm(forms.handover(page));
  await expect(stagePill(page)).toHaveText('Won');
  expect((await leadRow(lead.id))['stage']).toBe('won');

  // 2. Without reloading, Edit lead › Notes › Save lead
  const edit = forms.edit(page);
  const stageShown = await field(edit, 'stage').inputValue();
  await field(edit, 'notes').fill('Delivery kick-off booked with the client');
  await submitForm(edit);
  await waitAnswered(page, edit);
  await expectNoCrash(page);
  await expectNotThrottled(page);
  // CF-CRM-01: the select still shows the stage the page was opened with
  await bug('CF-CRM-01', {
    symptom: async () => {
      expect(stageShown).toBe('negotiation');
    },
    fixed: async () => {
      expect(stageShown).toBe('won');
    },
  });
  // CF-CRM-04: a handed-over lead refuses every save from Edit lead, generically
  await bug('CF-CRM-04', {
    symptom: async () => {
      await expect(refusal(edit).locator('strong.t')).toHaveText(GENERIC_INVALID);
      const row = await leadRow(lead.id);
      expect(row['stage']).toBe('won');
      expect(row['notes']).toBe('');
    },
    fixed: async () => {
      await expect(okNotice(edit)).toHaveText('Saved.');
      const row = await leadRow(lead.id);
      expect(row['stage']).toBe('won');
      expect(row['notes']).toBe('Delivery kick-off booked with the client');
    },
  });
  await page.reload();
  await expect(stagePill(page)).toHaveText('Won');
});

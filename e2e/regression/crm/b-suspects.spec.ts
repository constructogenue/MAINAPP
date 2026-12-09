import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { uniqueName } from '../support/ids';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  ERROR_PAGE,
  LEADS,
  PROVISION,
  activities,
  apiOf,
  expectCrashPage,
  expectNoCrash,
  field,
  forms,
  handovers,
  leadHeader,
  leadRow,
  lostLead,
  openHandover,
  openLead,
  openLeadPage,
  ownTenant,
  refusal,
  stagePill,
  submitForm,
  tenantOnce,
  timeline,
  userOf,
  type LeadWire,
} from './_helpers-b';

/**
 * T-CRM-215…218: formerly suspects S-35…S-38 (`plan/suspects.md`), all confirmed on
 * the first run and now logged: S-35 is a CF-PRJ-12 instance, S-36…S-38 are
 * CF-RG-24, CF-RG-25 and CF-RG-26, each asserted through `bug()`.
 *
 * T-CRM-215, 216 and 218 run in this worker's own tenant (`ownTenant`). T-CRM-217
 * needs 205 leads, so it has a tenant of its own.
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

async function adminPage(asUser: (c: string) => Promise<Page>, leadId: string): Promise<Page> {
  const page = await asUser(userOf(own, 'admin'));
  await openLeadPage(page, leadId);
  return page;
}

/**
 * S-35, confirmed on the first run, is root cause 3. `crm/actions.ts` updateLead
 * has no 0–100 check (createLead has one), so 101 reaches the contract
 * (`probabilityPct: z.number().int().min(0).max(100)`), whose parse throws out of
 * the action (`packages/contracts/src/api/client.ts:152`) and Next's error page
 * replaces the screen. So the row is CF-PRJ-12.
 */
test('T-CRM-215 · Edit lead: probability 101 is refused with a message, not a crash', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'admin'), testId, 'qualified');
  const before = await leadRow(lead.id);
  const page = await adminPage(asUser, lead.id);
  const edit = forms.edit(page);
  await field(edit, 'probabilityPct').fill('101');
  await submitForm(edit);
  await expect(refusal(edit).or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
      expect(await leadRow(lead.id)).toEqual(before);
    },
    fixed: async () => {
      // a refusal naming Probability; the page survives; the input is kept
      await expectNoCrash(page);
      await expect(refusal(edit).locator('strong.t')).toContainText('Probability');
      await expect(field(edit, 'probabilityPct')).toHaveValue('101');
      expect(await leadRow(lead.id)).toEqual(before);
    },
  });
});

test('T-CRM-216 · Handover keeps a typed LOI date or refuses it when "LOI received" is unticked', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'admin'), testId, 'negotiation');
  const page = await adminPage(asUser, lead.id);
  const drawer = await openHandover(page);
  await field(drawer, 'code').fill(`LOI-${lead.id.slice(0, 8).toUpperCase()}`);
  await field(drawer, 'scopeConfirmed').check();
  await field(drawer, 'commercialsConfirmed').check();
  await field(drawer, 'loiDate').fill('2026-09-15');
  await submitForm(forms.handover(page));
  await expect(refusal(forms.handover(page)).or(leadHeader(page).locator('.pill', { hasText: /^Won$/ })).first()).toBeVisible();
  await expectNoCrash(page);
  const written = await handovers(lead.id);
  await expectNotThrottled(page);
  await bug('CF-RG-24', {
    symptom: async () => {
      // handed over, and the typed date silently dropped: the action sends `loiDate` only when
      // "LOI received" is ticked (`[leadId]/actions.ts`, the `loiReceived && loiDate !== ''` spread)
      await expect(leadHeader(page).locator('.pill')).toHaveText('Won');
      expect(written.map((h) => [h['loi_received'], h['loi_date']])).toEqual([[false, null]]);
    },
    fixed: async () => {
      // refused in the server's words, which name the letter of intent: the date is not dropped, and nothing is handed over
      await expect(refusal(forms.handover(page)).locator('strong.t')).toHaveText(
        /^There is a date for a letter of intent that is marked as not received\.(?: \([A-Z_]+, request [^)]+\))?$/,
      );
      expect(written).toEqual([]);
      expect((await leadRow(lead.id))['converted_project_id']).toBeNull();
    },
  });
  // after a reload: nothing was handed over, so the lead is as it was
  await page.reload();
  await expect(stagePill(page)).toHaveText('Negotiating');
  expect((await leadRow(lead.id))['stage']).toBe('negotiation');
});

test.describe('the 201st lead (own tenant of 205 leads)', () => {
  const big = tenantOnce('s37', ['admin']);
  let tenant: Tenant;
  let target: LeadWire;

  test.beforeAll(async () => {
    // PROVISION covers the tenant; the extra two minutes cover the 205 sequential lead POSTs below
    test.setTimeout(PROVISION + 120_000);
    tenant = await big();
    const admin = apiOf(tenant, 'admin');
    // the lead page reads one window of 200, value-descending: each lead is worth less than
    // the one created before it, so the 201st created is exactly the 201st in that order
    for (let i = 1; i <= 205; i += 1) {
      const made = expectStatus(
        await admin.post<LeadWire>(LEADS, {
          clientName: uniqueName(`Anuvanshik Life Sciences ${String(i).padStart(3, '0')}`, 'T-CRM-217'),
          stage: 'lead',
          estimatedValue: String((1_000 - i) * 100_000),
          probabilityPct: 10,
        }),
        201,
        `lead ${String(i)}`,
      );
      if (i === 201) target = made;
    }
  });

  test('T-CRM-217 · The 201st lead opens from its link', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto(`/crm/${target.id}`);
    const notFound = page.locator('main .empty .es-h').filter({ hasText: /^This lead could not be found$/ });
    await expect(leadHeader(page).or(notFound).first()).toBeVisible();
    await expectNotThrottled(page);
    await bug('CF-RG-25', {
      symptom: async () => {
        // `[leadId]/page.tsx` looks the lead up inside `listLeads` with `limit: '200'`
        await expect(notFound).toBeVisible();
        await expect(leadHeader(page)).toHaveCount(0);
      },
      fixed: async () => {
        await expect(leadHeader(page).locator('h1.pt')).toHaveText(target.clientName);
      },
    });
  });
});

test('T-CRM-218 · The timeline\'s lost entry reads in words, not the raw enum', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const why = 'Lost on price: Zenith Interiors quoted ₹38 lakh';
  const lead = await lostLead(apiOf(own, 'admin'), testId, why);
  expect((await activities(lead.id)).map((a) => a['kind'])).toEqual(['lost']);
  const page = await adminPage(asUser, lead.id);
  const entry = timeline(page).filter({ has: page.locator('.timeline-kind', { hasText: /^Lost$/ }) });
  await expect(entry).toHaveCount(1);
  await expect(entry.locator('p.muted')).toHaveText(why);
  await expectNotThrottled(page);
  await bug('CF-RG-26', {
    symptom: async () => {
      // `lead-depth.ts` markLeadLost writes the summary `Lost — ${input.stage}`
      await expect(entry.locator('strong')).toHaveText('Lost — rejected');
    },
    fixed: async () => {
      // the words a salesperson reads, never the stored enum
      await expect(entry.locator('strong')).toHaveText('Lost');
      await expect(entry).not.toContainText('rejected');
      await expect(entry).not.toContainText('unqualified');
    },
  });
});

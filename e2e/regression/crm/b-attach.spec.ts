import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  PROVISION,
  apiOf,
  field,
  forms,
  handedOverLead,
  leadRow,
  lostLead,
  makeProject,
  openLead,
  openLeadPage,
  ownTenant,
  refusal,
  section,
  stripRequired,
  submit,
  submitForm,
  userOf,
  waitAnswered,
  wonLead,
} from './_helpers-b';

/**
 * T-CRM-195…197: "Attach to the project it became" (`crm/forms.tsx`
 * ConvertLeadForm, `crm/actions.ts` convertLead → `POST /leads/:id/convert`).
 *
 * Every test runs in this worker's own tenant (`ownTenant`); project codes are
 * unique per run (`uniqueCode`).
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

async function salesPage(asUser: (c: string) => Promise<Page>, leadId: string): Promise<Page> {
  const page = await asUser(userOf(own, 'sales'));
  await openLeadPage(page, leadId);
  return page;
}

function attachHeading(page: Page) {
  return section(page, 'Edit lead').locator('h3', { hasText: /^Attach to the project it became$/ });
}

test('T-CRM-195 · Attach a Won lead to its project', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await wonLead(sales, testId);
  const project = await makeProject(apiOf(own, 'admin'), testId, 'KRA', 'won');
  const page = await salesPage(asUser, lead.id);
  const attach = forms.attach(page);
  await field(attach, 'projectId').selectOption({ label: `${project.code} — ${project.name}` });
  await submitForm(attach);
  // each branch waits for its own answer: the refusal under the form, or the section gone
  await expectNotThrottled(page);
  await bug('CF-CRM-06', {
    symptom: async () => {
      await expect(refusal(attach).locator('strong.t')).toHaveText(/^a lead at stage won cannot be converted \(CONFLICT, request [^)]+\)$/);
      await expect(refusal(attach).locator('p')).toHaveText('Nothing was saved.');
      expect((await leadRow(lead.id))['converted_project_id']).toBeNull();
      await page.reload();
      await expect(attachHeading(page)).toHaveCount(1);
    },
    fixed: async () => {
      // the section disappears (it is drawn only while the lead is unconverted) ...
      await expect(attachHeading(page)).toHaveCount(0);
      // ... and with it the form holding the sentence "Attached to the project.": CF-RG-23
      await bug('CF-RG-23', {
        symptom: async () => {
          await expect(page.getByText('Attached to the project.', { exact: true })).toHaveCount(0);
        },
        fixed: async () => {
          await expect(page.getByText('Attached to the project.', { exact: true })).toHaveCount(1);
        },
      });
      expect((await leadRow(lead.id))['converted_project_id']).toBe(project.id);
      await page.reload();
      await expect(attachHeading(page)).toHaveCount(0);
    },
  });
});

test('T-CRM-196 · E1 Attach with no project chosen', async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await wonLead(sales, testId);
  await makeProject(apiOf(own, 'admin'), testId, 'KRA', 'won');
  const before = await leadRow(lead.id);
  const page = await salesPage(asUser, lead.id);
  const attach = forms.attach(page);
  await expect(field(attach, 'projectId')).toHaveValue('');
  await stripRequired(field(attach, 'projectId'));
  await submit(attach).click();
  await waitAnswered(page, attach);
  await expect(refusal(attach).locator('strong.t')).toHaveText('Choose the project this lead became.');
  await expect(refusal(attach).locator('p')).toHaveText('Nothing was saved.');
  expect(await leadRow(lead.id)).toEqual(before);
  await page.reload();
  await expect(attachHeading(page)).toHaveCount(1);
});

test('T-CRM-197 · The Attach section is drawn only for a Won, unconverted lead', async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const open = await openLead(sales, testId, 'negotiation', {}, 'open');
  const lost = await lostLead(sales, testId, 'Went with another contractor', 'lost');
  const won = await wonLead(sales, testId, 'won');
  const { lead: handed } = await handedOverLead(sales, testId, 'HO');
  const page = await asUser(userOf(own, 'sales'));
  for (const [lead, drawn] of [
    [open, 0],
    [lost, 0],
    [won, 1],
    [handed, 0],
  ] as const) {
    await openLeadPage(page, lead.id);
    await expect(attachHeading(page), `${lead.stage} lead`).toHaveCount(drawn);
    await expect(forms.attach(page), `${lead.stage} lead`).toHaveCount(drawn);
  }
});

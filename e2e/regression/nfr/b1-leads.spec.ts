import type { Page } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import { isOpen } from '../support/known-bugs';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { uniqueCode, uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { cellOf, listedCodes, open as openProjects } from '../projects/_helpers';
import { STANDARD, STANDARD_TYPED, editForm, field, fillLead, open as openStaff, openLead, openNewLead, rowOf } from '../crm/_helpers-a';
import { fact, forms, openHandover, openLeadPage, projectsCoded, stagePill, submitForm } from '../crm/_helpers-b';
import { expectOwnBucket } from '../security/_helpers-b';
import { asApi, testAddress, userOf } from '../orders/_helpers';
import {
  expectAccepted,
  expectDecimalComma,
  expectIndianForms,
  expectNegative,
  expectTooPrecise,
  settle,
  valueOf,
  type Outcome,
  type Subject,
} from './_helpers-b1';

test.describe.configure({ mode: 'default' });

const LABEL = 'Estimated value';

async function leadValues(tenant: Tenant, clientName: string): Promise<string[]> {
  return (
    await db.many(`SELECT estimated_value::text AS v FROM projects.leads WHERE tenant_id = $1 AND client_name = $2`, [tenant.id, clientName])
  ).map((r) => String(r['v']));
}

/** New lead › Estimated value, on the drawer of the Leads list, as `director`. */
function newLead(tenant: Tenant, page: Page, testId: string): Subject {
  return {
    label: LABEL,
    screenLabel: LABEL,
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const client = uniqueName(`Tarangini Biotech ${String(n)}`, testId);
      await openStaff(page, '/crm');
      const d = await openNewLead(page);
      await formHydrated(field(d, 'clientName'));
      await fillLead(d, { clientName: client, ...STANDARD_TYPED, estimatedValue: typed });
      await d.getByRole('button', { name: 'Add to pipeline' }).click();
      const answer = await settle(page, d);
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(field(d, 'estimatedValue'));
      const stored = await leadValues(tenant, client);
      let shown = '';
      if (answer.verdict === 'saved') {
        await openStaff(page, `/crm?q=${encodeURIComponent(client)}`);
        shown = ((await rowOf(page, client).locator('td.num').textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

/** Edit lead › Estimated value, on the lead's own page (`Save lead`), as `director`. A fresh lead each attempt: a refusal leaves version 1. */
function editLead(tenant: Tenant, page: Page, testId: string): Subject {
  return {
    label: LABEL,
    screenLabel: LABEL,
    resetsTo: '45,00,000.00',
    attempt: async (typed, n): Promise<Outcome> => {
      const lead = await openLead(asApi(userOf(tenant, 'director')), { clientName: uniqueName(`Tarangini Biotech ${String(n)}`, testId), ...STANDARD });
      await openStaff(page, `/crm/${lead.id}`);
      const form = editForm(page);
      await formHydrated(field(form, 'clientName'));
      await field(form, 'estimatedValue').fill(typed);
      await form.getByRole('button', { name: 'Save lead' }).click();
      const answer = await settle(page, form);
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(field(form, 'estimatedValue'));
      const row = await db.one(`SELECT version, estimated_value::text AS estimated_value FROM projects.leads WHERE tenant_id = $1 AND id = $2`, [tenant.id, lead.id]);
      const stored = row['version'] === 1 ? [] : [String(row['estimated_value'])];
      let shown = '';
      if (answer.verdict === 'saved') {
        await page.reload();
        shown = ((await fact(page, 'Value').textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

/** Lead handover › Contract value, on the drawer of a Negotiating lead, as `director`; the project is read on the Projects list as `director`. */
function handover(tenant: Tenant, page: Page, viewer: Page, testId: string): Subject {
  return {
    label: 'Contract value',
    screenLabel: 'Contract value',
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const lead = await openLead(asApi(userOf(tenant, 'director')), { clientName: uniqueName(`Tarangini Biotech ${String(n)}`, testId), stage: 'negotiation', ...STANDARD });
      const code = uniqueCode(`HO${String(n)}`, testId, 32);
      await openLeadPage(page, lead.id);
      const drawer = await openHandover(page);
      await field(drawer, 'code').fill(code);
      await field(drawer, 'originalValue').fill(typed);
      await field(drawer, 'scopeConfirmed').check();
      await field(drawer, 'commercialsConfirmed').check();
      await submitForm(forms.handover(page));
      // the drawer unmounts once the lead is converted (CF-RG-23), so the Won pill is the answer
      const answer = await settle(page, forms.handover(page), stagePill(page).filter({ hasText: /^Won$/ }));
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(field(forms.handover(page), 'originalValue'));
      const stored = (await projectsCoded(tenant, code)).map((r) => String(r['original_value']));
      let shown = '';
      if (answer.verdict === 'saved') {
        await openProjects(viewer, `/projects?q=${encodeURIComponent(code)}`);
        // the table must be drawn before its column heads are read
        expect(await listedCodes(viewer)).toEqual([code]);
        shown = ((await (await cellOf(viewer, code, 'Contract')).textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

// ---- rows

test('T-NFR-082 · New lead › Estimated value: Indian grouping and ₹ accepted', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = newLead(tenant, page, testId);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
  // the calls this module makes are filed under this test's own rate-limit address, not the runner's (checked once, here)
  await expectOwnBucket(testAddress());
});

test('T-NFR-083 · New lead › Estimated value: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = newLead(tenant, page, testId);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-084 · New lead › Estimated value: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = newLead(tenant, page, testId);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-085 · New lead › Estimated value: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = newLead(tenant, page, testId);
  await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-CRM-09', crash: 'CF-PRJ-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12') });
});

test('T-NFR-086 · New lead › Estimated value: three decimals', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = newLead(tenant, page, testId);
  await expectTooPrecise(s, '1000.555', 2);
});

test('T-NFR-087 · Edit lead › Estimated value: Indian grouping and ₹ accepted', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = editLead(tenant, page, testId);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-088 · Edit lead › Estimated value: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = editLead(tenant, page, testId);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-089 · Edit lead › Estimated value: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = editLead(tenant, page, testId);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-090 · Edit lead › Estimated value: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = editLead(tenant, page, testId);
  await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-CRM-09', crash: 'CF-PRJ-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12') });
});

test('T-NFR-091 · Edit lead › Estimated value: three decimals', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = editLead(tenant, page, testId);
  await expectTooPrecise(s, '1000.555', 2);
});

test('T-NFR-092 · Lead handover › Contract value: Indian grouping and ₹ accepted', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const viewer = await asUser(userOf(tenant, 'director'));
  const s = handover(tenant, page, viewer, testId);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-093 · Lead handover › Contract value: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const viewer = await asUser(userOf(tenant, 'director'));
  const s = handover(tenant, page, viewer, testId);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' }, { crash: 'CF-CRM-12' });
});

test('T-NFR-094 · Lead handover › Contract value: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const viewer = await asUser(userOf(tenant, 'director'));
  const s = handover(tenant, page, viewer, testId);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00'], 'CF-CRM-12');
});

test('T-NFR-095 · Lead handover › Contract value: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const viewer = await asUser(userOf(tenant, 'director'));
  const s = handover(tenant, page, viewer, testId);
  await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-CRM-09', crash: 'CF-CRM-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-CRM-12') });
});

test('T-NFR-096 · Lead handover › Contract value: three decimals', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const viewer = await asUser(userOf(tenant, 'director'));
  const s = handover(tenant, page, viewer, testId);
  await expectTooPrecise(s, '1000.555', 2, 'CF-CRM-12');
});

import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { uniqueName } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  API_DOWN,
  LEADS,
  PROVISION,
  STAGE_LABEL,
  STANDARD,
  STANDARD_TYPED,
  activityCount,
  countContaining,
  drawer,
  expectCrashPage,
  expectNoCrash,
  field,
  fillLead,
  listTitle,
  headerNewLead,
  headerPill,
  holdActions,
  trackActions,
  leadCount,
  leadNamed,
  notThrottled,
  notice,
  open,
  openNewLead,
  optionsOf,
  ownTenant,
  padTo,
  pageSub,
  refusal,
  rowOf,
  rupees,
  section,
  userOf,
  waitAnswered,
  type TypedLead,
} from './_helpers-a';

/**
 * T-CRM-044…066: the New lead drawer (`crm/new-lead-drawer.tsx`, `crm/forms.tsx`
 * NewLeadForm, `crm/actions.ts` createLead).
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"), run in order on one worker, so a
 * "count unchanged" and the header total are this file's alone.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenant('new', ['admin', 'sales', 'zero'], async () => null);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function sales(asUser: (c: string) => Promise<Page>): Promise<{ tenant: Tenant; page: Page }> {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  return { tenant, page };
}

/** Fill the standard lead data under a unique client name, with any overrides. */
async function fillStandard(d: Locator, clientName: string, over: TypedLead = {}): Promise<void> {
  await fillLead(d, { clientName, ...STANDARD_TYPED, ...over });
}

async function submit(d: Locator): Promise<void> {
  await d.getByRole('button', { name: 'Add to pipeline' }).click();
}

test('T-CRM-044 · New lead drawer opens with the right fields, and closes writing nothing', async ({ asUser }) => {
  const { tenant, page } = await sales(asUser);
  const before = await leadCount(tenant);
  const d = await openNewLead(page);
  await expect(d.locator('h5.ct')).toHaveText('New lead');
  await expect(d.locator('.field > label')).toHaveText([
    'Client',
    'Contact',
    'Phone',
    'Email',
    'Stage',
    'Estimated value',
    'Probability (%)',
    'Expected close',
    'Project type',
    'Source',
    'City',
    'Consultant',
    'Notes',
  ]);
  // the starred fields of the plan are the `required` ones
  for (const name of ['clientName', 'stage', 'estimatedValue', 'probabilityPct']) await expect(field(d, name)).toHaveAttribute('required', '');
  for (const name of ['contactName', 'phone', 'email', 'expectedClose', 'projectType', 'source', 'city', 'consultant']) {
    await expect(field(d, name)).not.toHaveAttribute('required', '');
  }
  await expect(field(d, 'stage')).toHaveValue('lead');
  expect(await optionsOf(field(d, 'stage'))).toEqual([
    ['', 'Choose…'],
    ['lead', 'New'],
    ['qualified', 'Qualified'],
    ['proposal_shared', 'Proposal sent'],
    ['negotiation', 'Negotiating'],
  ]);
  await expect(field(d, 'estimatedValue')).toHaveAttribute('placeholder', '0.00');
  await expect(field(d, 'estimatedValue')).toHaveValue('');
  await expect(field(d, 'probabilityPct')).toHaveValue('50');
  await expect(field(d, 'expectedClose')).toHaveAttribute('type', 'date');
  await expect(d.getByRole('button', { name: 'Add to pipeline' })).toBeEnabled();

  await d.getByRole('button', { name: 'Close' }).click();
  await expect(drawer(page)).toHaveCount(0);
  expect(await leadCount(tenant)).toBe(before);
  // and after a reload: still closed, still nothing written
  await page.reload();
  await expect(drawer(page)).toHaveCount(0);
  expect(await leadCount(tenant)).toBe(before);
});

test('T-CRM-045 · Add to pipeline with every field', async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Tarangini Biotech Private Limited', testId);
  const notes = 'Second-floor lab, 18,000 sq ft. Wants the pantry moved to the east side.';
  const d = await openNewLead(page);
  await fillStandard(d, client, { notes });
  await holdActions(page, '/crm');
  await submit(d);
  const button = d.locator('button[type="submit"]');
  await expect(button).toHaveText('Adding…');
  await expect(button).toBeDisabled();
  await expect(notice(d)).toHaveText(`${client} added to the pipeline.`);

  await d.getByRole('button', { name: 'Close' }).click();
  const row = rowOf(page, client);
  await expect(row).toHaveCount(1);
  await expect(row.locator('.pill')).toHaveText('New');
  await expect(row.locator('td[data-p="1"] > span > span.sub')).toHaveText('Office fit-out · Bengaluru');
  await page.reload();
  await expect(rowOf(page, client)).toHaveCount(1);
  await expect(rowOf(page, client).locator('.pill')).toHaveText('New');
  await expect(rowOf(page, client).locator('td[data-p="1"] > span > span.sub')).toHaveText('Office fit-out · Bengaluru');

  const lead = await leadNamed(tenant, client);
  expect({ ...lead, id: undefined }).toEqual({
    id: undefined,
    stage: 'lead',
    estimated_value: '450000000',
    probability_pct: 30,
    contact_name: 'Meera Joshi',
    phone: '+91 98450 12345',
    email: 'meera.joshi@tarangini-biotech.example',
    project_type: 'Office fit-out',
    source: 'Architect referral',
    city: 'Bengaluru',
    consultant: 'Studio Kaarigar',
    notes,
    version: 1,
    lost_reason: '',
    owner_id: null,
    expected_close: STANDARD.expectedClose,
    closed_on: null,
  });
});

test('T-CRM-046 · New lead can be created straight into Lost or Not a fit, with no reason', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  // both closed stages the drawer offers: Lost (`rejected`) and Not a fit (`unqualified`)
  const outcomes: Array<{ stage: 'rejected' | 'unqualified'; client: string; offered: boolean; answer: string; written: number }> = [];
  for (const stage of ['rejected', 'unqualified'] as const) {
    const client = uniqueName(`Nirmalya Foods ${stage}`, testId);
    await open(page, '/crm');
    const d = await openNewLead(page);
    const offered = (await optionsOf(field(d, 'stage'))).map(([v]) => v).includes(stage);
    let answer = '';
    if (offered) {
      await fillStandard(d, client, { stage });
      await submit(d);
      await waitAnswered(page, d);
      await expectNoCrash(page);
      answer = (await notice(d).count()) === 1 ? `ok: ${(await notice(d).textContent()) ?? ''}` : `refused: ${(await refusal(d).textContent()) ?? ''}`;
    }
    outcomes.push({ stage, client, offered, answer, written: await countContaining(tenant, client) });
  }
  await notThrottled(page);
  await bug('CF-CRM-05', {
    symptom: async () => {
      for (const o of outcomes) {
        expect([o.offered, o.answer, o.written]).toEqual([true, `ok: ${o.client} added to the pipeline.`, 1]);
        const lead = await leadNamed(tenant, o.client);
        expect([lead['stage'], lead['lost_reason']]).toEqual([o.stage, '']);
        expect(await activityCount(lead.id, 'lost')).toBe(0);
        await open(page, `/crm/${lead.id}`);
        for (const reload of [false, true]) {
          if (reload) await page.reload();
          await expect(headerPill(page)).toHaveText(STAGE_LABEL[o.stage]);
          // the reason notice is drawn only for a closed lead WITH a reason
          await expect(page.locator('main .notice').filter({ has: page.locator('strong.t', { hasText: new RegExp(`^${STAGE_LABEL[o.stage]}$`) }) })).toHaveCount(0);
        }
      }
    },
    fixed: async () => {
      // each closed stage is not offered on create, or is refused for want of a reason
      for (const o of outcomes) {
        if (o.offered) expect(o.answer).toMatch(/^refused: .*reason/i);
        expect(o.written).toBe(0);
      }
    },
  });
});

test('T-CRM-047 · The contact typed on New lead is not a Contact', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Tarangini Biotech Private Limited', testId);
  const d = await openNewLead(page);
  await fillStandard(d, client);
  await submit(d);
  await expect(notice(d)).toHaveText(`${client} added to the pipeline.`);
  const lead = await leadNamed(tenant, client);
  expect(lead['contact_name']).toBe('Meera Joshi');
  await open(page, `/crm/${lead.id}`);
  const contacts = section(page, 'Contacts');
  const contactRows = Number(await db.value(`SELECT count(*)::int FROM projects.lead_contacts WHERE lead_id = $1`, [lead.id]));
  await notThrottled(page);
  await bug('J-03', {
    symptom: async () => {
      await expect(contacts.locator('h2.ct .sub')).toHaveText('0 people');
      await expect(contacts.locator('.empty .es-h')).toHaveText('Nobody recorded');
      expect(contactRows).toBe(0);
    },
    fixed: async () => {
      const row = contacts.locator('table tbody tr').filter({ hasText: 'Meera Joshi' });
      await expect(row).toHaveCount(1);
      await expect(row.locator('td').nth(2)).toHaveText('+91 98450 12345');
      await expect(row.locator('td').nth(3)).toHaveText('meera.joshi@tarangini-biotech.example');
      expect(contactRows).toBe(1);
    },
  });
});

test('T-CRM-048 · E1 New lead: Client left empty', async ({ asUser }) => {
  const { tenant, page } = await sales(asUser);
  const before = await leadCount(tenant);
  const d = await openNewLead(page);
  await fillLead(d, { ...STANDARD_TYPED });
  await submit(d);
  // the browser blocks the first: the empty required Client is :invalid and no refusal is drawn
  expect(await field(d, 'clientName').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  await expect(refusal(d)).toHaveCount(0);

  // then without `required`, once React owns the form (rule 16)
  await formHydrated(field(d, 'clientName'));
  await field(d, 'clientName').evaluate((el) => el.removeAttribute('required'));
  await submit(d);
  await expect(refusal(d).locator('strong.t')).toHaveText('A client name and a stage are both required.');
  await expect(refusal(d).locator('p')).toHaveText('Nothing was saved.');
  await expectNoCrash(page);
  expect(await leadCount(tenant)).toBe(before);
});

test('T-CRM-049 · E1 New lead: Estimated value left empty', async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Jalatarang Foods Private Limited', testId);
  const d = await openNewLead(page);
  await fillStandard(d, client, { estimatedValue: '' });
  await formHydrated(field(d, 'estimatedValue'));
  await field(d, 'estimatedValue').evaluate((el) => el.removeAttribute('required'));
  await submit(d);
  await expect(refusal(d).locator('strong.t')).toHaveText('Estimated value: nothing was entered');
  await expect(refusal(d).locator('p')).toHaveText('Nothing was saved.');
  await expectNoCrash(page);
  expect(await countContaining(tenant, client)).toBe(0);
});

test('T-CRM-050 · E2 amounts written the Indian way are refused, with no hint of what is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  // typed → the paise it means
  const cases: Array<[string, string]> = [
    ['2.5 lakh', '25000000'],
    ['1 crore', '1000000000'],
    ['5,000/-', '500000'],
    ['Rs. 5000', '500000'],
  ];
  const outcomes: Array<{ typed: string; paise: string; client: string; refusal: string; stored: string[] }> = [];
  for (const [i, [typed, paise]] of cases.entries()) {
    const client = uniqueName(`Agarwal & Sons ${String(i + 1)}`, testId);
    await open(page, '/crm');
    const d = await openNewLead(page);
    await fillStandard(d, client, { estimatedValue: typed });
    await submit(d);
    await waitAnswered(page, d);
    await expectNoCrash(page);
    const text = (await refusal(d).count()) === 0 ? '' : ((await refusal(d).locator('strong.t').textContent()) ?? '');
    const stored = (
      await db.many(`SELECT estimated_value::text AS v FROM projects.leads WHERE tenant_id = $1 AND client_name = $2`, [tenant.id, client])
    ).map((r) => String(r['v']));
    outcomes.push({ typed, paise, client, refusal: text, stored });
  }
  await notThrottled(page);
  await bug('D-04', {
    symptom: async () => {
      expect(outcomes.map((o) => [o.refusal, o.stored])).toEqual(cases.map(([typed]) => [`Estimated value: "${typed}" is not a number`, []]));
    },
    fixed: async () => {
      for (const o of outcomes) {
        // accepted as the amount it means, or refused with an example written in figures
        if (o.stored.length > 0) expect(o.stored).toEqual([o.paise]);
        else expect(o.refusal).toMatch(/Estimated value.*(e\.g\.|for example|like)\s*₹?\s*\d/i);
      }
    },
  });
});

test('T-CRM-051 · E2 a comma used as the decimal point multiplies the value', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Kanchanjunga Textiles Private Limited', testId);
  const d = await openNewLead(page);
  await fillStandard(d, client, { estimatedValue: '2500,50' });
  await submit(d);
  await waitAnswered(page, d);
  await expectNoCrash(page);
  const stored = await db.many(`SELECT estimated_value::text AS v FROM projects.leads WHERE tenant_id = $1 AND client_name = $2`, [tenant.id, client]);
  await notThrottled(page);
  await bug('D-01', {
    symptom: async () => {
      await expect(notice(d)).toHaveText(`${client} added to the pipeline.`);
      expect(stored.map((r) => r['v'])).toEqual(['25005000']);
      await d.getByRole('button', { name: 'Close' }).click();
      await expect(rowOf(page, client).locator('td.num')).toHaveText('₹2,50,050.00');
      await page.reload();
      await expect(rowOf(page, client).locator('td.num')).toHaveText('₹2,50,050.00');
    },
    fixed: async () => {
      // refused ("use a point for decimals"), or read as ₹2,500.50
      if (stored.length === 0) await expect(refusal(d)).toContainText(/Estimated value/);
      else expect(stored.map((r) => r['v'])).toEqual(['250050']);
    },
  });
});

test('T-CRM-052 · E2 three decimals are refused, naming the field', async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Sthapatya Realty Private Limited', testId);
  const d = await openNewLead(page);
  await fillStandard(d, client, { estimatedValue: '1000.555' });
  await submit(d);
  await expect(refusal(d).locator('strong.t')).toHaveText('Estimated value: "1000.555" has more precision than this field holds (2 decimal places)');
  await expect(refusal(d).locator('p')).toHaveText('Nothing was saved.');
  await expectNoCrash(page);
  expect(await countContaining(tenant, client)).toBe(0);
});

test('T-CRM-053 · E2 probability `50%` refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Varunika Beverages Private Limited', testId);
  const d = await openNewLead(page);
  await fillStandard(d, client, { probabilityPct: '50%' });
  await submit(d);
  await waitAnswered(page, d);
  await expectNoCrash(page);
  const written = await countContaining(tenant, client);
  await notThrottled(page);
  await bug('D-04', {
    symptom: async () => {
      await expect(refusal(d).locator('strong.t')).toHaveText('Probability: "50%" is not a number');
      expect(written).toBe(0);
    },
    fixed: async () => {
      await expect(notice(d)).toHaveText(`${client} added to the pipeline.`);
      expect((await leadNamed(tenant, client))['probability_pct']).toBe(50);
    },
  });
});

test('T-CRM-054 · E2 probability `50.0` gets developer wording', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Sugandhi Perfumers Private Limited', testId);
  const d = await openNewLead(page);
  await fillStandard(d, client, { probabilityPct: '50.0' });
  await submit(d);
  await waitAnswered(page, d);
  await expectNoCrash(page);
  // in both branches: nothing written
  expect(await countContaining(tenant, client)).toBe(0);
  await notThrottled(page);
  await bug('D-16', {
    symptom: async () => {
      await expect(refusal(d).locator('strong.t')).toHaveText('Probability: "50.0" has more precision than this field holds (0 decimal places)');
    },
    fixed: async () => {
      await expect(refusal(d).locator('strong.t')).toHaveText('Probability is a whole number, like 50');
    },
  });
});

test('T-CRM-055 · E2 lead email and phone take any text', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  // 1. a bad email and a bad phone; 2. a good email with the same bad phone, so the phone's own check is seen
  const attempts = [
    { client: uniqueName('Agarwal Hardware Mart', testId), email: 'rajesh at agarwal dot com', phone: 'call after 6pm' },
    { client: uniqueName('Agarwal Hardware Mart phone', testId), email: 'rajesh@agarwal-hardware.example', phone: 'call after 6pm' },
  ];
  const outcomes: Array<{ answer: string; stored: Array<[unknown, unknown]> }> = [];
  for (const a of attempts) {
    await open(page, '/crm');
    const d = await openNewLead(page);
    await fillStandard(d, a.client, { email: a.email, phone: a.phone });
    await submit(d);
    await waitAnswered(page, d);
    await expectNoCrash(page);
    const answer = (await notice(d).count()) === 1 ? `ok: ${(await notice(d).textContent()) ?? ''}` : `refused: ${(await refusal(d).textContent()) ?? ''}`;
    const stored = (await db.many(`SELECT email, phone FROM projects.leads WHERE tenant_id = $1 AND client_name = $2`, [tenant.id, a.client])).map(
      (r): [unknown, unknown] => [r['email'], r['phone']],
    );
    outcomes.push({ answer, stored });
  }
  await notThrottled(page);
  await bug('D-15', {
    symptom: async () => {
      expect(outcomes).toEqual(attempts.map((a) => ({ answer: `ok: ${a.client} added to the pipeline.`, stored: [[a.email, a.phone]] })));
      await page.reload();
      for (const a of attempts) await expect(rowOf(page, a.client)).toHaveCount(1);
    },
    fixed: async () => {
      expect(outcomes[0]?.answer).toMatch(/^refused: .*email/i);
      expect(outcomes[1]?.answer).toMatch(/^refused: .*phone/i);
      expect(outcomes.map((o) => o.stored)).toEqual([[], []]);
    },
  });
});

test('T-CRM-056 · E2 an expected close in the past is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Purvanchal Logistics Private Limited', testId);
  const d = await openNewLead(page);
  await fillStandard(d, client, { expectedClose: '2020-01-01' });
  await submit(d);
  await waitAnswered(page, d);
  await expectNoCrash(page);
  const written = await countContaining(tenant, client);
  await notThrottled(page);
  await bug('D-13', {
    symptom: async () => {
      await expect(notice(d)).toHaveText(`${client} added to the pipeline.`);
      expect((await leadNamed(tenant, client))['expected_close']).toBe('2020-01-01');
      await page.reload();
      await expect(rowOf(page, client)).toHaveCount(1);
    },
    fixed: async () => {
      // refused or questioned: either way, not stored as typed without a word
      await expect(refusal(d)).toContainText(/close/i);
      expect(written).toBe(0);
    },
  });
});

test('T-CRM-057 · E3 value 0, and a very large value, are stored exactly', async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const zero = uniqueName('Shunya Studios LLP', testId);
  const huge = uniqueName('Mahasagar Ports Limited', testId);
  for (const [client, typed] of [
    [zero, '0'],
    [huge, '99,99,99,99,999.99'],
  ] as const) {
    await open(page, '/crm');
    const d = await openNewLead(page);
    await fillStandard(d, client, { estimatedValue: typed });
    await submit(d);
    await expect(notice(d)).toHaveText(`${client} added to the pipeline.`);
  }
  expect((await leadNamed(tenant, zero))['estimated_value']).toBe('0');
  // ₹99,99,99,99,999.99 is 9,999,999,999,999 paise
  expect((await leadNamed(tenant, huge))['estimated_value']).toBe('9999999999999');
  await page.reload();
  await expect(rowOf(page, zero).locator('td.num')).toHaveText('₹0.00');
  await expect(rowOf(page, huge).locator('td.num')).toHaveText('₹99,99,99,99,999.99');
});

test('T-CRM-058 · E3 a negative value gets a generic refusal', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(30_000);
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Rinamukti Finance Limited', testId);
  const d = await openNewLead(page);
  await fillStandard(d, client, { estimatedValue: '-50,000' });
  await submit(d);
  await waitAnswered(page, d);
  await expectNoCrash(page);
  // in both branches: nothing written
  expect(await countContaining(tenant, client)).toBe(0);
  await notThrottled(page);
  await bug('CF-PRJ-18', {
    symptom: async () => {
      await expect(refusal(d).locator('strong.t')).toHaveText(/^Some of the submitted values are not valid\. \(VALIDATION_FAILED, request [^)]+\)$/);
    },
    fixed: async () => {
      await expect(refusal(d).locator('strong.t')).toHaveText('Estimated value cannot be negative');
    },
  });
});

test('T-CRM-059 · E3 probability 0, 100 and 101', async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const made: string[] = [];
  for (const pct of ['0', '100']) {
    const client = uniqueName(`Sambhavana Ventures ${pct}`, testId);
    await open(page, '/crm');
    const d = await openNewLead(page);
    await fillStandard(d, client, { probabilityPct: pct });
    await submit(d);
    await expect(notice(d)).toHaveText(`${client} added to the pipeline.`);
    expect((await leadNamed(tenant, client))['probability_pct']).toBe(Number(pct));
    made.push(client);
  }
  const over = uniqueName('Sambhavana Ventures 101', testId);
  await open(page, '/crm');
  const d = await openNewLead(page);
  await fillStandard(d, over, { probabilityPct: '101' });
  await submit(d);
  await expect(refusal(d).locator('strong.t')).toHaveText('Probability is a whole percent between 0 and 100.');
  await expect(refusal(d).locator('p')).toHaveText('Nothing was saved.');
  expect(await countContaining(tenant, over)).toBe(0);
  expect(await countContaining(tenant, `· ${testId} ·`)).toBe(2);
  await page.reload();
  for (const client of made) await expect(rowOf(page, client)).toHaveCount(1);
});

test('T-CRM-060 · E3 a client name over 200 characters crashes the page (RC3, lead form)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(30_000);
  const { tenant, page } = await sales(asUser);
  const c200 = padTo(`${uniqueName('Tarangini Biotech 200', testId)} `, 200);
  const c201 = padTo(`${uniqueName('Tarangini Biotech 201', testId)} `, 201);
  let d = await openNewLead(page);
  await fillStandard(d, c200);
  await submit(d);
  await expect(notice(d)).toHaveText(`${c200} added to the pipeline.`);
  expect((await leadNamed(tenant, c200))['stage']).toBe('lead');

  await open(page, '/crm');
  await expect(rowOf(page, c200)).toHaveCount(1);
  d = await openNewLead(page);
  await fillStandard(d, c201);
  await submit(d);
  await waitAnswered(page, d);
  // in both branches: one row, the 200-character one
  expect(await countContaining(tenant, uniqueName('Tarangini Biotech 201', testId))).toBe(0);
  expect(await countContaining(tenant, uniqueName('Tarangini Biotech 200', testId))).toBe(1);
  await notThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusal(d)).toContainText(/Client/);
      // CF-CRM-09 (a refusal resets the form) is T-CRM-065's subject; gated so this goes red for CF-PRJ-12 alone
      if (!isOpen('CF-CRM-09')) await expect(field(d, 'clientName')).toHaveValue(c201);
    },
  });
});

test('T-CRM-061 · E3 a phone over 32 characters crashes the page (RC3, lead form)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(30_000);
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Tarangini Biotech Private Limited', testId);
  const phone = '+91 98450 12345 / +91 80 4123 4567 ext 22';
  expect(phone).toHaveLength(41);
  const d = await openNewLead(page);
  await fillStandard(d, client, { phone });
  await submit(d);
  await waitAnswered(page, d);
  expect(await countContaining(tenant, client)).toBe(0);
  await notThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusal(d)).toContainText(/Phone/);
      if (!isOpen('CF-CRM-09')) await expect(field(d, 'phone')).toHaveValue(phone);
    },
  });
});

test('T-CRM-062 · E4 a zero-role login can create a lead', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'zero'));
  await open(page, '/crm');
  const uiClient = uniqueName('Tarangini Biotech UI', testId);
  const apiClient = uniqueName('Tarangini Biotech API', testId);
  const drawn = await headerNewLead(page).count();
  let added = '';
  if (drawn === 1) {
    const d = await openNewLead(page);
    await fillStandard(d, uiClient);
    await submit(d);
    await waitAnswered(page, d);
    added = (await notice(d).count()) === 0 ? '' : ((await notice(d).textContent()) ?? '');
  }
  const res = await api(userOf(tenant, 'zero')).post(LEADS, { clientName: apiClient, stage: 'lead', estimatedValue: '450000000', probabilityPct: 30 });
  const uiRows = await countContaining(tenant, uiClient);
  const apiRows = await countContaining(tenant, apiClient);
  await notThrottled(page);
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      expect(drawn).toBe(1);
      expect(added).toBe(`${uiClient} added to the pipeline.`);
      expect(uiRows).toBe(1);
      expect(res.status).toBe(201);
      expect(apiRows).toBe(1);
      await page.reload();
      await expect(rowOf(page, uiClient)).toHaveCount(1);
      await expect(rowOf(page, apiClient)).toHaveCount(1);
    },
    fixed: async () => {
      expect(drawn).toBe(0);
      expect(res.status).toBe(403);
      expect([uiRows, apiRows]).toEqual([0, 0]);
    },
  });
});

test('T-CRM-063 · E5 New lead with the API down', async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Tarangini Biotech Private Limited', testId);
  const d = await openNewLead(page);
  await fillStandard(d, client);
  // the action is answered by the dead-API copy of the staff app (plan/20 "Action rerouted to dead API")
  await rerouteActionsToDead(page, 'web');
  await submit(d);
  await expect(refusal(d).locator('strong.t')).toHaveText(API_DOWN);
  await expect(refusal(d).locator('p')).toHaveText('Nothing was saved.');
  // the drawer and the page survive
  await expect(drawer(page)).toBeVisible();
  await expect(listTitle(page)).toHaveText('All leads');
  await expectNoCrash(page);
  expect(await countContaining(tenant, client)).toBe(0);
});

test('T-CRM-064 · E7 double click on Add to pipeline makes one lead', async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Tarangini Biotech Private Limited', testId);
  const d = await openNewLead(page);
  await fillStandard(d, client);
  await holdActions(page, '/crm');
  const actions = trackActions(page);
  await d.getByRole('button', { name: 'Add to pipeline' }).dblclick();
  const button = d.locator('button[type="submit"]');
  await expect(button).toHaveText('Adding…');
  await expect(button).toBeDisabled();
  await expect(notice(d)).toHaveText(`${client} added to the pipeline.`);
  // every server-action POST the double click sent has its answer, before the database is read
  await actions.settled();
  expect(await countContaining(tenant, client)).toBe(1);
  await page.reload();
  await expect(rowOf(page, client)).toHaveCount(1);
});

test('T-CRM-065 · E8 a refused New lead wipes the typed fields', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName('Tarangini Biotech Private Limited', testId);
  const typed: TypedLead = { clientName: client, ...STANDARD_TYPED, stage: 'qualified', estimatedValue: '12.345', notes: 'Met the FM on site.' };
  const d = await openNewLead(page);
  await fillLead(d, typed);
  await submit(d);
  await expect(refusal(d).locator('strong.t')).toHaveText('Estimated value: "12.345" has more precision than this field holds (2 decimal places)');
  expect(await countContaining(tenant, client)).toBe(0);
  const now = async (): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const name of Object.keys(typed)) out[name] = await field(d, name).inputValue();
    return out;
  };
  const after = await now();
  await notThrottled(page);
  await bug('CF-CRM-09', {
    symptom: async () => {
      expect(after).toEqual({
        clientName: '',
        contactName: '',
        phone: '',
        email: '',
        estimatedValue: '',
        probabilityPct: '50',
        expectedClose: '',
        projectType: '',
        source: '',
        city: '',
        consultant: '',
        stage: 'lead',
        notes: '',
      });
    },
    fixed: async () => {
      expect(after).toEqual(typed);
    },
  });
});

test('T-CRM-066 · The same client and phone can be entered twice', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await sales(asUser);
  const client = uniqueName("M/s. Agarwal & Sons (O'Brien's) Pvt. Ltd.", testId);
  const salesApi = api(userOf(tenant, 'sales'));
  const totalOf = async (): Promise<string> =>
    expectStatus(await salesApi.get<{ totals: { total: string } }>(`${LEADS}?limit=1`), 200, 'list leads').totals.total;
  const before = BigInt(await totalOf());
  const answers: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    await open(page, '/crm');
    const d = await openNewLead(page);
    await fillStandard(d, client, { phone: '+91 98765 43210', estimatedValue: '5,00,000' });
    await submit(d);
    await waitAnswered(page, d);
    answers.push((await notice(d).count()) === 1 ? `ok: ${(await notice(d).textContent()) ?? ''}` : `refused: ${(await refusal(d).textContent()) ?? ''}`);
  }
  const stored = await db.many(`SELECT phone FROM projects.leads WHERE tenant_id = $1 AND client_name = $2`, [tenant.id, client]);
  await notThrottled(page);
  await bug('D-12', {
    symptom: async () => {
      expect(answers).toEqual([`ok: ${client} added to the pipeline.`, `ok: ${client} added to the pipeline.`]);
      expect(stored.map((r) => r['phone'])).toEqual(['+91 98765 43210', '+91 98765 43210']);
      const after = before + 2n * 50000000n;
      expect(BigInt(await totalOf())).toBe(after);
      await page.reload();
      await expect(pageSub(page)).toContainText(`${rupees(after.toString())} in the pipeline`);
    },
    fixed: async () => {
      expect(answers[0]).toBe(`ok: ${client} added to the pipeline.`);
      expect(answers[1]).toMatch(/^refused: .*already exists/);
      expect(stored).toHaveLength(1);
    },
  });
});

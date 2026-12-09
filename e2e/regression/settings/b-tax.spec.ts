import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db, type Row, taxSetupVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  PATH,
  UNREACHABLE,
  alertIn,
  bareTenant,
  consumableTenant,
  countActions,
  crashInstance,
  doubleSubmit,
  holdActions,
  expectAnswered,
  expectNoCrash,
  field,
  force,
  formBy,
  mineTenant,
  n01,
  okIn,
  pressRefused,
  countOf,
  outsiderIds,
  roleId,
  roleKey,
  section,
  submitOf,
  tamperValue,
  userOf,
  tid,
} from './_helpers-b';

/**
 * T-SET: Settings › Tax (`settings/tax/page.tsx`, `TaxSetupForm`,
 * `CompleteTaxReviewForm`, `LoadStatutoryValuesForm`, `TaxRateForm`).
 *
 * Plan deviation for the pool rows that read the tenant's answers or count its
 * rates (212, 213, 215, 218, 219–221, 224): `pool` → the worker's own tenant,
 * because T-SET-102–110 answer the pool's questions and record its rates at the
 * same time, and "unchanged" is asserted exactly.
 */

const RECORDED = 'Recorded. The answers are kept with who gave them and when.';
const RATE_RECORDED =
  'Recorded as PROVISIONAL. Nothing computes with it. It becomes usable when a chartered accountant verifies it against a statute, which is not something this screen can do.';

/**
 * The answer to "Record as provisional". CF-RG-09: it says "Nothing computes with it", which is false in a
 * process started with `STATUTORY_OUTPUTS=draft` (as this stack is, `docker-compose.yml:245`), where outputs
 * compute with a provisional rate and are marked drafts.
 */
async function expectRateRecorded(form: Locator): Promise<void> {
  await bug('CF-RG-09', {
    symptom: async () => {
      await expect(okIn(form)).toHaveText(RATE_RECORDED);
    },
    fixed: async () => {
      await expect(okIn(form)).not.toContainText('Nothing computes with it');
      await expect(okIn(form)).toContainText(/draft/i);
      await expect(okIn(form)).toContainText(/chartered accountant|CA/);
    },
  });
}

async function answersForm(page: Page): Promise<Locator> {
  return formBy(section(page, 'Three questions about your business'), 'Record the answers');
}

async function rateForm(page: Page): Promise<Locator> {
  return formBy(section(page, 'Record a rate'), 'Record as provisional');
}

async function setup(tenantId: string): Promise<Row | undefined> {
  return db.maybe(
    `SELECT works_contract_bundling, transporter_pan_declared, buyer_turnover_over_194q, answered_by, answered_at::text AS answered,
            review_completed_by, review_completed_at::text AS reviewed
       FROM tenancy.tax_setup WHERE tenant_id = $1`,
    [tenantId],
  );
}

async function rateCount(tenantId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM finance.tax_rates WHERE tenant_id = $1`, [tenantId]));
}

async function rates(tenantId: string, key: string, payeeClass: string, effectiveFrom: string): Promise<Row[]> {
  return db.many(
    `SELECT rate_bp, status, question_ref FROM finance.tax_rates WHERE tenant_id = $1 AND key = $2 AND payee_class = $3 AND effective_from = $4::date`,
    [tenantId, key, payeeClass, effectiveFrom],
  );
}

async function answer(tenant: Tenant, bundling: boolean, transporter: boolean): Promise<void> {
  expectStatus(
    await api(userOf(tenant, 'admin')).put('/api/v1/settings/tax-setup', { expectedVersion: await taxSetupVersion(tenant.id), worksContractBundling: bundling, transporterPanDeclared: transporter }),
    [200, 204],
    'answer the tax questions',
  );
}

test('T-SET-208 · E1 tax answers: one left unanswered', async ({ asUser }) => {
  const bare = await bareTenant();
  const before = await setup(bare.id);
  const page = await asUser(userOf(bare, 'admin'));
  await page.goto(PATH.tax);
  const form = await answersForm(page);
  await field(form, 'worksContractBundling').selectOption('yes');
  expect(await field(form, 'transporterPanDeclared').inputValue()).toBe('');
  const sent = countActions(page);
  await submitOf(form).click();
  expect(await field(form, 'transporterPanDeclared').evaluate((el) => (el as HTMLSelectElement).validity.valueMissing)).toBe(true);
  // proves a NEGATIVE: the blocked submit sends no request
  await page.waitForTimeout(500);
  expect(sent()).toBe(0);
  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('Answer both questions with a yes or a no.');
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  expect(await setup(bare.id)).toEqual(before);
  await page.reload();
  expect(await field(await answersForm(page), 'worksContractBundling').inputValue()).toBe('');
});

test('T-SET-209 · E2 tax answers: a tampered value', async ({ asUser }) => {
  const bare = await bareTenant();
  const before = await setup(bare.id);
  const page = await asUser(userOf(bare, 'admin'));
  await page.goto(PATH.tax);
  const form = await answersForm(page);
  const bundling = field(form, 'worksContractBundling');
  await bundling.selectOption('yes');
  await tamperValue(bundling.locator('option[value="yes"]'), 'maybe');
  expect(await bundling.inputValue()).toBe('maybe');
  await field(form, 'transporterPanDeclared').selectOption('yes');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('Answer both questions with a yes or a no.');
  expect(await setup(bare.id)).toEqual(before);
});

test('T-SET-210 · E4 tax answers: without `manage_settings`', { tag: ['@bug'] }, async ({ tenant, as, apiAs }) => {
  const now = expectStatus(
    await apiAs('admin').get<{ worksContractBundling: boolean | null; transporterPanDeclared: boolean | null }>('/api/v1/settings/tax-setup'),
    200,
    'read tax setup',
  );
  const body = { worksContractBundling: now.worksContractBundling ?? true, transporterPanDeclared: now.transporterPanDeclared ?? true };
  for (const role of ['finance', 'zero'] as const) {
    const res = await apiAs(role).put('/api/v1/settings/tax-setup', { ...body, expectedVersion: await taxSetupVersion(tenant.id) });
    expect(res.status, `${role}: PUT /api/v1/settings/tax-setup`).toBe(403);
  }
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    await n01(page, PATH.tax, 'Record the answers', 'Refused', async (form) => {
      await field(form, 'worksContractBundling').selectOption('yes');
      await field(form, 'transporterPanDeclared').selectOption('yes');
      await pressRefused(page, form);
    });
  }
  expect(
    await countOf(`SELECT count(*)::int FROM tenancy.tax_setup WHERE tenant_id = $1 AND (answered_by = ANY($2::uuid[]) OR review_completed_by = ANY($2::uuid[]))`, [
      tenant.id,
      await outsiderIds(tenant),
    ]),
  ).toBe(0);
});

test('T-SET-211 · E5 tax answers: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.tax);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record the answers' })).toHaveCount(0);
});

test('T-SET-212 · E6 tax answers: two editors', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  await answer(mine, false, true);
  const a = await asUser(userOf(mine, 'admin'));
  const b = await asUser(userOf(mine, 'director'));
  await a.goto(PATH.tax);
  await b.goto(PATH.tax);
  const formA = await answersForm(a);
  const formB = await answersForm(b);
  await field(formA, 'worksContractBundling').selectOption('yes');
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText(RECORDED);
  await field(formB, 'worksContractBundling').selectOption('no');
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  const stored = (await setup(mine.id))?.['works_contract_bundling'];
  await bug('CF-RG-07', {
    // last write wins: B's stale "No" is recorded over A's "Yes"
    symptom: async () => {
      await expect(okIn(formB)).toHaveText(RECORDED);
      expect(stored).toBe(false);
      await a.reload();
      expect(await field(await answersForm(a), 'worksContractBundling').inputValue()).toBe('no');
    },
    fixed: async () => {
      await expect(alertIn(formB)).toContainText('Nothing was saved.');
      expect(stored).toBe(true);
      await a.reload();
      expect(await field(await answersForm(a), 'worksContractBundling').inputValue()).toBe('yes');
    },
  });
});

test('T-SET-213 · E7 tax answers: a double click', async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await setup(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.tax);
  const form = await answersForm(page);
  await field(form, 'worksContractBundling').selectOption('yes');
  await field(form, 'transporterPanDeclared').selectOption('yes');
  const sent = await doubleSubmit(page, form, PATH.tax, 'Recording…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText(RECORDED);
  expect(sent()).toBe(1);
  expect(Number(await db.value(`SELECT count(*)::int FROM tenancy.tax_setup WHERE tenant_id = $1`, [mine.id]))).toBe(1);
  const after = await setup(mine.id);
  expect(after?.['answered']).not.toBe(before?.['answered'] ?? null);
  expect(after?.['answered_by']).toBe(await roleId(mine, 'admin'));
  await page.reload();
  await expect(section(page, 'Three questions about your business').locator('p.muted').first()).toContainText('Answered by');
});

test('T-SET-214 · E8 tax answers: a refusal resets the choices', { tag: ['@bug'] }, async ({ asUser }) => {
  const bare = await bareTenant();
  const page = await asUser(userOf(bare, 'admin'));
  await page.goto(PATH.tax);
  const form = await answersForm(page);
  await field(form, 'worksContractBundling').selectOption('yes');
  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('Answer both questions with a yes or a no.');
  const bundling = await field(form, 'worksContractBundling').inputValue();
  await bug('CF-CRM-09', {
    symptom: async () => {
      expect(bundling, 'Bundling is back on "Choose…"').toBe('');
    },
    fixed: async () => {
      expect(bundling).toBe('yes');
    },
  });
});

test('T-SET-215 · E4 review and load: without `manage_settings`', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  await answer(mine, true, false); // answered and not reviewed: the review button is drawn
  const before = { setup: await setup(mine.id), rates: await rateCount(mine.id) };
  for (const role of ['finance', 'zero'] as const) {
    const who = api(userOf(mine, role));
    const complete = await who.post('/api/v1/settings/tax-setup/complete', {});
    const load = await who.post('/api/v1/settings/tax/statutory-values', {});
    expect({ complete: complete.status, load: load.status }, `${role}: POST complete and statutory-values`).toEqual({ complete: 403, load: 403 });
  }
  expect({ setup: await setup(mine.id), rates: await rateCount(mine.id) }).toEqual(before);
  for (const role of ['finance', 'zero'] as const) {
    const page = await asUser(userOf(mine, role));
    // one load form per empty list (the rates, the thresholds)
    const emptyLists =
      (before.rates === 0 ? 1 : 0) + ((await countOf(`SELECT count(*)::int FROM finance.tds_thresholds WHERE tenant_id = $1`, [mine.id])) === 0 ? 1 : 0);
    for (const [label, drawn] of [
      ['Mark the review complete', 1],
      ['Load the provisional values', emptyLists],
    ] as const) {
      await n01(
        page,
        PATH.tax,
        label,
        'Refused',
        async (form) => {
          await pressRefused(page, form);
        },
        drawn,
      );
    }
  }
  expect({ setup: await setup(mine.id), rates: await rateCount(mine.id) }).toEqual(before);
});

test('T-SET-216 · E5 review and load: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.tax);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mark the review complete' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Load the provisional values' })).toHaveCount(0);
});

// Plan deviation: `bare` → a tenant of this test's own, provisioned for each execution: the load consumes
// the tenant (loading again adds nothing), so a shared bare tenant could hold it only once per run.
test('T-SET-217 · E7 load: a double click loads once', { tag: ['@bug'] }, async ({ asUser }) => {
  const bare = await consumableTenant('T-SET-217');
  expect(await rateCount(bare.id)).toBe(0);
  // What one load adds: the provisional catalogue in `services/finance/src/domain/statutory-catalogue.ts` —
  // 10 rates in `PROVISIONAL_RATES` (:92-179) and 5 thresholds in `PROVISIONAL_THRESHOLDS` (:181-222).
  const r = 10;
  const t = 5;
  const page = await asUser(userOf(bare, 'admin'));
  await page.goto(PATH.tax);
  const form = await formBy(section(page, 'Rates that apply to everyone'), 'Load the provisional values');
  const sent = countActions(page);
  await holdActions(page, PATH.tax, 1_000);
  await submitOf(form).dblclick();
  const pending = form.getByRole('button', { name: 'Loading…' });
  await expect(pending).toBeVisible();
  await expect(pending).toBeDisabled();
  // the answer re-renders the page with the rates listed, and both load forms are gone
  await expect(page.getByRole('button', { name: 'Load the provisional values' })).toHaveCount(0);
  await expectNoCrash(page);
  // proves a NEGATIVE: no second request follows once the first has answered
  await page.waitForTimeout(1_500);
  expect(sent()).toBe(1);
  expect(await rateCount(bare.id)).toBe(r);
  expect(Number(await db.value(`SELECT count(*)::int FROM finance.tax_rates WHERE tenant_id = $1 AND status <> 'provisional'`, [bare.id]))).toBe(0);
  expect(Number(await db.value(`SELECT count(*)::int FROM finance.tds_thresholds WHERE tenant_id = $1`, [bare.id]))).toBe(t);
  // the refresh has settled: both load forms are gone and the 1.5 s negative wait above has passed
  const message = page.getByText(`Added ${String(r)} rates and ${String(t)} thresholds, all provisional.`, { exact: true });
  await bug('CF-RG-06', {
    // the message lives in the form, and the refreshed page no longer draws the form (`tax/page.tsx:116-123`, `:247-253`)
    symptom: async () => {
      await expect(message).toHaveCount(0);
    },
    fixed: async () => {
      await expect(message).toHaveCount(1);
    },
  });
  await page.reload();
  await expect(section(page, 'Rates that apply to everyone').locator('.pager .count')).toHaveText(`All ${String(r)} rates`);
});

test('T-SET-218 · E7 review: a double click completes once', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  // changing an answer reopens the review, so the button is drawn whatever ran before in this tenant
  const now = await setup(mine.id);
  await answer(mine, now?.['works_contract_bundling'] !== true, true);
  expect((await setup(mine.id))?.['reviewed']).toBeNull();
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.tax);
  const form = await formBy(page.locator('ol.steps'), 'Mark the review complete');
  const sent = countActions(page);
  await holdActions(page, PATH.tax, 1_000);
  await submitOf(form).dblclick();
  const pending = form.getByRole('button', { name: 'Marking…' });
  await expect(pending).toBeVisible();
  await expect(pending).toBeDisabled();
  // the answer re-renders step 3 as done, without the form
  await expect(page.getByRole('button', { name: 'Mark the review complete' })).toHaveCount(0);
  await expectNoCrash(page);
  // proves a NEGATIVE: no second request follows once the first has answered
  await page.waitForTimeout(1_500);
  expect(sent()).toBe(1);
  const after = await setup(mine.id);
  expect(after?.['reviewed']).not.toBeNull();
  expect(after?.['review_completed_by']).toBe(await roleId(mine, 'admin'));
  // the refresh has settled: the review form is gone and the 1.5 s negative wait above has passed
  const message = page.getByText('The review is marked complete. The rates stay provisional until a CA promotes them.', { exact: true });
  await bug('CF-RG-06', {
    // the message lives in the form, and the refreshed page no longer draws the form (`tax/page.tsx:239`)
    symptom: async () => {
      await expect(message).toHaveCount(0);
    },
    fixed: async () => {
      await expect(message).toHaveCount(1);
    },
  });
  await page.reload();
  await expect(page.getByRole('button', { name: 'Mark the review complete' })).toHaveCount(0);
});

test('T-SET-219 · E1 rate: key or date empty', async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await rateCount(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.tax);
  let form = await rateForm(page);
  await field(form, 'rateBp').fill('100');
  await field(form, 'effectiveFrom').fill('2026-04-01');
  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A key such as "tds_194c" is required.');
  expect(await rateCount(mine.id)).toBe(before);

  await page.reload();
  form = await rateForm(page);
  await field(form, 'key').fill('tds_194c');
  await field(form, 'rateBp').fill('100');
  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('An effective date is required, as YYYY-MM-DD.');
  expect(await rateCount(mine.id)).toBe(before);
});

test('T-SET-220 · E2 rate: a percentage typed as basis points', async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await rateCount(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.tax);
  const form = await rateForm(page);
  await field(form, 'key').fill('tds_194c');
  await field(form, 'payeeClass').fill('individual_huf');
  await field(form, 'rateBp').fill('1.5');
  await field(form, 'effectiveFrom').fill('2026-04-01');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A rate is a whole number of basis points. 0.1% is 10; 18% is 1800.');
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  expect(await rateCount(mine.id)).toBe(before);
});

test('T-SET-221 · E3 rate: 0, 100000 and 100001 basis points', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const cls = roleKey('rg', tid(testId)); // a payee class of this test's own, so the three rows are this test's alone
  const page = await asUser(userOf(mine, 'admin'));
  const cases = [
    ['0', '2026-04-01'],
    ['100000', '2026-04-02'],
  ] as const;
  for (const [bp, date] of cases) {
    await page.goto(PATH.tax);
    const form = await rateForm(page);
    await field(form, 'key').fill('tds_194c');
    await field(form, 'payeeClass').fill(cls);
    await field(form, 'rateBp').fill(bp);
    await field(form, 'effectiveFrom').fill(date);
    await submitOf(form).click();
    await expectAnswered(page, form);
    await expectRateRecorded(form);
    const rows = await rates(mine.id, 'tds_194c', cls, date);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.['rate_bp']).toBe(Number(bp));
    expect(rows[0]?.['status']).toBe('provisional');
    await page.reload();
    await expect(page.locator('.taxrow').filter({ hasText: `Payee class: ${cls} · effective ${date}` })).toHaveCount(1);
  }
  await page.goto(PATH.tax);
  const form = await rateForm(page);
  await field(form, 'key').fill('tds_194c');
  await field(form, 'payeeClass').fill(cls);
  await field(form, 'rateBp').fill('100001');
  await field(form, 'effectiveFrom').fill('2026-04-03');
  await submitOf(form).click();
  // `recordTaxRateInput.rateBp` is at most 100,000, which the contract checks before sending
  await crashInstance(page, form, {
    refusal: 'rate',
    kept: async () => {
      expect(await field(form, 'rateBp').inputValue()).toBe('100001');
    },
    unchanged: async () => {
      expect(await rates(mine.id, 'tds_194c', cls, '2026-04-03')).toHaveLength(0);
    },
  });
});

// Plan deviation: `pool` → the worker's own tenant. Today the probes are accepted (CF-RG-04), so every run
// would leave four rates in the pool; in a tenant of this worker's own they go when the run's tenants do.
test('T-SET-222 · E4 rate: without `manage_settings`', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  // every probe row carries the test id and the run in its payee class, so a stray one is recognisable
  const cls = (via: string, role: string) => `${roleKey('probe', tid(testId))}_${via}_${role}`;
  const stored = async (payee: string) => (await rates(mine.id, 'tds_194c', payee, '2026-04-01')).length;
  const listed = (page: Page, payee: string) => page.locator('.taxrow').filter({ hasText: `Payee class: ${payee} · effective 2026-04-01` });

  // the API half: CF-RG-04, the route records a rate for a login without `manage_settings`
  const answered: Record<string, number> = {};
  const written: Record<string, number> = {};
  for (const role of ['finance', 'zero'] as const) {
    const res = await api(userOf(mine, role)).post('/api/v1/finance/tax-rates', {
      key: 'tds_194c',
      payeeClass: cls('api', role),
      rateBp: 100,
      effectiveFrom: '2026-04-01',
      questionRef: 'CA-05',
    });
    answered[role] = res.status;
    written[role] = await stored(cls('api', role));
  }
  await bug('CF-RG-04', {
    symptom: async () => {
      expect({ answered, written }).toEqual({ answered: { finance: 201, zero: 201 }, written: { finance: 1, zero: 1 } });
    },
    fixed: async () => {
      expect({ answered, written }).toEqual({ answered: { finance: 403, zero: 403 }, written: { finance: 0, zero: 0 } });
    },
  });

  // the UI half: N-01, the form is drawn for them; and pressing it goes to the same route (CF-RG-04)
  const pages = { finance: await asUser(userOf(mine, 'finance')), zero: await asUser(userOf(mine, 'zero')) };
  const drawn: Record<string, number> = {};
  for (const [role, page] of Object.entries(pages)) {
    await page.goto(PATH.tax);
    const button = page.getByRole('button', { name: 'Record as provisional', exact: true });
    // the page streams in after its skeleton: count once the form, or the refusal, is drawn
    await expect(button.or(page.getByText('Refused', { exact: true })).first()).toBeVisible();
    await expectNoCrash(page);
    drawn[role] = await button.count();
  }
  await bug('N-01', {
    symptom: async () => {
      expect(drawn).toEqual({ finance: 1, zero: 1 });
      for (const [role, page] of Object.entries(pages)) {
        const form = await rateForm(page);
        await field(form, 'key').fill('tds_194c');
        await field(form, 'payeeClass').fill(cls('ui', role));
        await field(form, 'rateBp').fill('100');
        await field(form, 'effectiveFrom').fill('2026-04-01');
        await submitOf(form).click();
        await expectAnswered(page, form);
        const now = await stored(cls('ui', role));
        await bug('CF-RG-04', {
          symptom: async () => {
            await expectRateRecorded(form);
            expect(now).toBe(1);
            await page.reload();
            await expect(listed(page, cls('ui', role))).toHaveCount(1);
          },
          fixed: async () => {
            await expect(alertIn(form)).toContainText('Nothing was saved.');
            expect(now).toBe(0);
            await page.reload();
            await expect(listed(page, cls('ui', role))).toHaveCount(0);
          },
        });
      }
    },
    fixed: async () => {
      expect(drawn).toEqual({ finance: 0, zero: 0 });
      for (const page of Object.values(pages)) await expect(page.getByText('Refused', { exact: true }).first()).toBeVisible();
    },
  });
});

test('T-SET-223 · E5 rate: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.tax);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record as provisional' })).toHaveCount(0);
});

test('T-SET-224 · E7 rate: a double click records once', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const cls = roleKey('rg', tid(testId));
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.tax);
  const form = await rateForm(page);
  await field(form, 'key').fill('tds_194i');
  await field(form, 'payeeClass').fill(cls);
  await field(form, 'rateBp').fill('1000');
  await field(form, 'effectiveFrom').fill('2026-04-01');
  const sent = await doubleSubmit(page, form, PATH.tax, 'Recording…');
  await expect(okIn(form)).toHaveCount(1);
  await expectRateRecorded(form);
  expect(sent()).toBe(1);
  const rows = await rates(mine.id, 'tds_194i', cls, '2026-04-01');
  expect(rows).toHaveLength(1);
  expect(rows[0]?.['rate_bp']).toBe(1000);
  expect(rows[0]?.['question_ref']).toBe('CA-05');
  await page.reload();
  const row = page.locator('.taxrow').filter({ hasText: `Payee class: ${cls} · effective 2026-04-01` });
  await expect(row).toHaveCount(1);
  await expect(row.locator('.val')).toHaveText('10%');
});

test('T-SET-225 · E8 rate: a refusal wipes the form', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await page.goto(PATH.tax);
  const form = await rateForm(page);
  await field(form, 'key').fill('tds_194j');
  await field(form, 'payeeClass').fill('company');
  await field(form, 'rateBp').fill('1.5');
  await field(form, 'effectiveFrom').fill('2026-04-01');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expectNoCrash(page);
  await expect(alertIn(form)).toContainText('A rate is a whole number of basis points. 0.1% is 10; 18% is 1800.');
  const values = {
    key: await field(form, 'key').inputValue(),
    payeeClass: await field(form, 'payeeClass').inputValue(),
    rateBp: await field(form, 'rateBp').inputValue(),
    effectiveFrom: await field(form, 'effectiveFrom').inputValue(),
  };
  await bug('CF-CRM-09', {
    symptom: async () => {
      expect(values).toEqual({ key: '', payeeClass: '', rateBp: '', effectiveFrom: '' });
    },
    fixed: async () => {
      expect(values).toEqual({ key: 'tds_194j', payeeClass: 'company', rateBp: '1.5', effectiveFrom: '2026-04-01' });
    },
  });
});

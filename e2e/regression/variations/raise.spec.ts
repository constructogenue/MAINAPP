import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { expectOutsideRole } from '../support/reach';
import {
  VO1,
  card,
  coByNumber,
  coCount,
  coCountNumbered,
  coPath,
  expectCrashPage,
  expectNoCrash,
  field,
  fillRaise,
  handOver,
  makeProject,
  openRaise,
  padTo,
  pagePath,
  principalId,
  raiseCO,
  raiseForm,
  statValue,
  userOf,
  waitAnswered,
} from './_helpers';

/** T-CO: New variation (`forms.tsx` NewChangeOrderForm, `actions.ts` createChangeOrder). */

const RATIONALE = 'Client asked for a closed cabin at the 22 Sep site walk';

function refusal(form: Locator): Locator {
  return form.getByRole('alert');
}

function success(form: Locator): Locator {
  return form.locator('.notice[role="note"]');
}

/** Every server-action POST the page sends, counted from now. */
function countPosts(page: Page): () => number {
  let n = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST') n += 1;
  });
  return () => n;
}

test('T-CO-009 · L6 Variations: a new variation appears as a draft with its send form', async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await raiseCO(apiAs('admin'), p1.id, VO1);
  const page = await as('admin');
  const form = await openRaise(page, p1.id);
  await fillRaise(form, { number: 'VO-02', title: 'Omit carpet tiles – pantry', costImpact: '-85,500.50' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(success(form)).toHaveText('VO-02 raised as a draft.');

  const check = async (): Promise<void> => {
    await expect(card(page, 'VO-02').locator('.pill')).toHaveText('Draft');
    await expect(card(page, 'VO-02').getByRole('button', { name: 'Send for review' })).toHaveCount(1);
    await expect(page.locator('section.card h2.ct .sub').first()).toHaveText('2 on this project');
  };
  await check();
  await page.reload();
  await check();
  // the row landed as a draft: its number, title and signed cost impact, at version 1
  const row = await coByNumber(p1.id, 'VO-02');
  expect(row['title']).toBe('Omit carpet tiles – pantry');
  expect(row['cost_impact']).toBe('-8550050');
  expect(row['state']).toBe('draft');
  expect(row['version']).toBe(1);
});

async function expectRaiseForm(page: Page, projectId: string): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`${pagePath(projectId)}\\?new=1#raise$`));
  await expect(page.locator('section.card h2.ct', { hasText: 'Raise a variation' })).toHaveCount(1);
  const form = raiseForm(page);
  await expect(form.locator('label')).toHaveText(['Variation number', 'Title', 'Cost impact', 'Rationale']);
  await expect(form.locator('label[for="costImpact"] + input + .hint')).toHaveText(
    'Signed. A credit to the client is entered as a negative amount — not as a positive one labelled differently.',
  );
  await expect(form.getByRole('button', { name: 'Raise variation' })).toHaveCount(1);
}

test('T-CO-011 · "New variation" in the header opens the form', async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await raiseCO(apiAs('admin'), p1.id, VO1);
  const page = await as('admin');
  await page.goto(pagePath(p1.id));
  await expect(raiseForm(page)).toHaveCount(0);
  await page.locator('header.pgh').getByRole('link', { name: 'New variation' }).click();
  await expectRaiseForm(page, p1.id);
});

test('T-CO-012 · "New variation" in the empty state opens the same form', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await page.goto(pagePath(p1.id));
  await expect(raiseForm(page)).toHaveCount(0);
  await page.locator('.empty').getByRole('link', { name: 'New variation' }).click();
  await expectRaiseForm(page, p1.id);
});

test('T-CO-013 · Raise VO-01 as a draft', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openRaise(page, p1.id);
  await fillRaise(form, { ...VO1, costImpact: '4,72,000', description: RATIONALE });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(success(form)).toHaveText('VO-01 raised as a draft.');

  const check = async (): Promise<void> => {
    const c = card(page, 'VO-01');
    await expect(c.locator('.pill')).toHaveText('Draft');
    await expect(c.locator('.num > .num')).toHaveText('₹4,72,000.00');
    await expect(c.locator('.num small')).toHaveText('added to the contract value');
    await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,20,00,000.00');
  };
  await check();

  const row = await coByNumber(p1.id, 'VO-01');
  expect(row['title']).toBe(VO1.title);
  expect(row['description']).toBe(RATIONALE);
  expect(row['cost_impact']).toBe('47200000');
  expect(row['state']).toBe('draft');
  expect(row['version']).toBe(1);
  expect(row['submitted_at']).toBeNull();
  expect(row['decided_by']).toBeNull();
  expect(row['created_by']).toBe(await principalId(tenant, userOf(tenant, 'admin')));

  await page.reload();
  await check();
});

test('T-CO-014 · Raise a credit variation', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openRaise(page, p1.id);
  await fillRaise(form, { number: 'VO-02', title: 'Omit carpet tiles – pantry', costImpact: '-85,500.50' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(success(form)).toHaveText('VO-02 raised as a draft.');
  const check = async (): Promise<void> => {
    // ASCII hyphen-minus, as `formatIndianRupees` prints it
    await expect(card(page, 'VO-02').locator('.num > .num')).toHaveText('-₹85,500.50');
    await expect(card(page, 'VO-02').locator('.num small')).toHaveText('a credit against the contract');
  };
  await check();
  expect((await coByNumber(p1.id, 'VO-02'))['cost_impact']).toBe('-8550050');
  await page.reload();
  await check();
});

test('T-CO-015 · A zero-value draft is allowed', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openRaise(page, p1.id);
  await fillRaise(form, { number: 'VO-05', title: 'Record: client-supplied door handles', costImpact: '0' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(success(form)).toHaveText('VO-05 raised as a draft.');
  const check = async (): Promise<void> => {
    await expect(card(page, 'VO-05').locator('.pill')).toHaveText('Draft');
    await expect(card(page, 'VO-05').locator('.num > .num')).toHaveText('₹0.00');
    await expect(card(page, 'VO-05').locator('.num small')).toHaveText('no change to the contract value');
  };
  await check();
  const row = await coByNumber(p1.id, 'VO-05');
  expect(row['cost_impact']).toBe('0');
  expect(row['state']).toBe('draft');
  await page.reload();
  await check();
});

test('T-CO-016 · E1 Raise variation: required fields', async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openRaise(page, p1.id);
  const posts = countPosts(page);
  const full = { number: 'VO-01', title: VO1.title, costImpact: '4,72,000' };
  for (const empty of ['number', 'title', 'costImpact'] as const) {
    await fillRaise(form, { ...full, [empty]: '' });
    await form.getByRole('button', { name: 'Raise variation' }).click();
    expect(await field(form, empty).evaluate((el) => (el as HTMLInputElement).matches(':invalid')), `${empty} is :invalid`).toBe(true);
    await expect(refusal(form)).toHaveCount(0);
    await expect(success(form)).toHaveCount(0);
  }
  expect(posts(), 'no request was sent').toBe(0);

  const res = await apiAs('admin').post<{ code: string; details: Array<{ path: string; reason: string }> }>(coPath(p1.id), {
    projectId: p1.id,
    title: VO1.title,
    costImpact: VO1.costImpact,
  });
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  expect(res.body.details.map((d) => d.path)).toEqual(['number']);
  expect(await coCount(p1.id)).toBe(0);
});

test('T-CO-017 · E2 Raise variation: "lakh" is refused without saying what works', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openRaise(page, p1.id);
  await fillRaise(form, { ...VO1, costImpact: '4.72 lakh' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await waitAnswered(page, form);
  await expectNotThrottled(page);
  await bug('D-04', {
    symptom: async () => {
      await expect(refusal(form).locator('.t')).toHaveText('Cost impact: "4.72 lakh" is not a number');
      expect(await coCount(p1.id)).toBe(0);
    },
    fixed: async () => {
      if ((await coCount(p1.id)) === 1) {
        expect((await coByNumber(p1.id, 'VO-01'))['cost_impact']).toBe('47200000');
      } else {
        await expect(refusal(form)).toContainText(/for example/i);
        expect(await coCount(p1.id)).toBe(0);
      }
    },
  });
});

test('T-CO-018 · E2 Raise variation: a decimal comma multiplies the amount by 100', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openRaise(page, p1.id);
  await fillRaise(form, { ...VO1, costImpact: '47200,50' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await waitAnswered(page, form);
  await expectNotThrottled(page);
  await bug('D-01', {
    symptom: async () => {
      await expect(success(form)).toHaveText('VO-01 raised as a draft.');
      await expect(card(page, 'VO-01').locator('.num > .num')).toHaveText('₹47,20,050.00');
      expect((await coByNumber(p1.id, 'VO-01'))['cost_impact']).toBe('472005000');
      await page.reload();
      await expect(card(page, 'VO-01').locator('.num > .num')).toHaveText('₹47,20,050.00');
    },
    fixed: async () => {
      if ((await coCount(p1.id)) === 0) {
        await expect(refusal(form)).toContainText('Cost impact');
      } else {
        expect((await coByNumber(p1.id, 'VO-01'))['cost_impact']).toBe('4720050');
      }
    },
  });
});

test('T-CO-019 · E3 Raise variation: a number over 64 or a title over 300 characters crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000);
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  const cases = [
    { name: 'number', label: /number/i, value: { ...VO1, number: padTo('VO-', 65, '9'), costImpact: '4,72,000' } },
    { name: 'title', label: /title/i, value: { ...VO1, title: padTo('Additional glass partition – MD cabin ', 301), costImpact: '4,72,000' } },
  ] as const;
  for (const c of cases) {
    const form = await openRaise(page, p1.id);
    await fillRaise(form, c.value);
    await form.getByRole('button', { name: 'Raise variation' }).click();
    await waitAnswered(page, form);
    expect(await coCount(p1.id), `${c.name}: nothing written`).toBe(0);
    await expectNotThrottled(page);
    await bug('CF-PRJ-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expectNoCrash(page);
        await expect(refusal(form)).toContainText(c.label);
        if (c.name === 'number') await expect(field(form, 'number')).toHaveValue(c.value.number);
        else await expect(field(form, 'title')).toHaveValue(c.value.title);
      },
    });
  }
});

test('T-CO-020 · E3 Raise variation: sub-paise and oversized amounts', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  let form = await openRaise(page, p1.id);
  await fillRaise(form, { ...VO1, costImpact: '12.345' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(refusal(form).locator('.t')).toHaveText('Cost impact: "12.345" has more precision than this field holds (2 decimal places)');
  expect(await coCount(p1.id)).toBe(0);

  form = await openRaise(page, p1.id);
  await fillRaise(form, { ...VO1, costImpact: '99999999999999999' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await waitAnswered(page, form);
  expect(await coCount(p1.id)).toBe(0);
  const res = await apiAs('admin').post(coPath(p1.id), { projectId: p1.id, ...VO1, costImpact: '9999999999999999900' });
  expect(await coCount(p1.id)).toBe(0);
  await expectNotThrottled(page);
  await bug('CF-RG-28', {
    // the bigint overflow at the INSERT is answered 500 INTERNAL, not a refusal naming the field
    symptom: async () => {
      await expect(refusal(form).locator('.t')).toHaveText(/^Something went wrong on our side\. \(INTERNAL, request [0-9a-f-]{36}\)$/);
      await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
      expect(res.status).toBe(500);
    },
    fixed: async () => {
      await expect(refusal(form)).toContainText('Cost impact');
      await expect(refusal(form)).not.toContainText('INTERNAL');
      expect(res.status).toBe(400);
    },
  });
});

test('T-CO-021 · E4 Raise variation: a zero-role login', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('zero');
  await page.goto(`${pagePath(p1.id)}?new=1#raise`);
  const form = raiseForm(page);
  // `count()` does not wait: let the streamed page replace its loading fallback before asking whether the form is drawn
  await expect(page.getByRole('heading', { level: 1, name: 'Variations', exact: true }).or(page.locator('main [role="alert"]'))).toBeVisible();
  const formShown = (await form.count()) === 1;
  if (formShown) {
    await openRaise(page, p1.id);
    await fillRaise(form, { ...VO1, costImpact: '4,72,000' });
    await form.getByRole('button', { name: 'Raise variation' }).click();
    await waitAnswered(page, form);
  }
  // the API, with a number of its own so the UI attempt cannot make it a duplicate
  const res = await apiAs('zero').post(coPath(p1.id), { projectId: p1.id, number: 'VO-02', title: 'Omit carpet tiles – pantry', costImpact: '-8550050' });
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      expect(formShown).toBe(true);
      await expect(success(form)).toHaveText('VO-01 raised as a draft.');
      expect(res.status).toBe(201);
      expect(await coCount(p1.id)).toBe(2);
      await page.reload();
      await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Draft');
      await expect(card(page, 'VO-02').locator('.pill')).toHaveText('Draft');
    },
    fixed: async () => {
      expect(formShown).toBe(false);
      // the plan's N-01 rule (test-plan.md, "N-01, the correct outcome"): a module the role does not reach draws "Not here"
      await expectOutsideRole(page, 'Not here');
      expect(res.status).toBe(403);
      expect(await coCount(p1.id)).toBe(0);
    },
  });
});

test('T-CO-022 · E7 Raise variation: a double click creates one', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openRaise(page, p1.id);
  await fillRaise(form, { ...VO1, costImpact: '4,72,000' });
  await form.getByRole('button', { name: 'Raise variation' }).dblclick();
  await expect(success(form)).toHaveText('VO-01 raised as a draft.');
  await expect(refusal(form)).toHaveCount(0);
  expect(await coCountNumbered(p1.id, 'VO-01')).toBe(1);
  await page.reload();
  await expect(card(page, 'VO-01')).toHaveCount(1);
  expect(await coCountNumbered(p1.id, 'VO-01')).toBe(1);
});

test('T-CO-023 · Raise variation: a duplicate number is refused in machine wording', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await raiseCO(apiAs('admin'), p1.id, VO1);
  const page = await as('admin');
  const form = await openRaise(page, p1.id);
  await fillRaise(form, { number: 'VO-01', title: 'Glass partition – duplicate entry', costImpact: '1,000' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(refusal(form)).toBeVisible();
  const res = await apiAs('admin').post(coPath(p1.id), { projectId: p1.id, ...VO1 });
  expect(res.status).toBe(409);
  expect(await coCount(p1.id)).toBe(1);
  await expectNotThrottled(page);
  await bug('D-16', {
    symptom: async () => {
      await expect(refusal(form).locator('.t')).toHaveText(
        // D-16's logged wording: the code key and "request unknown" (no request id reaches the action)
        'this project already has a change order numbered VO-01 (CONFLICT, request unknown)',
      );
    },
    fixed: async () => {
      await expect(refusal(form).locator('.t')).toHaveText('this project already has a change order numbered VO-01');
    },
  });
});

test('T-CO-024 · E8 Raise variation: a refusal wipes the form', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openRaise(page, p1.id);
  const long = padTo(`${RATIONALE}; the MD wants acoustic privacy for board calls, `, 600, '.');
  await fillRaise(form, { ...VO1, costImpact: '12.345', description: long });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(refusal(form).locator('.t')).toHaveText('Cost impact: "12.345" has more precision than this field holds (2 decimal places)');
  expect(await coCount(p1.id)).toBe(0);
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      for (const name of ['number', 'title', 'costImpact', 'description']) await expect(field(form, name), name).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(form, 'number')).toHaveValue('VO-01');
      await expect(field(form, 'title')).toHaveValue(VO1.title);
      await expect(field(form, 'costImpact')).toHaveValue('12.345');
      await expect(field(form, 'description')).toHaveValue(long);
    },
  });
});

test('T-CO-025 · Raising a variation on a handed-over project is refused', async ({ tenant, as, apiAs, testId }) => {
  // RPT-D-22 path: handed over through the state route
  const ph = await handOver(tenant, await makeProject(tenant, testId));
  const page = await as('admin');
  const form = await openRaise(page, ph.id);
  await fillRaise(form, { ...VO1, costImpact: '4,72,000' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(refusal(form).locator('.t')).toContainText(
    `${ph.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`,
  );
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  const res = await apiAs('admin').post<{ code: string }>(coPath(ph.id), { projectId: ph.id, ...VO1 });
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('CONFLICT');
  expect(await coCount(ph.id)).toBe(0);
});

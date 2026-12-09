import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Role, Tenant } from '../support/tenants';
import {
  PROJECTS,
  cellOf,
  countCoded,
  countNamed,
  createProject,
  expectCrashPage,
  expectNoCrash,
  field,
  fillNewProject,
  holdActions,
  listedCodes,
  newProjectForm,
  open,
  projectsCoded,
  refusal,
  success,
  uniqueCode,
  uniqueName,
  userOf,
  waitAnswered,
} from './_helpers';

/**
 * New project (`projects/form.tsx`, `actions.ts` createProject): the form's
 * edges E1–E8, the duplicate code and the case of a code.
 *
 * Pooled tenant: every row writes projects whose code and name are unique to
 * the test and the run, and asserts only on those (plan fixture
 * `rg-proj-create`).
 */

/** Open the New project form as a role and wait for React to own it (rule 16). */
async function openForm(page: Page): Promise<Locator> {
  await open(page, '/projects?new=1#new-project');
  const form = newProjectForm(page);
  await formHydrated(field(form, 'code'));
  return form;
}

function create(form: Locator): Promise<void> {
  return form.getByRole('button', { name: 'Create project' }).click();
}

const NAME = 'Skyline Towers 7th floor fit-out';
const CLIENT = 'Akashdeep Realty LLP';

test('T-PROJ-020 · E1 New project with a required field empty', async ({ as, tenant, testId }) => {
  const name = uniqueName(NAME, testId);
  const page = await as('manager');
  const form = await openForm(page);
  await fillNewProject(form, { code: uniqueCode('SKY', testId), name });
  await create(form);
  // the browser blocks the first: the empty required Client is :invalid and no refusal is drawn
  expect(await field(form, 'clientName').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  await expect(refusal(form)).toHaveCount(0);

  await field(form, 'clientName').evaluate((el) => el.removeAttribute('required'));
  await create(form);
  await expect(refusal(form).locator('strong.t')).toHaveText('Code, name and client are all required.');
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  expect(await countNamed(tenant, name)).toBe(0);
});

test('T-PROJ-021 · E2 contract value in words', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const code = uniqueCode('SKY', testId);
  const page = await as('manager');
  const form = await openForm(page);
  await fillNewProject(form, { code, name: uniqueName(NAME, testId), clientName: CLIENT, originalValue: '1 crore' });
  await create(form);
  await waitAnswered(page, form);
  await expectNoCrash(page);
  await expectNotThrottled(page);
  await bug('D-04', {
    symptom: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText('Contract value: "1 crore" is not a number');
      await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
      expect(await countCoded(tenant, code)).toBe(0);
    },
    fixed: async () => {
      // accepted as ₹1,00,00,000.00, or refused with an example of what is accepted
      if ((await success(form).count()) > 0) {
        await expect(success(form)).toHaveText(`${code} created.`);
        const [row] = await projectsCoded(tenant, code);
        expect(row?.['original_value']).toBe('1000000000');
      } else {
        await expect(refusal(form).locator('strong.t')).toContainText('Contract value');
        await expect(refusal(form).locator('strong.t')).toContainText(/for example/i);
        expect(await countCoded(tenant, code)).toBe(0);
      }
    },
  });
});

test('T-PROJ-022 · E2 decimal comma multiplies the contract', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const code = uniqueCode('SKY', testId);
  const page = await as('manager');
  const form = await openForm(page);
  await fillNewProject(form, { code, name: uniqueName(NAME, testId), clientName: CLIENT, originalValue: '45000,75' });
  await create(form);
  await waitAnswered(page, form);
  await expectNoCrash(page);
  await expectNotThrottled(page);
  await bug('D-01', {
    symptom: async () => {
      await expect(success(form)).toHaveText(`${code} created.`);
      const rows = await projectsCoded(tenant, code);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.['original_value']).toBe('450007500');
      await open(page, `/projects?q=${encodeURIComponent(code)}`);
      expect(await listedCodes(page)).toEqual([code]);
      await expect(await cellOf(page, code, 'Contract')).toHaveText('₹45,00,075.00');
    },
    fixed: async () => {
      // refused, or kept as ₹45,000.75 — never multiplied
      const rows = await projectsCoded(tenant, code);
      if (rows.length === 0) {
        await expect(refusal(form).locator('strong.t')).toContainText('Contract value');
      } else {
        expect(rows).toHaveLength(1);
        expect(rows[0]?.['original_value']).toBe('4500075');
      }
    },
  });
});

test('T-PROJ-023 · E2 three decimals are refused, naming the field', async ({ as, tenant, testId }) => {
  const code = uniqueCode('SKY', testId);
  const page = await as('manager');
  const form = await openForm(page);
  await fillNewProject(form, { code, name: uniqueName(NAME, testId), clientName: CLIENT, originalValue: '12.345' });
  await create(form);
  await expect(refusal(form).locator('strong.t')).toHaveText('Contract value: "12.345" has more precision than this field holds (2 decimal places)');
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  expect(await countCoded(tenant, code)).toBe(0);
});

test('T-PROJ-024 · E3 code of 32 characters, then 33', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  test.setTimeout(30_000);
  const code32 = uniqueCode('LONG', testId).padEnd(32, '0');
  const code33 = uniqueCode('LONG', `${testId}:33`).padEnd(33, '0');
  expect(code32).toHaveLength(32);
  expect(code33).toHaveLength(33);
  const page = await as('manager');
  let form = await openForm(page);
  await fillNewProject(form, { code: code32, name: uniqueName(`${NAME} (32)`, testId), clientName: CLIENT });
  await create(form);
  await expect(success(form)).toHaveText(`${code32} created.`);
  expect(await countCoded(tenant, code32)).toBe(1);
  await page.reload();
  form = newProjectForm(page);
  await formHydrated(field(form, 'code'));
  expect(await countCoded(tenant, code32)).toBe(1);

  await fillNewProject(form, { code: code33, name: uniqueName(`${NAME} (33)`, testId), clientName: CLIENT });
  await create(form);
  await waitAnswered(page, form);
  // in both branches: the 33-character code was not written, and the 32 one is still the only row
  expect(await countCoded(tenant, code33)).toBe(0);
  expect(await countCoded(tenant, code32)).toBe(1);
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusal(form).locator('strong.t')).toHaveText('Code: at most 32 characters');
      await expect(field(form, 'code')).toHaveValue(code33);
    },
  });
});

test('T-PROJ-025 · E3 contract empty is NULL, and 0 is 0', async ({ as, tenant, testId }) => {
  const noval = uniqueCode('NOVAL', testId);
  const zero = uniqueCode('ZERO', testId);
  const page = await as('manager');
  let form = await openForm(page);
  await fillNewProject(form, { code: noval, name: uniqueName('Jayanagar showroom refit', testId), clientName: CLIENT });
  await create(form);
  await expect(success(form)).toHaveText(`${noval} created.`);
  await page.reload();
  form = newProjectForm(page);
  await formHydrated(field(form, 'code'));
  await fillNewProject(form, { code: zero, name: uniqueName('Jayanagar showroom snag works', testId), clientName: CLIENT, originalValue: '0' });
  await create(form);
  await expect(success(form)).toHaveText(`${zero} created.`);

  expect((await projectsCoded(tenant, noval))[0]?.['original_value']).toBeNull();
  expect((await projectsCoded(tenant, zero))[0]?.['original_value']).toBe('0');

  for (const reload of [false, true]) {
    await open(page, `/projects?q=${encodeURIComponent(noval)}`);
    if (reload) await page.reload();
    expect(await listedCodes(page)).toEqual([noval]);
    await expect(await cellOf(page, noval, 'Contract')).toHaveText('—');
    await expect(await cellOf(page, noval, 'Health')).toHaveText('Add contract value');
    await open(page, `/projects?q=${encodeURIComponent(zero)}`);
    expect(await listedCodes(page)).toEqual([zero]);
    await expect(await cellOf(page, zero, 'Contract')).toHaveText('₹0.00');
  }
});

test('T-PROJ-026 · E3 a negative contract gets a generic refusal', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const code = uniqueCode('SKY', testId);
  const page = await as('manager');
  const form = await openForm(page);
  await fillNewProject(form, { code, name: uniqueName(NAME, testId), clientName: CLIENT, originalValue: '-5,00,000' });
  await create(form);
  await waitAnswered(page, form);
  await expectNoCrash(page);
  expect(await countCoded(tenant, code)).toBe(0);
  await expectNotThrottled(page);
  await bug('CF-PRJ-18', {
    symptom: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText(
        /^Some of the submitted values are not valid\. \(VALIDATION_FAILED, request [^)]+\)$/,
      );
    },
    fixed: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText('Contract value cannot be negative');
    },
  });
});

/** As a role that holds no `projects` module, try to create a project in the UI. */
async function createAs(page: Page, code: string, testId: string): Promise<{ drawn: boolean }> {
  await open(page, '/projects?new=1#new-project');
  const form = newProjectForm(page);
  const drawn = (await form.count()) > 0;
  if (drawn) {
    await formHydrated(field(form, 'code'));
    await fillNewProject(form, { code, name: uniqueName('Electronic City canteen refit', testId), clientName: CLIENT });
    await create(form);
    await waitAnswered(page, form);
  }
  return { drawn };
}

test('T-PROJ-027 · E4 finance and sales can create projects', { tag: ['@bug'] }, async ({ as, apiAs, tenant, testId }) => {
  const outcomes: Array<{ role: Role; code: string; apiCode: string; status: number; drawn: boolean; page: Page }> = [];
  for (const role of ['finance', 'sales'] as const) {
    const code = uniqueCode(role === 'finance' ? 'FIN' : 'SAL', testId);
    const apiCode = uniqueCode(role === 'finance' ? 'FINAPI' : 'SALAPI', testId);
    const page = await as(role);
    const { drawn } = await createAs(page, code, testId);
    const res = await apiAs(role).post(PROJECTS, { code: apiCode, name: uniqueName('Electronic City canteen refit (API)', testId), clientName: CLIENT });
    outcomes.push({ role, code, apiCode, status: res.status, drawn, page });
  }
  for (const o of outcomes) await expectNotThrottled(o.page);
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      for (const o of outcomes) {
        expect(o.drawn, o.role).toBe(true);
        await expect(success(newProjectForm(o.page)), o.role).toHaveText(`${o.code} created.`);
        expect(await countCoded(tenant, o.code), o.role).toBe(1);
        expect(o.status, o.role).toBe(201);
        expect(await countCoded(tenant, o.apiCode), o.role).toBe(1);
      }
    },
    fixed: async () => {
      for (const o of outcomes) {
        // create_po's sibling: the control is hidden, and the server refuses
        expect(o.drawn, o.role).toBe(false);
        await expect(o.page.locator('main header.pgh .pgh-a').getByRole('link', { name: 'New project' }), o.role).toHaveCount(0);
        expect(o.status, o.role).toBe(403);
        expect(await countCoded(tenant, o.code), o.role).toBe(0);
        expect(await countCoded(tenant, o.apiCode), o.role).toBe(0);
      }
    },
  });
});

test('T-PROJ-028 · E5 create with the API down', async ({ as, tenant, testId }) => {
  const code = uniqueCode('SKY', testId);
  const page = await as('manager');
  const form = await openForm(page);
  await rerouteActionsToDead(page, 'web');
  await fillNewProject(form, { code, name: uniqueName(NAME, testId), clientName: CLIENT, originalValue: '1,25,00,000' });
  await create(form);
  await expect(refusal(form).locator('strong.t')).toHaveText('The API is not reachable. Nothing was saved.');
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  await expectNoCrash(page);
  expect(await countCoded(tenant, code)).toBe(0);
});

test('T-PROJ-029 · E7 double click on Create project', async ({ as, tenant, testId }) => {
  const code = uniqueCode('SKY', testId);
  const page = await as('manager');
  const form = await openForm(page);
  await fillNewProject(form, { code, name: uniqueName(NAME, testId), clientName: CLIENT });
  // the action is held for 1.5 s so the pending state can be seen (holdActions)
  await holdActions(page, '/projects');
  await form.locator('button[type="submit"]').dblclick();
  const pending = form.locator('button[type="submit"]');
  await expect(pending).toHaveText('Creating…');
  await expect(pending).toBeDisabled();
  await expect(success(form)).toHaveText(`${code} created.`);
  expect(await countCoded(tenant, code)).toBe(1);
  await page.reload();
  expect(await countCoded(tenant, code)).toBe(1);
});

test('T-PROJ-030 · E8 a refused create wipes the form', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const code = uniqueCode('SKY', testId);
  const name = uniqueName(NAME, testId);
  const page = await as('manager');
  const form = await openForm(page);
  await fillNewProject(form, { code, name, clientName: CLIENT, originalValue: '12.345' });
  await create(form);
  await expect(refusal(form).locator('strong.t')).toHaveText('Contract value: "12.345" has more precision than this field holds (2 decimal places)');
  expect(await countCoded(tenant, code)).toBe(0);
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(field(form, 'code')).toHaveValue('');
      await expect(field(form, 'name')).toHaveValue('');
      await expect(field(form, 'clientName')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(form, 'code')).toHaveValue(code);
      await expect(field(form, 'name')).toHaveValue(name);
      await expect(field(form, 'clientName')).toHaveValue(CLIENT);
      await expect(field(form, 'originalValue')).toHaveValue('12.345');
    },
  });
});

/** A project with this code, made through the API, before the UI tries the same code. */
async function existing(tenant: Tenant, code: string, testId: string): Promise<void> {
  await createProject(api(userOf(tenant, 'admin')), { code, name: uniqueName(NAME, testId), clientName: CLIENT });
}

test('T-PROJ-031 · A duplicate code gets a message that does not say so', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const code = uniqueCode('SKY', testId);
  await existing(tenant, code, testId);
  const page = await as('manager');
  const form = await openForm(page);
  await fillNewProject(form, { code, name: uniqueName('Skyline Towers 8th floor fit-out', testId), clientName: CLIENT });
  await create(form);
  await waitAnswered(page, form);
  await expectNoCrash(page);
  expect(await countCoded(tenant, code)).toBe(1);
  await expectNotThrottled(page);
  await bug('CF-PRJ-18', {
    symptom: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText(
        /^That change conflicts with the current state of the record\. \(CONFLICT, request [^)]+\)$/,
      );
    },
    fixed: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText(`A project with code ${code} already exists.`);
    },
  });
});

test('T-PROJ-032 · Codes are unique only case-sensitively', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const code = uniqueCode('SKY', testId);
  const lower = code.toLowerCase();
  expect(lower).not.toBe(code);
  await existing(tenant, code, testId);
  const page = await as('manager');
  const form = await openForm(page);
  await fillNewProject(form, { code: lower, name: uniqueName('Skyline Towers 9th floor fit-out', testId), clientName: CLIENT });
  await create(form);
  await waitAnswered(page, form);
  await expectNoCrash(page);
  const both = async (): Promise<number> =>
    Number(await db.value(`SELECT count(*)::int FROM projects.projects WHERE tenant_id = $1 AND lower(code) = $2`, [tenant.id, lower]));
  await expectNotThrottled(page);
  await bug('D-11', {
    symptom: async () => {
      await expect(success(form)).toHaveText(`${lower} created.`);
      expect(await countCoded(tenant, code)).toBe(1);
      expect(await countCoded(tenant, lower)).toBe(1);
      expect(await both()).toBe(2);
    },
    fixed: async () => {
      await expect(refusal(form)).toHaveCount(1);
      // the refusal names the code it collides with (whichever case it prints it in)
      await expect(refusal(form).locator('strong.t')).toContainText(code, { ignoreCase: true });
      // and says it is a duplicate, not a generic conflict: the product has no duplicate-code message yet, so the wording
      // is pinned to the one the exact-duplicate row above expects ("A project with code … already exists.")
      await expect(refusal(form).locator('strong.t')).toContainText(/already/i);
      await expect(refusal(form).locator('strong.t')).not.toContainText(/conflicts with the current state/i);
      expect(await both()).toBe(1);
    },
  });
});

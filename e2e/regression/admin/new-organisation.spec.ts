import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { rerouteActionsToDead } from '../support/dead-api';
import {
  ERROR_PAGE,
  OPERATOR,
  ORG_FIELDS,
  adminAddress,
  eventsFor,
  expectNoPost,
  field,
  fillOrganisation,
  formValues,
  provisionForm,
  slugFor,
  tenantRowCount,
  type NewOrganisation,
} from './_helpers';

/**
 * T-ADM: the New organisation form (CTL-345) where no attempt reaches the
 * live API — the browser's own checks (E1), the contract's local parse that
 * crashes the page (CF-PTL-09), and the unreachable API (E5, the action
 * rerouted to the dead-API copy). None spends the provisioning budget.
 */

function valid(base: string, testId: string): NewOrganisation {
  const email = adminAddress(`meher.bharucha.${testId.toLowerCase()}`, 'navapath-interiors.example');
  return {
    slug: slugFor(base),
    legalName: 'Navapath Interiors Private Limited',
    appOrigin: 'https://navapath-interiors.example',
    adminEmail: email,
    adminExternalId: email,
  };
}

async function openForm(asUser: (c: string, a?: 'admin') => Promise<Page>): Promise<{ page: Page; form: Locator }> {
  const page = await asUser(OPERATOR, 'admin');
  await page.goto('/');
  return { page, form: provisionForm(page) };
}

async function create(form: Locator): Promise<void> {
  await form.getByRole('button', { name: 'Create organisation' }).click();
}

/** Nothing reached the database: no tenant under the slug, and no attempt recorded for it. */
async function expectNothingWritten(slug: string): Promise<void> {
  expect(await tenantRowCount(slug)).toBe(0);
  expect(await eventsFor(slug)).toEqual([]);
}

test('T-ADM-033 · E1: required fields', async ({ asUser, testId }) => {
  const org = valid('e1', testId);
  const { page, form } = await openForm(asUser);
  for (const name of ORG_FIELDS) {
    await page.reload();
    await fillOrganisation(form, org);
    await field(form, name).fill('');
    await expectNoPost(page, () => create(form));
    expect(await field(form, name).evaluate((el) => el.matches(':invalid')), `${name} is :invalid`).toBe(true);
  }

  await page.reload();
  await fillOrganisation(form, { ...org, legalName: '   ' });
  await create(form);
  await expect(form.getByRole('alert').locator('strong.t')).toHaveText(
    'Every field is required. An organisation with no administrator has nobody who can sign in.',
  );
  await expectNothingWritten(org.slug);
});

test('T-ADM-034 · E2: a malformed slug crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(60_000); // four crashes, each on a page of its own
  const org = valid('e2slug', testId);
  for (const slug of ['bhitarang_interiors', 'bhitarang interiors', '3d-studio', 'b']) {
    const { page, form } = await openForm(asUser);
    await fillOrganisation(form, { ...org, slug });
    await create(form);
    await bug('CF-PTL-09', {
      symptom: async () => {
        await expect(page.getByText(ERROR_PAGE), slug).toBeVisible();
        await expect(page.locator('#new-organisation form'), `${slug}: every input is gone with the form`).toHaveCount(0);
      },
      fixed: async () => {
        await expect(form.getByRole('alert'), slug).toContainText(
          slug === 'b' ? /2 characters/ : 'lower case letters, digits and hyphens, starting with a letter',
        );
        expect(await formValues(form, ORG_FIELDS)).toEqual({ ...org, slug });
      },
    });
    // the request never left the browser's server action
    await expectNothingWritten(slug.toLowerCase());
    await page.close();
  }
});

test('T-ADM-035 · E2: an app origin with no scheme crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(30_000);
  const org = { ...valid('e2origin', testId), appOrigin: 'navapath-interiors.example' };
  const { page, form } = await openForm(asUser);
  await fillOrganisation(form, org);
  await create(form);
  await bug('CF-PTL-09', {
    symptom: async () => {
      await expect(page.getByText(ERROR_PAGE)).toBeVisible();
    },
    fixed: async () => {
      await expect(form.getByRole('alert')).toContainText(/app origin|appOrigin/i);
      await expect(field(form, 'appOrigin')).toHaveValue('navapath-interiors.example');
    },
  });
  await expectNothingWritten(org.slug);
});

test('T-ADM-036 · E2: an invalid administrator email crashes the page once the browser check is bypassed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(30_000);
  const org = { ...valid('e2email', testId), adminEmail: 'meher at navapath' };
  const { page, form } = await openForm(asUser);
  await fillOrganisation(form, org);
  await expectNoPost(page, () => create(form));
  expect(await field(form, 'adminEmail').evaluate((el) => el.matches(':invalid'))).toBe(true);

  await form.evaluate((el) => {
    (el as HTMLFormElement).noValidate = true;
  });
  await create(form);
  await bug('CF-PTL-09', {
    symptom: async () => {
      await expect(page.getByText(ERROR_PAGE)).toBeVisible();
    },
    fixed: async () => {
      await expect(form.getByRole('alert')).toContainText(/email/i);
      await expect(field(form, 'adminEmail')).toHaveValue('meher at navapath');
    },
  });
  await expectNothingWritten(org.slug);
});

test('T-ADM-038 · E3: a 41-character slug or a 201-character legal name crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(45_000);
  const base = valid('e3', testId);
  const slug41 = `rg-adm-fortyone-${base.slug.slice(-4)}-`.padEnd(41, 'x');
  expect(slug41.length).toBe(41);
  const name201 = 'Navapath Interiors Private Limited '.padEnd(201, 'N');
  expect(name201.length).toBe(201);

  for (const [what, org, fieldName, limit] of [
    ['slug', { ...base, slug: slug41 }, 'slug', /40/],
    ['legal name', { ...base, legalName: name201 }, 'legalName', /200/],
  ] as const) {
    const { page, form } = await openForm(asUser);
    await fillOrganisation(form, org);
    await create(form);
    await bug('CF-PTL-09', {
      symptom: async () => {
        await expect(page.getByText(ERROR_PAGE), what).toBeVisible();
      },
      fixed: async () => {
        await expect(form.getByRole('alert'), what).toContainText(limit);
        await expect(field(form, fieldName)).toHaveValue(org[fieldName]);
      },
    });
    await expectNothingWritten(org.slug);
    await page.close();
  }
});

test('T-ADM-039 · E5: Create with the API unreachable', async ({ asUser, testId }) => {
  const org = valid('e5', testId);
  const { page, form } = await openForm(asUser);
  await rerouteActionsToDead(page, 'admin');
  await fillOrganisation(form, org);
  await create(form);
  const alert = form.getByRole('alert');
  await expect(alert.locator('strong.t')).toHaveText('The API is not reachable. Nothing was saved.');
  await expect(alert.locator('p').first()).toHaveText('Nothing was saved.');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Organisations');
  await expectNothingWritten(org.slug);
});

import type { Locator, Page } from '@playwright/test';
import { test } from '../support/fixtures';
import { formHydrated } from '../support/hydration';
import type { Tenant } from '../support/tenants';
import { kvOf, reccesOf, recceOf } from '../site/_helpers';
import { open as openStaff } from '../crm/_helpers-a';
import { userOf } from '../orders/_helpers';
import {
  expectAccepted,
  expectDecimalComma,
  expectIndianForms,
  expectNegative,
  expectQuantityPrecision,
  makeProject,
  settle,
  valueOf,
  type Outcome,
  type Subject,
} from './_helpers-b1';

test.describe.configure({ mode: 'default' });

type Dimension = 'bua' | 'carpet' | 'floorHeight';

const FIELD: Record<Dimension, { id: string; key: 'bua' | 'carpet' | 'height'; screen: string }> = {
  bua: { id: '#bua', key: 'bua', screen: 'Built-up area' },
  carpet: { id: '#carpet', key: 'carpet', screen: 'Carpet area' },
  floorHeight: { id: '#floorHeight', key: 'height', screen: 'Clear height' },
};

/**
 * Recce › one dimension of the survey form on a project's Recce tab, as `director`: a project of its own each attempt. The form names
 * a refused dimension by its code key (`bua`, `carpet`, `floorHeight`), which is D-16.
 */
function dimension(tenant: Tenant, page: Page, testId: string, which: Dimension): Subject {
  const f = FIELD[which];
  return {
    label: which,
    screenLabel: f.screen,
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const project = await makeProject(tenant, testId, `${which}${String(n)}`);
      await page.setViewportSize({ width: 1700, height: 1000 });
      await openStaff(page, recceOf(project.id));
      const form: Locator = page.locator('form').filter({ has: page.locator('#recceOn') });
      await formHydrated(form.getByRole('button', { name: 'Record survey', exact: true }));
      await form.locator('#recceOn').fill('2026-09-20');
      await form.locator(f.id).fill(typed);
      await form.getByRole('button', { name: 'Record survey', exact: true }).click();
      const answer = await settle(page, form);
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(form.locator(f.id));
      const stored = (await reccesOf(tenant, project.id)).map((r) => r[f.key]).filter((v): v is string => v !== null);
      let shown = '';
      if (answer.verdict === 'saved') {
        await page.reload();
        shown = ((await kvOf(page.locator('main .recce section.card').first(), f.screen).textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}


// ---- rows

test('T-NFR-177 · Recce › Dimension: accepted forms', async ({ tenant, asUser, testId }) => {
  // Nine attempts (three values on each of three dimensions), each a project, a page load, a write and a reload. Measured wall
  // time in the full run of 2026-11-03 (two workers): 93.5 s, against the 60 s default; 150 s is that plus 60 %. The next longest
  // rows of this file, T-NFR-181 (six attempts) and T-NFR-178 (three), took 40.7 s and 40.6 s and keep the default.
  test.setTimeout(150_000);
  const page = await asUser(userOf(tenant, 'director'));
  for (const which of ['bua', 'carpet', 'floorHeight'] as const) {
    const s = dimension(tenant, page, testId, which);
    await expectAccepted(s, [
      ['1,000', '1000000000', '1,000'],
      [' 12.5 ', '12500000', '12.5'],
      ['0.125', '125000', '0.125'],
    ]);
  }
});

test('T-NFR-178 · Recce › Dimension: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  for (const which of ['bua', 'carpet', 'floorHeight'] as const) {
    const s = dimension(tenant, page, testId, which);
    await expectDecimalComma(s, '12,5', { stored: '125000000', shown: '125' }, { stored: '12500000', shown: '12.5' }, { acceptedForm: /point|\d\.\d/i });
  }
});

test('T-NFR-179 · Recce › Dimension: words and units (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  for (const which of ['bua', 'carpet', 'floorHeight'] as const) {
    const s = dimension(tenant, page, testId, which);
    await expectIndianForms(s, ['12.5 sqft', '1 lakh'], ['12500000', '100000000000'], ['12.5', '1,00,000']);
  }
});

test('T-NFR-180 · Recce › Dimension: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  for (const which of ['bua', 'carpet', 'floorHeight'] as const) {
    const s = dimension(tenant, page, testId, which);
    await expectNegative(s, '-3', { generic: ['D-16'], own: `${FIELD[which].screen} cannot be negative`, wipe: 'CF-PO-12' });
  }
});

test('T-NFR-181 · Recce › Dimension: precision', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  for (const which of ['bua', 'carpet', 'floorHeight'] as const) {
    const s = dimension(tenant, page, testId, which);
    await expectQuantityPrecision(s, ['12.375', '12375000', '12.375'], '1.0000001');
  }
});

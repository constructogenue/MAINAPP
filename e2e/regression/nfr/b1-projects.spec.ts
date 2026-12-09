import type { Page } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import { isOpen } from '../support/known-bugs';
import { formHydrated } from '../support/hydration';
import { uniqueCode, uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { cellOf, field, listedCodes, fillNewProject, newProjectForm, open as openProjects, projectsCoded } from '../projects/_helpers';
import { userOf } from '../orders/_helpers';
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

/** New project › Contract value, on the form of the Projects list as `director`: each attempt is a project with a code of its own. */
function newProject(tenant: Tenant, page: Page, testId: string): Subject {
  return {
    label: 'Contract value',
    screenLabel: 'Contract value',
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const code = uniqueCode(`NP${String(n)}`, testId);
      await openProjects(page, '/projects?new=1#new-project');
      const form = newProjectForm(page);
      await formHydrated(field(form, 'code'));
      await fillNewProject(form, { code, name: uniqueName('Skyline Towers 7th floor fit-out', testId), clientName: 'Akashdeep Realty LLP', originalValue: typed });
      await form.getByRole('button', { name: 'Create project' }).click();
      const answer = await settle(page, form);
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(field(form, 'originalValue'));
      const stored = (await projectsCoded(tenant, code)).map((r) => String(r['original_value']));
      let shown = '';
      if (answer.verdict === 'saved') {
        await openProjects(page, `/projects?q=${encodeURIComponent(code)}`);
        // the table must be drawn before its column heads are read
        expect(await listedCodes(page)).toEqual([code]);
        shown = ((await (await cellOf(page, code, 'Contract')).textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

// ---- rows

test('T-NFR-142 · New project › Contract value: Indian grouping and ₹ accepted', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = newProject(tenant, page, testId);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-143 · New project › Contract value: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = newProject(tenant, page, testId);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-144 · New project › Contract value: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = newProject(tenant, page, testId);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-145 · New project › Contract value: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = newProject(tenant, page, testId);
  await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-PRJ-13', crash: 'CF-PRJ-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12') });
});

test('T-NFR-146 · New project › Contract value: three decimals', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = newProject(tenant, page, testId);
  await expectTooPrecise(s, '1000.555', 2);
});

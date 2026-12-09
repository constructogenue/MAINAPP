import type { Page } from '@playwright/test';
import { test } from '../support/fixtures';
import { db } from '../support/db';
import { card, fillRaise, openRaise, raiseForm, field } from '../variations/_helpers';
import type { Tenant } from '../support/tenants';
import { userOf } from '../orders/_helpers';
import {
  expectAccepted,
  expectDecimalComma,
  expectIndianForms,
  expectTooPrecise,
  makeProject,
  settle,
  valueOf,
  type Outcome,
  type Subject,
} from './_helpers-b1';

test.describe.configure({ mode: 'default' });

/** Variation › Cost impact, on the Variations tab of a project of the test's own as `director`: each attempt is variation `VO-<n+1>`. */
function costImpact(tenant: Tenant, page: Page, testId: string, projectId: string): Subject {
  return {
    label: 'Cost impact',
    screenLabel: 'Cost impact',
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const number = `VO-${String(n + 1).padStart(2, '0')}`;
      const form = await openRaise(page, projectId);
      await fillRaise(form, { number, title: `Additional glass partition – MD cabin ${testId}`, costImpact: typed });
      await form.getByRole('button', { name: 'Raise variation' }).click();
      const answer = await settle(page, form);
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(field(raiseForm(page), 'costImpact'));
      const row = await db.maybe(`SELECT cost_impact::text AS v FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2 AND number = $3`, [tenant.id, projectId, number]);
      const stored = row === undefined ? [] : [String(row['v'])];
      let shown = '';
      if (answer.verdict === 'saved') {
        await page.reload();
        shown = ((await card(page, number).locator('.num > *').first().textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

// ---- rows

test('T-NFR-167 · Variation › Cost impact: Indian grouping and ₹ accepted', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'v');
  const s = costImpact(tenant, page, testId, project.id);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-168 · Variation › Cost impact: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'v');
  const s = costImpact(tenant, page, testId, project.id);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-169 · Variation › Cost impact: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'v');
  const s = costImpact(tenant, page, testId, project.id);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-170 · Variation › Cost impact: negative', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'v');
  const s = costImpact(tenant, page, testId, project.id);
  await expectAccepted(s, [['-50,000', '-5000000', '-₹50,000.00']]);
});

test('T-NFR-171 · Variation › Cost impact: three decimals', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'v');
  const s = costImpact(tenant, page, testId, project.id);
  await expectTooPrecise(s, '1000.555', 2);
});

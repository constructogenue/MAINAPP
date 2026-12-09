import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { approvedSelection, S1, briefRows, cellsOf, field, formIn, open as openTab, pathOf, rowsOf, sectionOf as sectionIn, selectionRowsOf, substitutionRows } from '../design-build/_helpers-a';
import { agreementRow, formWith, hydrated, input, sectionOf } from '../design-build/_helpers-b';
import { asApi, userOf } from '../orders/_helpers';
import {
  expectAccepted,
  expectDecimalComma,
  expectIndianForms,
  expectNegative,
  expectTooPrecise,
  makeProject,
  settle,
  valueOf,
  type Outcome,
  type Subject,
} from './_helpers-b1';

test.describe.configure({ mode: 'default' });

const WIDE = { width: 1700, height: 1000 } as const;

type Bound = 'budgetMin' | 'budgetMax';

/**
 * Brief › Budget from / Budget to, on the Brief tab as `director`: a project of its own each attempt, the other bound fixed so
 * the range is always valid. The action swallows the parser's message, so every refusal is the one wording (`catchAll`).
 */
function budget(tenant: Tenant, page: Page, testId: string, bound: Bound): Subject {
  const col = bound === 'budgetMin' ? 'budget_min_paise' : 'budget_max_paise';
  return {
    label: bound === 'budgetMin' ? 'Budget from' : 'Budget to',
    screenLabel: bound === 'budgetMin' ? 'Budget from' : 'Budget to',
    catchAll: 'A budget has to be an amount in rupees.',
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const project = await makeProject(tenant, testId, `${bound}${String(n)}`);
      await page.setViewportSize(WIDE);
      await openTab(page, pathOf(project.id, 'brief'));
      const f = await formIn(page.locator('main'), 'Save the brief');
      await field(f, 'engagementType').fill('Turnkey design and build');
      await field(f, 'approvalAuthority').fill('Mr. Anand Rao, Director – Admin');
      await field(f, 'scopeSummary').fill('Ground-floor reception and open office');
      await field(f, 'budgetMin').fill(bound === 'budgetMin' ? typed : '1');
      await field(f, 'budgetMax').fill(bound === 'budgetMax' ? typed : '9,99,99,999');
      await f.getByRole('button', { name: 'Save the brief', exact: true }).click();
      // the first save swaps "No brief yet" for Version 1 (CF-RG-23), so the version card is the answer
      const answer = await settle(page, f, sectionIn(page, 'Version 1'));
      const kept = answer.verdict === 'refused' ? await valueOf(field(f, bound)) : '';
      const row = (await briefRows(tenant, project.id))[0];
      const stored = row === undefined || row[col] === null ? [] : [String(row[col])];
      let shown = '';
      if (answer.verdict === 'saved') {
        await page.reload();
        const fact = sectionIn(page, 'Version 1').locator('dl.kv dt', { hasText: /^Budget$/ }).locator('xpath=following-sibling::dd[1]');
        const [from, to] = ((await fact.textContent()) ?? '').trim().split(' to ');
        shown = (bound === 'budgetMin' ? from : to) ?? '';
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

/** Commercials › Contract value, on the Commercials tab as `director`: a project with no agreement each attempt. */
function contract(tenant: Tenant, page: Page, testId: string): Subject {
  return {
    label: 'Contract value',
    screenLabel: 'Contract value',
    catchAll: 'A contract value is an amount in rupees.',
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const project = await makeProject(tenant, testId, `c${String(n)}`);
      await page.setViewportSize(WIDE);
      await openTab(page, pathOf(project.id, 'commercials'));
      const form = await hydrated(formWith(page.locator('main'), 'Save the agreement'), 'Save the agreement');
      await input(form, 'contractValue').fill(typed);
      await form.getByRole('button', { name: 'Save the agreement', exact: true }).click();
      // the first save swaps the form for the Agreement card (CF-RG-23), so the card is the answer
      const answer = await settle(page, form, sectionOf(page, /^Agreement$/));
      const kept = answer.verdict === 'refused' ? await valueOf(input(form, 'contractValue')) : '';
      const row = await agreementRow(tenant, project.id);
      const stored = row === undefined || row['contract_value_paise'] === null ? [] : [String(row['contract_value_paise'])];
      let shown = '';
      if (answer.verdict === 'saved') {
        await page.reload();
        shown = ((await sectionOf(page, /^Agreement$/).locator('dt', { hasText: /^Contract value$/ }).locator('xpath=following-sibling::dd[1]').textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

/** Selections › Price, on the Selections tab as `director`: an item of its own each attempt, on a project of its own. */
function price(tenant: Tenant, page: Page, testId: string): Subject {
  return {
    label: 'Unit price',
    screenLabel: 'Unit price',
    catchAll: 'A unit price is an amount in rupees.',
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const project = await makeProject(tenant, testId, `s${String(n)}`);
      await page.setViewportSize(WIDE);
      await openTab(page, pathOf(project.id, 'selections'));
      const f = await formIn(sectionIn(page, 'Propose an item'), 'Propose it');
      const item = 'Task chair, mesh back';
      await field(f, 'roomLabel').fill('Open office');
      await field(f, 'itemName').fill(item);
      await field(f, 'unitPrice').fill(typed);
      await field(f, 'quantity').fill('14');
      await f.getByRole('button', { name: 'Propose it', exact: true }).click();
      const answer = await settle(page, f);
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(field(f, 'unitPrice'));
      const row = (await selectionRowsOf(tenant, project.id))[0];
      const stored = row === undefined || row['unit_price_paise'] === null ? [] : [String(row['unit_price_paise'])];
      let shown = '';
      if (answer.verdict === 'saved') {
        await page.reload();
        const line: Locator = rowsOf(sectionIn(page, 'Selections')).filter({ hasText: item });
        shown = (await cellsOf(line))[2] ?? '';
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

// ---- rows

test('T-NFR-162 · Brief › Budget: Indian grouping and ₹ accepted', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  for (const bound of ['budgetMin', 'budgetMax'] as const) {
    const s = budget(tenant, page, testId, bound);
    await expectAccepted(s, [
      ['1,00,000', '10000000', '₹1,00,000.00'],
      ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
      [' 1000 ', '100000', '₹1,000.00'],
    ]);
  }
});

test('T-NFR-163 · Brief › Budget: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  for (const bound of ['budgetMin', 'budgetMax'] as const) {
    const s = budget(tenant, page, testId, bound);
    await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
  }
});

test('T-NFR-164 · Brief › Budget: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  for (const bound of ['budgetMin', 'budgetMax'] as const) {
    const s = budget(tenant, page, testId, bound);
    await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
  }
});

test('T-NFR-165 · Brief › Budget: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  for (const bound of ['budgetMin', 'budgetMax'] as const) {
    const s = budget(tenant, page, testId, bound);
    await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-PRJ-13', crash: 'CF-PRJ-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12') });
  }
});

test('T-NFR-166 · Brief › Budget: three decimals', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  for (const bound of ['budgetMin', 'budgetMax'] as const) {
    const s = budget(tenant, page, testId, bound);
    await expectTooPrecise(s, '1000.555', 2);
  }
});

test('T-NFR-172 · Commercials › Contract value: Indian grouping and ₹ accepted', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = contract(tenant, page, testId);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-173 · Commercials › Contract value: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = contract(tenant, page, testId);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-174 · Commercials › Contract value: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = contract(tenant, page, testId);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-175 · Commercials › Contract value: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = contract(tenant, page, testId);
  await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-PRJ-13', crash: 'CF-PRJ-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12') });
});

test('T-NFR-176 · Commercials › Contract value: three decimals', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = contract(tenant, page, testId);
  await expectTooPrecise(s, '1000.555', 2);
});

test('T-NFR-182 · Selections › Price: Indian grouping and ₹ accepted', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = price(tenant, page, testId);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-183 · Selections › Price: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = price(tenant, page, testId);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-184 · Selections › Price: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = price(tenant, page, testId);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

/**
 * An approved item's "Propose an alternative" on a project of its own, with the direction chosen and the price difference typed:
 * what the form answered, the `price_delta_paise` stored and the difference as the Alternatives table prints it after a reload.
 */
async function proposeAlternative(
  tenant: Tenant,
  page: Page,
  tag: string,
  direction: 'more' | 'less',
  typed: string,
): Promise<{ verdict: string; title: string; stored: string[]; shown: string }> {
  const project = await makeProject(tenant, tag, 'alt');
  const selectionId = await approvedSelection(asApi(userOf(tenant, 'admin')), project.id, S1);
  await page.setViewportSize(WIDE);
  await openTab(page, pathOf(project.id, 'selections'));
  const row = rowsOf(sectionIn(page, 'Selections')).filter({ has: page.locator('td:nth-child(2)', { hasText: S1.itemName }) });
  const form = await formIn(row, 'Propose an alternative');
  await field(form, 'direction').selectOption(direction);
  await field(form, 'proposedSpec').fill('Featherlite Optima Plus');
  await field(form, 'reason').fill('Optima discontinued by the maker');
  await field(form, 'priceDelta').fill(typed);
  await field(form, 'leadTimeDeltaDays').fill('7');
  await form.getByRole('button', { name: 'Propose an alternative', exact: true }).click();
  const answer = await settle(page, form);
  const stored = (await substitutionRows(tenant, selectionId)).map((r) => String(r['price_delta_paise']));
  let shown = '';
  if (answer.verdict === 'saved') {
    await page.reload();
    shown = (await cellsOf(rowsOf(sectionIn(page, 'Alternatives waiting for a decision')).first()))[3] ?? '';
  }
  return { verdict: answer.verdict, title: answer.title, stored, shown };
}

// `selections/actions.ts`: the one sentence for a sign typed on an alternative's price difference (CF-RG-105)
const SIGNED = 'Price difference: type the amount without a sign. Costs more or Costs less says which way.';

test('T-NFR-185 · Selections › Price: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  // Plan deviation: a selection's own unit price is not signed, so the "Propose it" form refuses a negative (first check). The
  // signed price on this tab is an alternative's difference, where the plan's "a saving is a real value here" applies: the
  // plan's -50,000 is typed there under "Costs more" (CF-RG-105: today the minus reverses the direction and a saving of
  // -5000000 is stored), and "Costs less" + 50,000 is the way a saving is written (pass check).
  const page = await asUser(userOf(tenant, 'director'));
  await expectNegative(price(tenant, page, testId), '-50,000', {
    generic: ['CF-PRJ-18', 'CF-RG-56'],
    wipe: 'CF-PRJ-13',
    crash: 'CF-PRJ-12',
    crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12'),
  });

  const more = await proposeAlternative(tenant, page, `${testId}-more`, 'more', '-50,000');
  await bug('CF-RG-105', {
    symptom: async () => {
      expect({ verdict: more.verdict, stored: more.stored, shown: more.shown }).toEqual({ verdict: 'saved', stored: ['-5000000'], shown: '− ₹50,000.00' });
    },
    fixed: async () => {
      // a sign typed with "Costs more" is refused on the field, in the sentence that says how to say which way, and nothing is stored
      expect({ verdict: more.verdict, title: more.title, stored: more.stored }).toEqual({ verdict: 'refused', title: SIGNED, stored: [] });
    },
  });

  // a minus after the currency symbol is the same sign, and is refused the same way
  const symbol = await proposeAlternative(tenant, page, `${testId}-symbol`, 'more', '₹-50,000');
  await bug('CF-RG-105', {
    symptom: async () => {
      expect({ verdict: symbol.verdict, stored: symbol.stored }).toEqual({ verdict: 'saved', stored: ['-5000000'] });
    },
    fixed: async () => {
      expect({ verdict: symbol.verdict, title: symbol.title, stored: symbol.stored }).toEqual({ verdict: 'refused', title: SIGNED, stored: [] });
    },
  });

  const less = await proposeAlternative(tenant, page, `${testId}-less`, 'less', '50,000');
  expect({ verdict: less.verdict, stored: less.stored, shown: less.shown }).toEqual({ verdict: 'saved', stored: ['-5000000'], shown: '− ₹50,000.00' });
});

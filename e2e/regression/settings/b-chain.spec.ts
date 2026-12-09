import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { activeChainId, db } from '../support/db';
import { bug } from '../support/known-bugs';
import { uniqueName } from '../support/ids';
import {
  PATH,
  UNREACHABLE,
  alertIn,
  countActions,
  doubleSubmit,
  expectAnswered,
  expectNoCrash,
  field,
  force,
  formBy,
  mineTenant,
  n01,
  okIn,
  section,
  submitOf,
  userOf,
  tid,
} from './_helpers-b';

/**
 * T-SET: Settings › Approval steps (`settings/approvals/page.tsx`, `ChainForm`, `saveChain`).
 *
 * The plan does not pin the chain for 174–181 except 177's API probe; these
 * rows edit "Site imprest", which no a-* row configures (T-SET-080–087 edit the
 * purchase-order and payment chains). Plan deviation for the rows that save
 * (176, 179, 180): `pool` → the worker's own tenant, because "one new active
 * chain" and "the stored role" are read tenant-wide (review rule 5).
 */

const ENTITY = 'site_imprest';
const TITLE = 'Site imprest';

async function chainForm(page: Page): Promise<Locator> {
  return formBy(section(page, TITLE), 'Save chain');
}

const stage = (form: Locator, n: number, what: 'name' | 'approver role' | 'approvers needed' | 'signs alone up to, in rupees') =>
  form.getByLabel(`Stage ${String(n)} ${what}`, { exact: true });

async function activeChain(tenantId: string, entity = ENTITY): Promise<string> {
  return String(
    await db.value(`SELECT id FROM workflow.approval_chains WHERE tenant_id = $1 AND entity_type = $2 AND is_active`, [tenantId, entity]),
  );
}

async function chainCount(tenantId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM workflow.approval_chains WHERE tenant_id = $1 AND entity_type = $2`, [tenantId, ENTITY]));
}

test('T-SET-174 · E1 chain: the name left empty, or no stage', async ({ tenant, as }) => {
  const before = await activeChain(tenant.id);
  const page = await as('admin');
  await page.goto(PATH.approvals);
  let form = await chainForm(page);
  const stageOne = await stage(form, 1, 'name').inputValue();
  await field(form, 'name').fill('');
  const sent = countActions(page);
  await submitOf(form).click();
  expect(await field(form, 'name').evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  // proves a NEGATIVE: the blocked submit sends no request
  await page.waitForTimeout(500);
  expect(sent()).toBe(0);
  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A chain needs a name.');
  expect(await activeChain(tenant.id)).toBe(before);

  await page.reload();
  form = await chainForm(page);
  await field(form, 'name').fill('Imprest sanction');
  for (let n = 1; n <= 4; n += 1) await stage(form, n, 'name').fill('');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A chain needs at least one stage.');
  expect(await activeChain(tenant.id)).toBe(before);
  await page.reload();
  await expect(stage(await chainForm(page), 1, 'name')).toHaveValue(stageOne);
});

test('T-SET-175 · E2 chain: a ceiling that is not money', async ({ tenant, as }) => {
  const before = await activeChain(tenant.id);
  const page = await as('admin');
  await page.goto(PATH.approvals);
  const form = await chainForm(page);
  await stage(form, 1, 'name').fill('Finance check');
  await stage(form, 1, 'signs alone up to, in rupees').fill('five lakh');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('Approval ceiling for stage "Finance check": "five lakh" is not a number. Type the amount in figures, for example 2,50,000.00. Leave it blank for no limit.');
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  expect(await activeChain(tenant.id)).toBe(before);
});

test('T-SET-176 · E3 chain: "two" approvers, and a huge ceiling', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await activeChain(mine.id);
  const chains = await chainCount(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.approvals);
  let form = await chainForm(page);
  const name1 = await stage(form, 1, 'name').inputValue();
  await stage(form, 1, 'approvers needed').fill('two');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText(`Stage "${name1}" needs a whole number of approvers.`);
  expect(await activeChain(mine.id)).toBe(before);

  await page.reload();
  form = await chainForm(page);
  await stage(form, 1, 'approvers needed').fill('1');
  await stage(form, 1, 'signs alone up to, in rupees').fill('99,99,99,99,999.99');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(okIn(form)).toHaveText(`Saved. ${await field(form, 'name').inputValue()} now has 1 stage, and it applies to requests from now on.`);
  const after = await activeChain(mine.id);
  expect(await chainCount(mine.id)).toBe(chains + 1);
  const s = await db.one(`SELECT approval_ceiling_paise::text AS c FROM workflow.approval_stages WHERE tenant_id = $1 AND chain_id = $2 AND sequence = 1`, [
    mine.id,
    after,
  ]);
  expect(s['c']).toBe('9999999999999');

  // What the page may draw for this entity type: one (name, ceiling) per chain the API lists for it.
  const listed = expectStatus(
    await api(userOf(mine, 'admin')).get<{ items: Array<{ id: string; entityType: string; name: string; isActive: boolean; stages: Array<{ approvalCeilingPaise: string | null }> }> }>(
      '/api/v1/workflow/chains',
    ),
    200,
    'read chains',
  ).items.filter((c) => c.entityType === ENTITY);
  const shown = (ceiling: string | null): string => {
    if (ceiling === null) return '';
    if (ceiling === '9999999999999') return '99,99,99,99,999.99';
    throw new Error(`a ceiling this test did not write: ${ceiling}`);
  };
  const known = listed.map((c) => `${c.name} / ${shown(c.stages[0]?.approvalCeilingPaise ?? null)}`);
  const active = `${String(await field(form, 'name').inputValue())} / 99,99,99,99,999.99`;
  const stored = await db.many(`SELECT id::text, is_active FROM workflow.approval_chains WHERE tenant_id = $1 AND entity_type = $2 `, [mine.id, ENTITY]);
  const drawn: string[] = [];
  for (let n = 0; n < 3; n += 1) {
    await page.reload();
    const f = await chainForm(page);
    drawn.push(`${await field(f, 'name').inputValue()} / ${await stage(f, 1, 'signs alone up to, in rupees').inputValue()}`);
  }
  await bug('CF-RG-08', {
    // the API lists every chain for the type, superseded ones too (`workflow/src/api/routes.ts:116-119`), and the
    // page keeps whichever comes last (`settings/approvals/page.tsx`, `new Map(...)`): which one is arbitrary
    symptom: async () => {
      const byId = (x: { id: unknown }, y: { id: unknown }) => (String(x.id) < String(y.id) ? -1 : 1);
      expect(
        listed.map((c) => ({ id: c.id, active: c.isActive })).sort(byId),
        'the API lists every chain for the type, inactive ones included',
      ).toEqual(stored.map((r) => ({ id: r['id'], active: r['is_active'] })).sort(byId));
      expect(listed.filter((c) => !c.isActive).length).toBe(stored.length - 1);
      expect(stored.length > 1, `more than one ${ENTITY} chain is stored (${String(stored.length)})`).toBe(true);
      for (const d of drawn) expect(known, `the page drew "${d}"`).toContain(d);
    },
    fixed: async () => {
      expect(drawn).toEqual([active, active, active]);
    },
  });
});

test('T-SET-177 · E4 chain: without `manage_settings`', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const probe = uniqueName('Probe chain', tid(testId));
  const chains = expectStatus(
    await apiAs('admin').get<{ items: Array<{ entityType: string; stages: unknown[] }> }>('/api/v1/workflow/chains'),
    200,
    'read chains',
  );
  const stages = chains.items.find((c) => c.entityType === 'purchase_order')?.stages ?? [
    { name: 'Pending Approval', sequence: 1, approverRole: 'finance', minApprovals: 1, approvalCeilingPaise: null },
  ];
  for (const role of ['finance', 'zero'] as const) {
    const res = await apiAs(role).put('/api/v1/workflow/chains/purchase_order', { name: `${probe} ${role}`, stages, expectedChainId: await activeChainId(tenant.id, 'purchase_order') });
    expect(res.status, `${role}: PUT /api/v1/workflow/chains/purchase_order`).toBe(403);
  }
  const written = async () =>
    Number(await db.value(`SELECT count(*)::int FROM workflow.approval_chains WHERE tenant_id = $1 AND name LIKE $2`, [tenant.id, `${probe}%`]));
  expect(await written()).toBe(0);
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    // one form per chain the page lists: the five default entity types (`DEFAULT_CHAINS`)
    await n01(
      page,
      PATH.approvals,
      'Save chain',
      'Refused',
      async (form) => {
        await field(form, 'name').fill(`${probe} ui ${role}`);
        await submitOf(form).click();
        await expectAnswered(page, form);
        await expect(alertIn(form)).toContainText('Nothing was saved.');
      },
      5,
    );
  }
  expect(await written()).toBe(0);
});

test('T-SET-178 · E5 chain: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.approvals);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save chain' })).toHaveCount(0);
});

test('T-SET-179 · E6 chain: two editors', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  // The precondition, set rather than assumed: one Site imprest chain, "Imprest sanction", stage 1 on Finance.
  expectStatus(
    await api(userOf(mine, 'admin')).put(`/api/v1/workflow/chains/${ENTITY}`, {
      name: 'Imprest sanction',
      stages: [{ name: 'Pending Approval', sequence: 1, approverRole: 'finance', minApprovals: 1, approvalCeilingPaise: null }],
      expectedChainId: await activeChainId(mine.id, ENTITY),
    }),
    [200, 201],
    'set the imprest chain',
  );
  const a = await asUser(userOf(mine, 'admin'));
  const b = await asUser(userOf(mine, 'director'));
  await a.goto(PATH.approvals);
  await b.goto(PATH.approvals);
  const formA = await chainForm(a);
  const formB = await chainForm(b);
  expect({ name: await field(formB, 'name').inputValue(), role: await stage(formB, 1, 'approver role').inputValue() }).toEqual({
    name: 'Imprest sanction',
    role: 'finance',
  });
  await stage(formA, 1, 'approver role').selectOption('director');
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText('Saved. Imprest sanction now has 1 stage, and it applies to requests from now on.');
  await field(formB, 'name').fill('Imprest sanction (renamed)');
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  const chain = await activeChain(mine.id);
  const stored = await db.one(
    `SELECT c.name, s.approver_role FROM workflow.approval_chains c JOIN workflow.approval_stages s ON s.tenant_id = c.tenant_id AND s.chain_id = c.id
      WHERE c.tenant_id = $1 AND c.id = $2 AND s.sequence = 1`,
    [mine.id, chain],
  );
  await bug('CF-RG-07', {
    // B's stale page still showed Finance; its save writes a new chain carrying it
    symptom: async () => {
      await expect(okIn(formB)).toHaveText('Saved. Imprest sanction (renamed) now has 1 stage, and it applies to requests from now on.');
      expect(stored).toEqual({ name: 'Imprest sanction (renamed)', approver_role: 'finance' });
    },
    fixed: async () => {
      await expect(alertIn(formB)).toContainText('Nothing was saved.');
      expect(stored).toEqual({ name: 'Imprest sanction', approver_role: 'director' });
    },
  });

  // Tab A, reloaded, shows what is stored. The page's pick among the type's chains is CF-RG-08.
  const listed = expectStatus(
    await api(userOf(mine, 'admin')).get<{ items: Array<{ entityType: string; name: string; stages: Array<{ approverRole: string }> }> }>('/api/v1/workflow/chains'),
    200,
    'read chains',
  ).items.filter((c) => c.entityType === ENTITY);
  await a.reload();
  const reloaded = await chainForm(a);
  const drawn = { name: await field(reloaded, 'name').inputValue(), approver_role: await stage(reloaded, 1, 'approver role').inputValue() };
  await bug('CF-RG-08', {
    symptom: async () => {
      expect(listed.map((c) => ({ name: c.name, approver_role: c.stages[0]?.approverRole }))).toContainEqual(drawn);
    },
    fixed: async () => {
      expect(drawn).toEqual(stored);
    },
  });
});

test('T-SET-180 · E7 chain: a double click saves once', async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await chainCount(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.approvals);
  const form = await chainForm(page);
  const name = await field(form, 'name').inputValue();
  const sent = await doubleSubmit(page, form, PATH.approvals, 'Saving…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText(`Saved. ${name} now has 1 stage, and it applies to requests from now on.`);
  expect(sent()).toBe(1);
  expect(await chainCount(mine.id)).toBe(before + 1);
  expect(Number(await db.value(`SELECT count(*)::int FROM workflow.approval_chains WHERE tenant_id = $1 AND entity_type = $2 AND is_active`, [mine.id, ENTITY]))).toBe(1);
  await page.reload();
  await expect(field(await chainForm(page), 'name')).toHaveValue(name);
});

test('T-SET-181 · E8 chain: a refusal wipes the stages', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await page.goto(PATH.approvals);
  const form = await chainForm(page);
  const defaults = { name: await stage(form, 2, 'name').inputValue(), ceiling: await stage(form, 2, 'signs alone up to, in rupees').inputValue() };
  await stage(form, 2, 'name').fill('Director sign-off');
  await stage(form, 2, 'approver role').selectOption('director');
  await stage(form, 2, 'signs alone up to, in rupees').fill('five lakh');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expectNoCrash(page);
  await expect(alertIn(form)).toContainText('Approval ceiling for stage "Director sign-off": "five lakh" is not a number. Type the amount in figures, for example 2,50,000.00. Leave it blank for no limit.');
  const values = { name: await stage(form, 2, 'name').inputValue(), ceiling: await stage(form, 2, 'signs alone up to, in rupees').inputValue() };
  await bug('CF-CRM-09', {
    symptom: async () => {
      expect(values).toEqual(defaults);
    },
    fixed: async () => {
      expect(values).toEqual({ name: 'Director sign-off', ceiling: 'five lakh' });
    },
  });
});

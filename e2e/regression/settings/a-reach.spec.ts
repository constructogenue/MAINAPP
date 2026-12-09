import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { companyVersion, grantsVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import { SALES_FIXTURE_MODULES, refusal } from './_helpers-a';

/**
 * T-SET-015–042: every settings page, typed by a role that may not reach it
 * (N-01). Finance holds the modules but not `manage_settings` / `manage_users`;
 * zero-role holds nothing. The API refusals that already hold are asserted
 * plainly; the page being drawn in full is the N-01 symptom. The fixed branch
 * is what `outOfReach()` says: "Refused" for an action not held, "Not here"
 * for a module the role does not reach — and no form.
 */

type Drawn = (page: Page) => Promise<void>;

/** What "the page is drawn in full" means for each page: its real controls, not only its heading. */
const DRAWN: Record<string, { path: string; drawn: Drawn; forms: RegExp }> = {
  hub: {
    path: '/settings',
    drawn: async (page) => {
      await expect(page.locator('a.hub-card')).toHaveCount(15);
    },
    forms: /^$/,
  },
  company: {
    path: '/settings/company',
    drawn: async (page) => {
      await expect(page.getByRole('button', { name: 'Save these details' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Save defaults' })).toBeVisible();
    },
    forms: /^Save (these details|defaults)$/,
  },
  tax: {
    path: '/settings/tax',
    drawn: async (page) => {
      await expect(page.getByRole('button', { name: 'Record the answers' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Record as provisional' })).toBeVisible();
    },
    forms: /^Record (the answers|as provisional)$/,
  },
  people: {
    path: '/settings/people',
    drawn: async (page) => {
      await expect(page.locator('h2.ct', { hasText: /^People — \d+ active of \d+$/ })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Create invitation link' })).toBeVisible();
    },
    forms: /^Create invitation link$/,
  },
  roles: {
    path: '/settings/roles',
    drawn: async (page) => {
      // every role's form, each with all 17 module boxes, and the ten default roles' saves among them
      const roleForms = await page.locator('form').filter({ has: page.locator('input[name="roleKey"]') }).count();
      await expect(page.getByRole('button', { name: /^Save / })).toHaveCount(roleForms);
      await expect(page.locator('input[type="checkbox"][name="module"]')).toHaveCount(roleForms * 17);
      for (const label of ['Administrator', 'Director', 'Finance', 'Accountant', 'Procurement', 'Project manager', 'Site team', 'Engineer', 'Designer', 'Sales']) {
        await expect(page.getByRole('button', { name: `Save ${label}`, exact: true })).toHaveCount(1);
      }
      await expect(page.getByRole('button', { name: 'Add role' })).toBeVisible();
    },
    forms: /^(Save .+|Add role)$/,
  },
  approvals: {
    path: '/settings/approvals',
    drawn: async (page) => {
      await expect(page.getByRole('button', { name: 'Save chain' })).toHaveCount(5);
    },
    forms: /^Save chain$/,
  },
  modules: {
    path: '/settings/modules',
    drawn: async (page) => {
      await expect(page.getByRole('button', { name: /^Turn (on|off) / })).toHaveCount(11);
    },
    forms: /^Turn (on|off) /,
  },
  numbering: {
    path: '/settings/number-series',
    drawn: async (page) => {
      await expect(page.getByRole('button', { name: 'Save this format' })).toHaveCount(3);
    },
    forms: /^Save this format$/,
  },
  trades: {
    path: '/settings/trade-packages',
    drawn: async (page) => {
      await expect(page.getByRole('button', { name: 'Add this trade' })).toBeVisible();
    },
    forms: /^(Add this trade|Save)$/,
  },
  terminology: {
    path: '/settings/terminology',
    drawn: async (page) => {
      await expect(page.locator('input[type="radio"]')).toHaveCount(8);
      await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
    },
    forms: /^Save$/,
  },
  clients: {
    path: '/settings/client-access',
    drawn: async (page) => {
      await expect(page.locator('h2.ct', { hasText: /^Client logins — \d+$/ })).toBeVisible();
    },
    forms: /^(Give access|Revoke .+)$/,
  },
  vendors: {
    path: '/settings/vendor-access',
    drawn: async (page) => {
      await expect(page.locator('h2.ct', { hasText: /^Vendor logins — \d+$/ })).toBeVisible();
    },
    forms: /^(Give access|Revoke .+)$/,
  },
  stock: {
    path: '/settings/inventory',
    drawn: async (page) => {
      await expect(page.getByRole('button', { name: 'Register location' })).toBeVisible();
    },
    forms: /^(Register location|Retire)$/,
  },
  audit: {
    path: '/settings/audit',
    drawn: async (page) => {
      await expect(page.locator('h2.ct', { hasText: /^Audit — \d+ events$/ })).toBeVisible();
    },
    forms: /^$/,
  },
};

async function noForms(page: Page, forms: RegExp): Promise<void> {
  if (forms.source === '^$') return;
  await expect(page.getByRole('button', { name: forms })).toHaveCount(0);
}

/** Type the page's address as a role that may not reach it; the page drawn in full is N-01's symptom. */
async function reach(as: (role: 'finance' | 'zero') => Promise<Page>, role: 'finance' | 'zero', key: keyof typeof DRAWN, fixedTitle: 'Refused' | 'Not here'): Promise<void> {
  const spec = DRAWN[key];
  if (spec === undefined) throw new Error(`no page ${String(key)}`);
  const page = await as(role);
  await page.goto(spec.path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      await spec.drawn(page);
      await expect(refusal(page, fixedTitle)).toHaveCount(0);
    },
    fixed: async () => {
      await expect(refusal(page, fixedTitle)).toBeVisible();
      await noForms(page, spec.forms);
    },
  });
}

test('T-SET-015 · Hub, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'hub', 'Refused');
});

test('T-SET-017 · Tax, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'tax', 'Refused');
});

test('T-SET-018 · People, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'people', 'Refused');
});

test('T-SET-020 · Approval steps, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'approvals', 'Refused');
});

test('T-SET-021 · Modules, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'modules', 'Refused');
});

test('T-SET-022 · Numbering, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'numbering', 'Refused');
});

test('T-SET-023 · Trade packages, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'trades', 'Refused');
});

test('T-SET-024 · Terminology, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'terminology', 'Refused');
});

test('T-SET-025 · Client access, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'clients', 'Refused');
});

test('T-SET-026 · Vendor access, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'vendors', 'Refused');
});

test('T-SET-027 · Stock locations, as finance', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'finance', 'stock', 'Refused');
});

test('T-SET-029 · Hub, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'hub', 'Refused');
});

test('T-SET-030 · Company, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'company', 'Refused');
});

test('T-SET-031 · Tax, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'tax', 'Refused');
});

test('T-SET-032 · People, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'people', 'Refused');
});

test('T-SET-033 · Roles, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'roles', 'Refused');
});

test('T-SET-034 · Approval steps, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'approvals', 'Refused');
});

test('T-SET-035 · Modules, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'modules', 'Refused');
});

test('T-SET-036 · Numbering, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'numbering', 'Refused');
});

test('T-SET-037 · Trade packages, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'trades', 'Refused');
});

test('T-SET-038 · Terminology, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'terminology', 'Refused');
});

test('T-SET-039 · Client access, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'clients', 'Not here');
});

test('T-SET-040 · Vendor access, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'vendors', 'Not here');
});

test('T-SET-041 · Stock locations, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'stock', 'Not here');
});

test('T-SET-042 · Activity log, with no role', { tag: ['@bug'] }, async ({ as }) => {
  await reach(as, 'zero', 'audit', 'Refused');
});


test('T-SET-016 · Company, as finance', { tag: ['@bug'] }, async ({ tenant, as, apiAs }) => {
  const res = await apiAs('finance').put('/api/v1/settings/company', {
    expectedVersion: await companyVersion(tenant.id),
    gstin: '',
    pan: '',
    cin: '',
    tan: '',
    address: '4th Floor, Prestige Obelisk, Kasturba Road, Bengaluru 560001',
    phone: '',
    email: '',
    website: '',
    bankName: '',
    bankBranch: '',
    bankIfsc: '',
    documentFooter: '',
  });
  expect(res.status, res.text).toBe(403);
  const page = await as('finance');
  await page.goto('/settings/company');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const spec = DRAWN['company'];
  if (spec === undefined) throw new Error('no company page');
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      await spec.drawn(page);
      await expect(refusal(page, 'Refused')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(refusal(page, 'Refused')).toBeVisible();
      await noForms(page, spec.forms);
    },
  });
});

test('T-SET-019 · Roles, as finance', { tag: ['@bug'] }, async ({ tenant, as, apiAs }) => {
  const res = await apiAs('finance').put('/api/v1/identity/roles/sales/grants', { modules: [...SALES_FIXTURE_MODULES], actions: [], expectedGrantsVersion: await grantsVersion(tenant.id, 'sales') });
  expect(res.status, res.text).toBe(403);
  const page = await as('finance');
  await page.goto('/settings/roles');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const spec = DRAWN['roles'];
  if (spec === undefined) throw new Error('no roles page');
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      await spec.drawn(page);
      await expect(refusal(page, 'Refused')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(refusal(page, 'Refused')).toBeVisible();
      await noForms(page, spec.forms);
    },
  });
});

test('T-SET-028 · Activity log, as finance', { tag: ['@bug'] }, async ({ as, apiAs }) => {
  const res = await apiAs('finance').get('/api/v1/workflow/audit');
  const page = await as('finance');
  await page.goto('/settings/audit');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const spec = DRAWN['audit'];
  if (spec === undefined) throw new Error('no audit page');
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      expect(res.status, res.text).toBe(200);
      await spec.drawn(page);
      await expect(refusal(page, 'Refused')).toHaveCount(0);
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      await expect(refusal(page, 'Refused')).toBeVisible();
    },
  });
});

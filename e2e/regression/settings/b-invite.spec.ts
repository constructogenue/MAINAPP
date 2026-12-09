import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { email, uniqueName } from '../support/ids';
import {
  NAVAPATH,
  PATH,
  UNREACHABLE,
  alertIn,
  countActions,
  crashInstance,
  crashThenReset,
  doubleSubmit,
  expectAnswered,
  field,
  force,
  formBy,
  mineTenant,
  okIn,
  padTo,
  section,
  submitOf,
  userOf,
  tid,
} from './_helpers-b';

/** T-SET: Settings › People › Invite someone (`InviteForm`, `createInvite`). */

async function inviteForm(page: Page): Promise<Locator> {
  return formBy(section(page, 'Invite someone'), 'Create invitation link');
}

const invitations = (page: Page) => section(page, 'Outstanding invitations').locator('table.tbl tbody tr');

async function invitesFor(tenantId: string, address: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenantId, address]));
}

async function invitesNamed(tenantId: string, name: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM identity.invites WHERE tenant_id = $1 AND display_name = $2`, [tenantId, name]));
}

test('T-SET-153 · E1 invite: no email', async ({ tenant, as, testId }) => {
  const name = uniqueName('Kavya Menon', tid(testId));
  const page = await as('admin');
  await page.goto(PATH.people);
  const form = await inviteForm(page);
  await field(form, 'displayName').fill(name);
  const sent = countActions(page);
  await submitOf(form).click();
  // the browser blocks the empty `required` email
  expect(await field(form, 'email').evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  // proves a NEGATIVE: the blocked submit sends no request
  await page.waitForTimeout(500);
  expect(sent()).toBe(0);

  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('An email address is required.');
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  expect(await invitesNamed(tenant.id, name)).toBe(0);
  await page.reload();
  await expect(invitations(page).filter({ hasText: name })).toHaveCount(0);
});

test('T-SET-154 · E2 invite: a malformed email', { tag: ['@bug'] }, async ({ tenant, as }) => {
  const page = await as('admin');
  await page.goto(PATH.people);
  const form = await inviteForm(page);
  await field(form, 'email').fill('kavya.menon@');
  await field(form, 'displayName').fill('Kavya Menon');
  const sent = countActions(page);
  await submitOf(form).click();
  expect(await field(form, 'email').evaluate((el) => (el as HTMLInputElement).validity.typeMismatch)).toBe(true);
  // proves a NEGATIVE: the blocked submit sends no request
  await page.waitForTimeout(500);
  expect(sent()).toBe(0);

  await force(form);
  await submitOf(form).click();
  // `createInviteInput.email` is `z.email()`, which the contract checks before sending
  await crashInstance(page, form, {
    refusal: 'email',
    kept: async () => {
      expect(await field(form, 'email').inputValue()).toBe('kavya.menon@');
    },
    unchanged: async () => {
      expect(await invitesFor(tenant.id, 'kavya.menon@')).toBe(0);
    },
  });
});

// Plan deviation: `pool` → the worker's own tenant, so the reload finds the
// invitation on the first 50-row window of "Outstanding invitations", which the
// pool fills across runs (review rule 5).
test('T-SET-155 · E3 invite: the name at its limit', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const a120 = email('kavya.menon', `${tid(testId)}a`, NAVAPATH);
  const a121 = email('kavya.menon', `${tid(testId)}b`, NAVAPATH);
  const n120 = padTo('Kavya Menon ', 120, 'a');
  const n121 = padTo('Kavya Menon ', 121, 'a');
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.people);
  let form = await inviteForm(page);
  await field(form, 'email').fill(a120);
  await field(form, 'displayName').fill(n120);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(okIn(form)).toContainText(`staff invitation for ${a120}, valid until `);
  const row = await db.one(`SELECT display_name, kind FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [mine.id, a120]);
  expect(row['display_name']).toBe(n120);
  await page.reload();
  await expect(invitations(page).filter({ hasText: a120 })).toHaveCount(1);

  // 121 is past `createInviteInput.displayName` max 120
  form = await inviteForm(page);
  await field(form, 'email').fill(a121);
  await field(form, 'displayName').fill(n121);
  await submitOf(form).click();
  await crashInstance(page, form, {
    refusal: 'name',
    kept: async () => {
      expect(await field(form, 'displayName').inputValue()).toBe(n121);
    },
    unchanged: async () => {
      expect(await invitesFor(mine.id, a121)).toBe(0);
    },
  });
});

test('T-SET-157 · E5 invite: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.people);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create invitation link' })).toHaveCount(0);
  await expect(page.locator('form')).toHaveCount(0);
});

// Plan deviation: `pool` → the worker's own tenant, for the reason T-SET-155 gives.
test('T-SET-158 · E7 invite: a double click mints once', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const address = email('rohan.iyer', tid(testId), NAVAPATH);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.people);
  const form = await inviteForm(page);
  await field(form, 'email').fill(address);
  await field(form, 'displayName').fill('Rohan Iyer');
  const sent = await doubleSubmit(page, form, PATH.people, 'Creating…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toContainText(`staff invitation for ${address}, valid until `);
  await expect(okIn(form)).toContainText('Copy this link now — it is not retrievable afterwards: http://localhost:3000/?invite=');
  expect(sent()).toBe(1);
  expect(await invitesFor(mine.id, address)).toBe(1);
  await page.reload();
  await expect(invitations(page).filter({ hasText: address })).toHaveCount(1);
});

test('T-SET-159 · E8 invite: a refusal wipes what was typed', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const address = email('kavya.menon', tid(testId), NAVAPATH);
  const n400 = padTo('Kavya Menon ', 400, 'a');
  const page = await as('admin');
  await page.goto(PATH.people);
  const form = await inviteForm(page);
  await field(form, 'email').fill(address);
  await field(form, 'displayName').fill(n400);
  await field(form, 'kind').selectOption('vendor');
  await submitOf(form).click();
  // the plan's trigger, a 400-character name, is past `createInviteInput.displayName` max 120: root cause 3
  await crashThenReset(page, form, {
    refusal: 'name',
    unchanged: async () => {
      expect(await invitesFor(tenant.id, address)).toBe(0);
    },
    read: async () => ({
      email: await field(form, 'email').inputValue(),
      displayName: await field(form, 'displayName').inputValue(),
      kind: await field(form, 'kind').inputValue(),
    }),
    reset: { email: '', displayName: '', kind: 'staff' },
    typed: { email: address, displayName: n400, kind: 'vendor' },
  });
});

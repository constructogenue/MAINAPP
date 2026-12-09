import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { uniqueName } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import {
  STANDARD_TYPED,
  drawer,
  field,
  fillLead,
  open,
  openNewLead,
  rowOf,
} from '../crm/_helpers-a';
import {
  devanagari,
  dmy,
  expectDrawnAsText,
  expectNotThrottled,
  expectVerbatim,
  long205,
  markup,
  pressAndSee,
  waitAndSee,
  expectRefusedNaming,
  typeDate,
  userOf,
  type Seen,
  type Tenant,
  type TextSurface,
} from './_helpers-b2';

/**
 * T-NFR-241, -242 and -269 to -271: the New lead drawer's Expected close and Client (`crm/forms.tsx`, `NewLeadForm`), as
 * `director`.
 *
 * - **Client name, 205 characters.** The contract holds a client name to 200, and the web client throws on a longer one
 *   before it sends it (`packages/contracts/src/api/client.ts:152`): the page is replaced by Next's error page, as
 *   T-CRM-060 pins it (CF-PRJ-12). The plan's `pass` for this row is that row's fixed branch.
 * - **Wipe.** A refused drawer resets every field (CF-CRM-09).
 */

const ADD = 'Add to pipeline';
const { expectedClose: _standardClose, ...WITHOUT_CLOSE } = STANDARD_TYPED;

async function leadsNamed(tenant: Tenant, clientName: string): Promise<Array<{ closes: string | null }>> {
  const rows = await db.many(`SELECT expected_close::text AS closes FROM projects.leads WHERE tenant_id = $1 AND client_name = $2 ORDER BY created_at`, [
    tenant.id,
    clientName,
  ]);
  return rows.map((r) => ({ closes: r['closes'] === null ? null : String(r['closes']) }));
}

/** Open the drawer on a fresh `/crm`, fill the standard lead under `clientName`, and optionally type the close date as keystrokes. */
async function fillDrawer(page: Page, clientName: string, close?: string): Promise<Locator> {
  await open(page, '/crm');
  const d = await openNewLead(page);
  await fillLead(d, { clientName, ...WITHOUT_CLOSE });
  if (close !== undefined) await typeDate(field(d, 'expectedClose'), dmy(close));
  return d;
}

/** Fill the drawer and press Add, waiting for the server action's answer. */
async function addLead(page: Page, clientName: string, close?: string): Promise<{ d: Locator; seen: Seen }> {
  const d = await fillDrawer(page, clientName, close);
  const seen = await pressAndSee(page, d, d.getByRole('button', { name: ADD }));
  return { d, seen };
}

async function search(page: Page, term: string): Promise<void> {
  const box = page.locator('main form.lv-q input[type="search"][name="q"]');
  await box.fill(term);
  await box.press('Enter');
  await expect(page).toHaveURL((u) => u.searchParams.get('q') === term);
}

function client(tenant: Tenant, page: Page): TextSurface {
  return {
    async attempt(typed) {
      const { d, seen } = await addLead(page, typed);
      const input = field(d, 'clientName');
      return {
        seen,
        stored: (await leadsNamed(tenant, typed)).length === 0 ? null : typed,
        kept: seen.crashed || (await input.count()) === 0 ? null : await input.inputValue(),
      };
    },
    async shown(typed) {
      await open(page, '/crm');
      await search(page, typed);
      return rowOf(page, typed).getByRole('link', { name: typed, exact: true });
    },
    async found(term, typed) {
      await open(page, '/crm');
      await search(page, term);
      // the list streams in after the address changes: wait for the row rather than count at once
      await expect(rowOf(page, typed), `searching "${term}" lists the lead`).toHaveCount(1);
      return true;
    },
  };
}

test('T-NFR-241 · Lead › Expected close: past', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const name = uniqueName('Purvanchal Logistics Private Limited', testId);
  const d = await fillDrawer(page, name, '2020-01-01');
  // no wait for a server action: a question asked in the browser makes no request, and its notice is the answer
  await d.getByRole('button', { name: ADD }).click();
  const seen = await waitAndSee(page, d);
  await expectNotThrottled(page);
  await bug('D-13', {
    symptom: async () => {
      expect(seen.crashed).toBe(false);
      expect(seen.success).toBe(`${name} added to the pipeline.`);
      expect(await leadsNamed(tenant, name)).toEqual([{ closes: '2020-01-01' }]);
    },
    fixed: async () => {
      // D-13 allows either: refused, or questioned (a warning the person confirms), from the browser before any request or
      // from the server in its answer. Either way nothing is stored as typed without a word. A contract-side refusal is
      // thrown by the web client before it sends: CF-PRJ-12.
      if (seen.crashed) expect(isOpen('CF-PRJ-12'), 'a crash is CF-PRJ-12 alone').toBe(true);
      else if (seen.refusal !== null) expectRefusedNaming(seen, /close/i);
      else {
        const said = (await d.locator('.notice').allTextContents()).join(' ');
        expect(said, 'the close date is questioned').toMatch(/close/i);
        expect(seen.success, 'and not added').toBeNull();
      }
      expect(await leadsNamed(tenant, name)).toEqual([]);
    },
  });
});

test('T-NFR-242 · Lead › Expected close: leap day', async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const ok = uniqueName('Purvanchal Logistics Private Limited', `${testId}a`);
  const first = await addLead(page, ok, '2028-02-29');
  await expectNotThrottled(page);
  expect(first.seen.refusal).toBeNull();
  expect(first.seen.success).toBe(`${ok} added to the pipeline.`);
  expect(await leadsNamed(tenant, ok)).toEqual([{ closes: '2028-02-29' }]);
  // 29/02/2027 is not a day: the date input cannot hold it, so the browser stops the submit before any request
  const bad = uniqueName('Purvanchal Logistics Private Limited', `${testId}b`);
  await open(page, '/crm');
  const d = await openNewLead(page);
  await fillLead(d, { clientName: bad, ...WITHOUT_CLOSE });
  const close = field(d, 'expectedClose');
  await close.focus();
  await close.pressSequentially('29022027');
  expect(await close.inputValue(), 'the picker holds no value for a day that does not exist').toBe('');
  expect(await close.evaluate((el) => (el as HTMLInputElement).validity.badInput), 'and says why').toBe(true);
  expect(await close.evaluate((el) => el.matches(':invalid')), 'so the field is :invalid and the browser blocks the submit').toBe(true);
  let posts = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.headers()['next-action'] !== undefined) posts += 1;
  });
  await d.getByRole('button', { name: ADD }).click();
  expect(posts, 'no request was sent').toBe(0);
  expect(await leadsNamed(tenant, bad)).toEqual([]);
  await expect(drawer(page)).toBeVisible();
});

test('T-NFR-269 · New lead › Client: Devanagari and emoji', async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await expectVerbatim(client(tenant, page), devanagari(testId));
  await expectNotThrottled(page);
});

test('T-NFR-270 · New lead › Client: apostrophes, ampersand, quotes', async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await expectDrawnAsText(client(tenant, page), markup(testId));
  await expectNotThrottled(page);
});

test('T-NFR-271 · New lead › Client: 205 characters', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const typed = long205(testId);
  expect(typed).toHaveLength(205);
  const a = await client(tenant, page).attempt(typed);
  await expectNotThrottled(page);
  expect(a.stored, 'a 205-character client is never stored (the contract holds 200)').toBeNull();
  await bug('CF-PRJ-12', {
    symptom: async () => {
      expect(a.seen.crashed, "the page is replaced by Next's error page").toBe(true);
    },
    fixed: async () => {
      expectRefusedNaming(a.seen, /Client/);
      if (!isOpen('CF-CRM-09')) expect(a.kept).toBe(typed);
      else expect(a.kept).toBe('');
    },
  });
});

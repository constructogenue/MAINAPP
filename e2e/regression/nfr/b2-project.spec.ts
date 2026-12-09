import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { uniqueCode } from '../support/ids';
import { db } from '../support/db';
import {
  field,
  listRow,
  newProjectForm,
  open,
  search,
} from '../projects/_helpers';
import { formHydrated } from '../support/hydration';
import {
  devanagari,
  expectDrawnAsText,
  expectNotThrottled,
  expectRefusedNaming,
  expectVerbatim,
  long205,
  markup,
  pressAndSee,
  type Tenant,
  type TextSurface,
} from './_helpers-b2';

/**
 * T-NFR-272 to -274: New project › Project name (`projects/form.tsx`, `createProject`), as `director`.
 *
 * - **Name, 205 characters.** The contract holds a project name to 200 (`packages/contracts/src/api/projects.ts:30`) and the
 *   web client throws on a longer one before it sends it (`client.ts:152`): Next's error page replaces the page
 *   (CF-PRJ-12, the projects twin). The plan's `pass` for this row is that bug's fixed branch.
 * - **Wipe.** A refused form resets (CF-PRJ-13).
 */

async function openForm(page: Page): Promise<Locator> {
  await open(page, '/projects?new=1#new-project');
  const form = newProjectForm(page);
  await formHydrated(field(form, 'code'));
  return form;
}

function name(tenant: Tenant, page: Page, testId: string): TextSurface {
  const code = uniqueCode('NFR', testId, 24);
  return {
    async attempt(typed) {
      const form = await openForm(page);
      await field(form, 'code').fill(code);
      await field(form, 'name').fill(typed);
      await field(form, 'clientName').fill('Akashdeep Realty LLP');
      const seen = await pressAndSee(page, form, form.getByRole('button', { name: 'Create project' }));
      const row = await db.maybe(`SELECT name FROM projects.projects WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]);
      const input = field(form, 'name');
      return { seen, stored: row === undefined ? null : String(row['name']), kept: seen.crashed || (await input.count()) === 0 ? null : await input.inputValue() };
    },
    async shown() {
      await open(page, '/projects');
      await search(page, code);
      return listRow(page, code).locator('td').filter({ hasText: testId });
    },
    async found(term) {
      await open(page, '/projects');
      await search(page, term);
      await expect(listRow(page, code), `searching "${term}" lists the project`).toHaveCount(1);
      return true;
    },
  };
}

test('T-NFR-272 · New project › Name: Devanagari and emoji', async ({ as, tenant, testId }) => {
  const page = await as('director');
  await expectVerbatim(name(tenant, page, testId), devanagari(testId));
  await expectNotThrottled(page);
});

test('T-NFR-273 · New project › Name: apostrophes, ampersand, quotes', async ({ as, tenant, testId }) => {
  const page = await as('director');
  await expectDrawnAsText(name(tenant, page, testId), markup(testId));
  await expectNotThrottled(page);
});

test('T-NFR-274 · New project › Name: 205 characters', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const page = await as('director');
  const typed = long205(testId);
  expect(typed).toHaveLength(205);
  const a = await name(tenant, page, testId).attempt(typed);
  await expectNotThrottled(page);
  expect(a.stored, 'a 205-character name is never stored (the contract holds 200)').toBeNull();
  await bug('CF-PRJ-12', {
    symptom: async () => {
      expect(a.seen.crashed, "the page is replaced by Next's error page").toBe(true);
    },
    fixed: async () => {
      expectRefusedNaming(a.seen, /name/i);
      // a refused form resets while CF-PRJ-13 is open
      expect(a.kept).toBe(isOpen('CF-PRJ-13') ? '' : typed);
    },
  });
});

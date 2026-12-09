import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { addForm, fillLine, lineRow, makeProject, openAdd, boqPath, open } from '../boq/_helpers';
import {
  devanagari,
  expectDrawnAsText,
  expectNotThrottled,
  expectVerbatim,
  long205,
  markup,
  pressAndSee,
  type Tenant,
  type TextSurface,
} from './_helpers-b2';

/**
 * T-NFR-275 to -277: BOQ › Add a line › Description (`boq/forms.tsx`, `addBoqLine`), as `director`.
 *
 * - **Search.** A project's BOQ has no search box, so "found again by searching" is read as the line being drawn in the
 *   lines table after a reload.
 * - **205 characters.** The description holds 500 (`packages/contracts/src/api/projects.ts:130`), so 205 is stored whole.
 */

function description(tenant: Tenant, page: Page, projectId: string): TextSurface {
  return {
    async attempt(typed) {
      const form = await openAdd(page, projectId);
      await fillLine(form, { section: 'Ceilings', itemNo: '1', uom: 'sqft', description: typed, quantity: '10', rate: '145.50' });
      const written = (): ReturnType<typeof db.maybe> => db.maybe(`SELECT description FROM projects.boq_items WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, projectId]);
      // the success notice goes with the form when the page re-draws (CF-RG-23), so the row is the sign that the write is done
      const seen = await pressAndSee(page, addForm(page), addForm(page).getByRole('button', { name: 'Add line' }), async () => (await written()) !== undefined);
      const row = await written();
      const input = addForm(page).locator('[name="description"]');
      return { seen, stored: row === undefined ? null : String(row['description']), kept: seen.crashed || (await input.count()) === 0 ? null : await input.inputValue() };
    },
    async shown(typed) {
      await open(page, boqPath(projectId));
      return lineRow(page, typed).locator('a.row-id');
    },
  };
}

test('T-NFR-275 · BOQ › Description: Devanagari and emoji', async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('director');
  await expectVerbatim(description(tenant, page, p.id), devanagari(testId));
  await expectNotThrottled(page);
});

test('T-NFR-276 · BOQ › Description: apostrophes, ampersand, quotes', async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('director');
  await expectDrawnAsText(description(tenant, page, p.id), markup(testId));
  await expectNotThrottled(page);
});

test('T-NFR-277 · BOQ › Description: 205 characters', async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('director');
  const typed = long205(testId);
  expect(typed).toHaveLength(205);
  const a = await description(tenant, page, p.id).attempt(typed);
  await expectNotThrottled(page);
  expect(a.seen.crashed, 'never a crash page').toBe(false);
  expect(a.seen.refusal).toBeNull();
  expect(a.stored, 'stored whole').toBe(typed);
  expect(await (await description(tenant, page, p.id).shown(typed)).first().textContent()).toBe(typed);
});

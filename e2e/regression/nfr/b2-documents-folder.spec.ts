import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { PROVISION, VAULT, choose, docTenant, docsNamed, makeProject, openUpload, pdf, searchFor, uploadForm, userOf, rowOf } from '../documents/_helpers';
import { RUN } from '../support/env';
import {
  DEVANAGARI,
  MARKUP,
  expectDrawnAsText,
  expectNotThrottled,
  expectRefusedNaming,
  expectVerbatim,
  long205,
  pressAndSee,
  type Tenant,
  type TextSurface,
} from './_helpers-b2';

/**
 * T-NFR-287 to -289: the vault's Upload form, "Attached to" (the plan's Folder: a document's folder is its `entity_type`,
 * `workflow.documents.entity_type`), as `site`.
 *
 * - **Role.** Uploading needs `upload_document`, which neither `admin` nor `director` holds (`authz.ts` DEFAULT_ROLES), and
 *   the vault reads the `projects` module for its project filter (`documents/vault.tsx:66`), which `accountant` lacks.
 *   `site` holds the action and the module, so the rows run as `site`.
 * - **CF-MNY-09.** "Attached to" is free text and so is "Entity id": any text registers a file against nothing, and the text
 *   becomes a folder. That is what these rows type into, so the plan's "stored verbatim" is that bug's symptom, and its fixed
 *   branch is a refusal (or the text corrected to a real record), never a row against the raw text. Setup uses a project that
 *   exists for the Entity id (rule 26).
 * - **Tenant.** A tenant of the worker's own: the vault's folder tiles are the whole tenant's.
 * - **Search.** "Found again" is the vault's search for the run-stamped folder text, which lists the file.
 * - **Stamp.** The register holds 60 characters, so the folder text is the plan's text with the last eight characters of the run id
 *   (the pooled stamp of the other text rows would not fit); the folder tile and the file's row are told from earlier runs by it.
 * - **Picker.** Once CF-MNY-09 is fixed "Attached to" is no longer free text (T-DOC-012/-013 infer a select), so the fixed branch
 *   of each row asserts the typed text is not among the picker's options, or, if it is still text, that it is refused.
 */

// the accountant: the firm's vault offers Upload to a login that sees every project, and holds `upload_document` (ADR-0018)
const tenantOf = docTenant('b2-folder', ['admin', 'site', 'accountant']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

function folder(tenant: Tenant, page: Page, testId: string): TextSurface {
  let n = 0;
  const names: string[] = [];
  return {
    async attempt(typed) {
      n += 1;
      const fileName = `Folder ${testId} ${String(n)}.pdf`;
      names.push(fileName);
      const prj = await makeProject(tenant, `${testId}${String(n)}`);
      await openUpload(page, VAULT);
      const form = uploadForm(page);
      await form.getByLabel('Attached to').fill(typed);
      await form.getByLabel('Entity id').fill(prj.id);
      await choose(page, fileName, pdf(30_000, `${testId}${String(n)}`));
      const seen = await pressAndSee(page, form, form.getByRole('button', { name: 'Upload', exact: true }), async () => (await docsNamed(tenant, fileName)).length > 0);
      const stored = (await docsNamed(tenant, fileName))[0];
      const input = form.getByLabel('Attached to');
      return { seen, stored: stored?.entityType ?? null, kept: seen.crashed || (await input.count()) === 0 ? null : await input.inputValue() };
    },
    async shown(typed) {
      await page.goto(VAULT);
      // the row's detail line is "<type> · <size> · <what it is attached to>" with a human size (O-12: it was "N bytes · …"):
      // the files here are PDFs, so the line is the one that starts with the type
      return rowOf(page, names[n - 1] ?? '').locator('small').filter({ hasText: 'application/pdf · ' });
    },
    async found(term) {
      await page.goto(VAULT);
      await searchFor(page, term);
      await expect(rowOf(page, names[n - 1] ?? ''), `searching "${term}" lists the file`).toHaveCount(1);
      return true;
    },
  };
}

/**
 * The options of the "Attached to" control when it is a picker, or null while it is free text. A login offered no record it can
 * pick (here the accountant, who lists no projects, orders or vendors) is offered no form, only the sentence: no options, so
 * nothing typed can be chosen either (CF-MNY-09).
 */
async function pickerOptions(page: Page): Promise<string[] | null> {
  await page.goto(`${VAULT}?new=1`);
  const none = page.locator('#register').getByText('There is no project, order or vendor to attach a file to yet.', { exact: true });
  await expect(uploadForm(page).or(none)).toBeVisible();
  if ((await none.count()) > 0) return [];
  await openUpload(page, VAULT);
  const attached = uploadForm(page).getByLabel('Attached to');
  if ((await attached.evaluate((el) => el.tagName)) !== 'SELECT') return null;
  return attached.locator('option').allTextContents();
}

async function fixedFolder(page: Page, s: TextSurface, typed: string): Promise<void> {
  const options = await pickerOptions(page);
  if (options !== null) {
    // a picker offers only real records: the text cannot be typed, so no row can be made against it
    expect(options).not.toContain(typed);
    return;
  }
  // still text: refused, or corrected to the project; never a row against the raw text
  const a = await s.attempt(typed);
  if (a.seen.crashed) expect(isOpen('CF-PRJ-12'), 'a crash is CF-PRJ-12 alone').toBe(true);
  else expect(a.seen.refusal, 'the folder is refused').not.toBeNull();
  expect(a.stored === null || a.stored !== typed).toBe(true);
}

test('T-NFR-287 · Documents › Folder: Devanagari and emoji', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'accountant'));
  const s = folder(tenant, page, testId);
  await bug('CF-MNY-09', {
    symptom: async () => expectVerbatim(s, `${DEVANAGARI} ${RUN.slice(-8)}`),
    fixed: async () => fixedFolder(page, s, `${DEVANAGARI} ${RUN.slice(-8)}`),
  });
  await expectNotThrottled(page);
});

test('T-NFR-288 · Documents › Folder: apostrophes, ampersand, quotes', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'accountant'));
  const s = folder(tenant, page, testId);
  await bug('CF-MNY-09', {
    symptom: async () => expectDrawnAsText(s, `${MARKUP} ${RUN.slice(-8)}`),
    fixed: async () => fixedFolder(page, s, `${MARKUP} ${RUN.slice(-8)}`),
  });
  await expectNotThrottled(page);
});

test('T-NFR-289 · Documents › Folder: 205 characters', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'accountant'));
  const typed = long205(testId);
  expect(typed).toHaveLength(205);
  const options = await pickerOptions(page);
  if (options !== null) {
    // CF-MNY-09 is fixed: a picker cannot take 205 characters at all
    expect(options.every((o) => o.length < 205)).toBe(true);
    return;
  }
  const a = await folder(tenant, page, testId).attempt(typed);
  await expectNotThrottled(page);
  expect(a.stored, 'a 205-character folder is never stored (the register holds 60)').toBeNull();
  // `registerDocumentInput.entityType` holds 60 characters (`workflow.ts:228`) and the web client throws on a longer one
  // before it sends it (`client.ts:152`): Next's error page replaces the page (CF-PRJ-12)
  await bug('CF-PRJ-12', {
    symptom: async () => {
      expect(a.seen.crashed, "Next's error page").toBe(true);
    },
    fixed: async () => {
      expectRefusedNaming(a.seen, /attached to|folder/i);
    },
  });
});

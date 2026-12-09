import { expect, type Locator, type Page } from '@playwright/test';
import { bug, isOpen } from '../support/known-bugs';
import { RUN } from '../support/env';
import { ERROR_PAGE, asApi, expectNotThrottled, testAddress, userOf } from '../orders/_helpers';
import type { Tenant } from '../support/tenants';
import { SAYS_HOW_TO_TYPE, readAsFigure } from '../support/typed-figures';

/**
 * Module-local helpers for T-NFR, part b2: T-NFR-186 to -289, the second half of "Data-entry formats" (project `ui`):
 * how each form takes money, quantities, rates, dates, identifiers and text.
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenant.** A row runs in the module's pooled tenant (`tenantFor`, the `tenant` fixture) unless its header says otherwise.
 *   Rows in a tenant of the worker's own, each for the reason in its file: `b2-new-order` and `b2-rate-contracts` (the form's
 *   vendor list is the first 200 vendors), `b2-tasks` and `b2-documents-folder` (capped lists), `b2-ids` company rows (another
 *   part's money world reads the pooled company profile), `b2-vendor-portal-bill` (the vendor-portal module's worker tenant),
 *   and `b2-money-dates` (a money world; T-NFR-232, -234, -235 and -236 break the numbering and take one each). A test
 *   names what it writes (`uniqueName`), and every database read filters on the tenant and that record.
 * - **Roles (brief item 27).** Only a role-refusal test uses a limited role, and none here is one. Every row therefore runs
 *   as `director` (all modules; `approve_payment`) or `admin` (`manage_settings`: approval steps and company), except where no
 *   such login holds the action the route needs, each said in its file: new order (`create_po`: `manager`), the documents
 *   folder (`upload_document`: `site`). Setup steps use the role the plan allows for them.
 * - **One submit per value.** Each typed value is submitted through the form on a page load of its own, as a person
 *   would, and the row it wrote is read back from the database before the next value is typed.
 * - **Rate-limit address.** Direct API calls made here go through `asApi`, which files them under the running test's own
 *   browser address and server key (`orders/_helpers.ts`), and T-NFR-186 asserts that bucket is charged (`expectOwnBucket`).
 *   The builders of other modules' helpers that call `api(...)` themselves carry no address and cannot be changed from here:
 *   `money/_helpers.ts` (`buildWorld`, `fxBill`, `payBillApi`, `raiseInvoiceApi`, which `b2-money-dates` uses), `support/tenants.ts`
 *   (`provisionTenant`, `portalLogin`) and `vendor-portal/_helpers.ts`'s `vendorSide`. That is a request for `support/`: an
 *   address and key on `api()`. Browser sessions carry no per-test address either.
 * - **"Shown back".** The plan's "shown back ₹1,00,000.00" is read from the cell the screen draws the stored value in,
 *   after a reload.
 */

export { asApi, expectNotThrottled, testAddress, userOf };
export type { Tenant };

/** What a form answered, read straight after the server action returned. */
export interface Seen {
  /** The refusal notice's text, or null when none is drawn. */
  readonly refusal: string | null;
  /** The success notice's text, or null when none is drawn. */
  readonly success: string | null;
  /** The labels of the fields marked invalid, in page order. */
  readonly marked: readonly string[];
  /** The page was replaced by Next's own error page (an uncaught server error). */
  readonly crashed: boolean;
  /** The form is gone from the page (a success that re-draws the list, or a crash). */
  readonly formGone: boolean;
}

/** A refusal notice: a `Form`'s title, or the order form's own `.notice.refused`. */
export const REFUSAL = '.notice.bad strong.t, .notice.refused p';
/** A success notice (never the refusal). */
export const SUCCESS = '.notice:not(.bad):not(.refused) p';

const crashHeading = (page: Page): Locator => page.getByRole('heading', { level: 1, name: ERROR_PAGE });

/**
 * Press a form's button and read what came back. The wait is for the server action's answer, then for the page to
 * show one of its three outcomes (a notice in the form, the form gone, the error page).
 */
export async function pressAndSee(page: Page, form: Locator, button: Locator, until?: () => Promise<boolean>): Promise<Seen> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await button.click();
  await answered;
  return waitAndSee(page, form, until);
}

/** Wait for a form's outcome (as `pressAndSee` does, without waiting for a server action) and read it. */
export async function waitAndSee(page: Page, form: Locator, until?: () => Promise<boolean>): Promise<Seen> {
  await expect
    .poll(async () => (await crashHeading(page).count()) + (await form.locator('.notice').count()) + ((await form.count()) === 0 ? 1 : 0) + (until !== undefined && (await until()) ? 1 : 0), {
      message: 'the form shows an answer, goes away, the row it acts on moves on, or the page crashes',
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
  const crashed = (await crashHeading(page).count()) > 0;
  // a success that re-draws the page can take the form away for a moment: give it a few seconds to come back
  if (!crashed && (await form.count()) === 0) await form.waitFor({ state: 'attached', timeout: 5_000 }).catch(() => undefined);
  const formGone = (await form.count()) === 0;
  if (crashed || formGone || (await form.locator('.notice').count()) === 0) return { refusal: null, success: null, marked: [], crashed, formGone };
  const refusal = form.locator(REFUSAL);
  const success = form.locator(SUCCESS);
  const marked = await form.locator('.field.invalid label').allTextContents();
  return {
    refusal: (await refusal.count()) === 0 ? null : ((await refusal.first().textContent()) ?? '').trim(),
    success: (await success.count()) === 0 ? null : ((await success.first().textContent()) ?? '').trim(),
    marked,
    crashed,
    formGone,
  };
}

// ------------------------------------------------------------- the groups --

/** One value, typed once: what the screen answered and the figure the database holds for it. */
export interface Attempt {
  readonly typed: string;
  readonly seen: Seen;
  /** The stored figure this submit wrote (paise or micros, as the column holds it), or null when it wrote none. */
  readonly stored: string | null;
  /** What the typed field holds now, or null when the field is no longer on the page. */
  readonly kept: string | null;
  /** What the field held before it was typed in, when the form's default depends on state. */
  readonly before?: string;
}

/** A money or quantity field a group of rows is asserted over. */
export interface Surface {
  /** The refusal's field prefix as the screen words it: `Amount`, `Line 1 rate`, `Claim`, or the field's own label. */
  readonly label: string;
  /**
   * Where the parser is called without the field's label (D-16), the key it prints instead (`contracted rate`, `quantity`):
   * that wording is D-16's Actual, so it is asserted inside `bug('D-16')`, and `label` once D-16 is fixed.
   */
  readonly d16Label?: string;
  /** Enter `typed` once, on a page load of its own. `n` is the 1-based submit within the test. */
  attempt(typed: string, n: number): Promise<Attempt>;
  /** After a reload, the text the screen draws attempt `n`'s stored figure as. */
  shown(n: number): Promise<string>;
  /** What the form said on success, as the screen draws it, or null where the message unmounts with the form (CF-RG-23). */
  readonly success: string | RegExp | null;
}

/** The prefix the refusal carries today: D-16's key while it is open, the label otherwise. */
const prefixOf = (s: Surface): string => (s.d16Label !== undefined && isOpen('D-16') ? s.d16Label : s.label);

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const GROUPING = [
  ['1,00,000', '10000000', '₹1,00,000.00'],
  ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
  [' 1000 ', '100000', '₹1,000.00'],
] as const;

export const QUANTITIES = [
  ['1,000', '1000000000', '1,000'],
  [' 12.5 ', '12500000', '12.5'],
  ['0.125', '125000', '0.125'],
] as const;

/** The plan's "Indian grouping and ₹ accepted" and "accepted forms" rows. */
export async function expectAccepted(s: Surface, cases: ReadonlyArray<readonly [string, string, string]>): Promise<void> {
  let n = 0;
  for (const [typed, stored, shown] of cases) {
    n += 1;
    const a = await s.attempt(typed, n);
    expect(a.seen.crashed, `"${typed}": the page did not crash`).toBe(false);
    expect(a.seen.refusal, `"${typed}": nothing was refused`).toBeNull();
    if (typeof s.success === 'string') expect(a.seen.success, `"${typed}": the form's answer`).toBe(s.success);
    else if (s.success instanceof RegExp) expect(a.seen.success, `"${typed}": the form's answer`).toMatch(s.success);
    expect(a.stored, `"${typed}" is stored exactly`).toBe(stored);
    expect(await s.shown(n), `"${typed}" is shown back after a reload`).toBe(shown);
  }
}

/** D-01's fix is either of the log's two: the comma refused in words, or read as a point. */
export function expectNamesThePoint(refusal: string | null, field: RegExp): void {
  expect(refusal, 'the comma is refused in words').not.toBeNull();
  // the field is named and the point is mentioned; the order and the prefix are the fix's to choose
  expect(refusal ?? '').toMatch(field);
  expect(refusal ?? '').toMatch(/\bpoint\b/i);
}

/**
 * The plan's decimal-comma rows (D-01): the comma deleted, so the figure is ten or a hundred times what was meant. The fix
 * is either of the log's two: the comma refused in words (naming the field and the point), or read as a point. A form that
 * swallows the parser's reason (`swallowed`: the open ID that does it, and the sentence it draws instead) can only draw that.
 */
export async function expectDecimalComma(
  s: Surface,
  typed: string,
  wrongStored: string,
  rightStored: string,
  field: RegExp,
  swallowed?: { readonly id: string; readonly sentence: RegExp },
): Promise<void> {
  const a = await s.attempt(typed, 1);
  await bug('D-01', {
    symptom: async () => {
      expect(a.seen.crashed).toBe(false);
      expect(a.seen.refusal, 'nothing is refused').toBeNull();
      expect(a.stored, `"${typed}" is stored with the comma deleted`).toBe(wrongStored);
    },
    fixed: async () => {
      expect(a.seen.crashed).toBe(false);
      if (a.stored === null) {
        if (swallowed !== undefined && isOpen(swallowed.id)) expect(a.seen.refusal ?? '', `${swallowed.id} swallows the parser's reason`).toMatch(swallowed.sentence);
        else expectNamesThePoint(a.seen.refusal, field);
      } else {
        expect(a.seen.refusal).toBeNull();
        expect(a.stored, `"${typed}" is read as a point`).toBe(rightStored);
      }
    },
  });
}

/** D-04 fixed: the one answer its fix gives this form (`readAsFigure`): read as `stored`, or refused saying how to type it. */
export function expectReadOrSaid(a: Attempt, stored: string): void {
  if (readAsFigure(a.typed)) {
    expect(a.seen.refusal, `"${a.typed}" is read`).toBeNull();
    expect(a.stored, `"${a.typed}" is read as the plan says`).toBe(stored);
  } else {
    expect(a.stored, `"${a.typed}": nothing is stored`).toBeNull();
    expect(a.seen.refusal ?? '', `"${a.typed}": the refusal says how to type the figure`).toMatch(SAYS_HOW_TO_TYPE);
  }
}

/**
 * The plan's "lakh and /- forms" and "words and units" rows (D-04): not a number today; the fix accepts them or says what
 * is accepted. Where the parser is also called without the label (D-16) the wording of today's refusal belongs to both IDs,
 * and each decides its own part of it (rule 12).
 */
export async function expectUnitWords(s: Surface, cases: ReadonlyArray<readonly [string, string]>): Promise<void> {
  let n = 0;
  for (const [typed, stored] of cases) {
    n += 1;
    const a = await s.attempt(typed, n);
    await bug(s.d16Label === undefined ? ['D-04'] : ['D-04', 'D-16'], {
      symptom: async () => {
        expect(a.seen.crashed).toBe(false);
        const d16Open = s.d16Label === undefined || isOpen('D-16');
        if (isOpen('D-04') && d16Open) {
          expect(a.seen.refusal, `"${typed}" is refused`).toBe(`${prefixOf(s)}: "${typed}" is not a number`);
          expect(a.stored).toBeNull();
        } else if (isOpen('D-04')) {
          // D-16 is fixed and D-04 is not: refused, the field named by its label, nothing stored; the rest of the wording is the fix's
          expect(a.seen.refusal ?? '').toMatch(new RegExp(escapeRe(s.label), 'i'));
          expect(a.stored).toBeNull();
        } else {
          // D-04 is fixed and D-16 is not: the typed form is read, or the refusal says what is accepted
          expectReadOrSaid(a, stored);
        }
      },
      fixed: async () => {
        expect(a.seen.crashed).toBe(false);
        expectReadOrSaid(a, stored);
      },
    });
  }
}

/**
 * A refusal for too many decimals. The count "(N decimal places)" is a machine-picked suffix: D-16's Actual, so it is
 * asserted only while D-16 is open, and with it the key the parser prints where the label is missing (`key`). Once D-16 is
 * fixed the field is named by its label and "more precision" is said, in the fix's own words.
 */
export function expectPrecisionRefused(refusal: string | null, o: { label: string; key?: string; typed: string; places: number }): void {
  if (isOpen('D-16')) {
    expect(refusal).toBe(`${o.key ?? o.label}: "${o.typed}" has more precision than this field holds (${String(o.places)} decimal places)`);
  } else {
    expect(refusal ?? '').toMatch(new RegExp(escapeRe(o.label), 'i'));
    expect(refusal ?? '').toMatch(/more precision/i);
  }
}

/**
 * "1000.555" in a rupee field: refused naming the field, nothing stored. The two decimal places it holds are said in D-16's
 * wording (see `expectPrecisionRefused`).
 */
export async function expectThreeDecimals(s: Surface, places = 2): Promise<void> {
  const a = await s.attempt('1000.555', 1);
  expect(a.seen.crashed).toBe(false);
  expect(a.seen.success).toBeNull();
  expect(a.stored).toBeNull();
  expectPrecisionRefused(a.seen.refusal, { label: s.label, ...(s.d16Label === undefined ? {} : { key: s.d16Label }), typed: '1000.555', places });
}

/**
 * A negative amount or quantity: nothing stored, no success. While the contract admits the sign only a database CHECK
 * refuses it (CF-RG-56): the answer is a bare "Some of the submitted values are not valid." and a form never prints the
 * field paths a refusal carries (CF-PRJ-18). Once the contract refuses the sign, the web client throws on it before it
 * sends, and the page crashes while CF-PRJ-12 is open. Each ID decides its own part (rules 12, 24): the exact sentence while
 * CF-RG-56 and CF-PRJ-18 are open, only what every fix shares otherwise, and the field named once all are closed.
 */
export async function expectNegativeRefused(a: Attempt, field: RegExp, extra: readonly string[] = []): Promise<void> {
  expect(a.seen.success).toBeNull();
  expect(a.stored, 'nothing was stored').toBeNull();
  await bug(['CF-RG-56', 'CF-PRJ-18', ...extra], {
    symptom: async () => {
      if (isOpen('CF-RG-56')) {
        expect(a.seen.crashed, 'the CHECK refuses it, so the page does not crash').toBe(false);
        if (isOpen('CF-PRJ-18')) {
          expect(a.seen.refusal ?? '').toMatch(/^Some of the submitted values are not valid\. \(VALIDATION_FAILED, request [^)]+\)$/);
          expect(a.seen.marked, 'no field is marked').toEqual([]);
        } else {
          // the wording waits for the fix: what every fix shares is a refusal drawn with the code
          expect(a.seen.refusal ?? '').toMatch(/\(VALIDATION_FAILED, request [^)]+\)$/);
        }
      } else if (isOpen('CF-PRJ-12')) {
        // the contract refuses the sign, and the client throws before it sends (client.ts:152)
        expect(a.seen.crashed, "Next's error page").toBe(true);
      } else {
        expect(a.seen.crashed).toBe(false);
        expect(a.seen.refusal ?? '').toMatch(/\(VALIDATION_FAILED, request [^)]+\)$/);
      }
    },
    fixed: async () => {
      // a contract-side refusal is thrown by the client before it sends (nothing is stored either way)
      if (a.seen.crashed) expect(isOpen('CF-PRJ-12'), 'a crash is CF-PRJ-12 alone').toBe(true);
      else expect(`${a.seen.refusal ?? ''} ${a.seen.marked.join(' ')}`, 'the refusal names the field').toMatch(field);
    },
  });
}

/** After a refusal the typed value is kept (E8), or reset to the field's own default while a form-wipe bug is open. */
export function expectKept(a: Attempt, wipeIds: readonly string[], wipedTo?: string): void {
  // a page that crashed has no field left to read
  if (a.seen.crashed) return;
  if (wipeIds.some((id) => isOpen(id))) expect(a.kept, 'the refused form is reset to its default').toBe(wipedTo ?? a.before);
  else expect(a.kept, 'the typed value is kept').toBe(a.typed);
}

/**
 * The fix of a crash on a refused input (CF-PRJ-12 and its kin): the refusal is drawn, with nothing stored (the caller reads
 * the table). Its fix answers VALIDATION_FAILED, whose `details` a form does not print while `detailIds` (CF-PRJ-18) is open,
 * so only the refusal's shape and code are asserted then, and the field is named once they are closed.
 */
export function expectRefusedNaming(seen: Seen, field: RegExp, detailIds: readonly string[] = ['CF-PRJ-18']): void {
  expect(seen.crashed, 'the page does not crash').toBe(false);
  expect(seen.refusal, 'a refusal is drawn').not.toBeNull();
  // the contract's refusal names its field; only what the server refused can go unnamed, as long as `detailIds` is open
  const fromServer = /\([A-Z_]+, request [^)]+\)$/.test(seen.refusal ?? '');
  if (!(fromServer && detailIds.some((id) => isOpen(id)))) expect(`${seen.refusal ?? ''} ${seen.marked.join(' ')}`).toMatch(field);
}

// ------------------------------------------------------------------ dates --

/**
 * D-13's fix on a date that records something that already happened: a date in the future is refused, naming the field,
 * and nothing is stored (the caller reads the table). Each open ID decides its own part (rule 24): a contract-side rule is
 * thrown by the web client before it sends, so the page may crash while `crashId` is open; while a CF-PRJ-18 or CF-RG-80
 * style ID (`detailIds`) is open the form cannot print the field the API names, so only the refusal's exact shape (a message
 * and "(CODE, request …)") is asserted, and the field once they are all closed.
 */
export function expectDateRefused(seen: Seen, field: RegExp, crashId: string, detailIds: readonly string[] = ['CF-PRJ-18']): void {
  if (seen.crashed) {
    expect(isOpen(crashId), `a crash is ${crashId} alone`).toBe(true);
    return;
  }
  expect(seen.success, 'nothing was accepted').toBeNull();
  expect(seen.refusal, 'a refusal is drawn').not.toBeNull();
  // the contract's refusal names its field; only what the server refused can go unnamed, as long as `detailIds` is open
  const fromServer = /\([A-Z_]+, request [^)]+\)$/.test(seen.refusal ?? '');
  if (!(fromServer && detailIds.some((id) => isOpen(id)))) expect(`${seen.refusal ?? ''} ${seen.marked.join(' ')}`).toMatch(field);
}

/**
 * Type a date the way an en-IN person does: DD/MM/YYYY keystrokes into the date input's segments (the context's locale is
 * `en-IN`, so the day comes first). The value the input then holds is read back and compared with the ISO day the keystrokes
 * spell, so a picker that took them in another order fails here rather than writing a different day.
 */
export async function typeDate(input: Locator, dmy: string): Promise<void> {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(dmy);
  if (m === null) throw new Error(`typeDate wants DD/MM/YYYY, got ${dmy}`);
  await input.focus();
  await input.pressSequentially(`${m[1] ?? ''}${m[2] ?? ''}${m[3] ?? ''}`);
  await expect(input, `${dmy} typed as keystrokes`).toHaveValue(`${m[3] ?? ''}-${m[2] ?? ''}-${m[1] ?? ''}`);
}

/** An ISO day (`2026-09-26`) as the DD/MM/YYYY keystrokes for it. */
export function dmy(iso: string): string {
  const [y, mo, d] = iso.split('-');
  return `${d ?? ''}/${mo ?? ''}/${y ?? ''}`;
}

// ------------------------------------------------------------------- text --

export const DEVANAGARI = 'श्री गणेश इंटीरियर्स 🏗️';
export const MARKUP = "M/s. D'Souza & Sons \"Façade\" <b>x</b>";

/**
 * The pooled tenant keeps every earlier run's rows, and a plan value is the same text on every run, so a row is told from
 * the last run's by a stamp (test and run) after the plan's text. The whole stamped string is what is typed, stored and
 * compared, byte for byte.
 */
const stamp = (testId: string): string => `· ${testId} · ${RUN}`;
export const devanagari = (testId: string): string => `${DEVANAGARI} ${stamp(testId)}`;
export const markup = (testId: string): string => `${MARKUP} ${stamp(testId)}`;
/** Exactly 205 characters, plain ASCII (so a UTF-16 length and a code-point length agree), starting with the stamp. */
export function long205(testId: string): string {
  const head = `${stamp(testId)} `;
  return head.concat('Gypsum false ceiling, grid, '.repeat(8)).slice(0, 204).concat('.');
}

/** A text field a group of rows is asserted over. */
export interface TextSurface {
  /** Enter `typed` once, on a page load of its own. */
  attempt(typed: string): Promise<{ seen: Seen; stored: string | null; kept: string | null }>;
  /** After a reload, the element the screen draws the stored text in. */
  shown(typed: string): Promise<Locator>;
  /** After a reload, whether searching the screen for `term` finds the record `typed` was stored in; null where the screen has no search. */
  found?(term: string, typed: string): Promise<boolean>;
}

/** "Devanagari and emoji": stored byte for byte, shown, and found again by the first word. */
export async function expectVerbatim(s: TextSurface, typed: string): Promise<void> {
  const a = await s.attempt(typed);
  expect(a.seen.crashed, 'the page did not crash').toBe(false);
  expect(a.seen.refusal, 'nothing is refused').toBeNull();
  expect(a.stored === null ? null : Buffer.from(a.stored, 'utf8').toString('hex'), 'stored byte for byte').toBe(Buffer.from(typed, 'utf8').toString('hex'));
  await expect((await s.shown(typed)).first()).toContainText(typed);
  // the plan searches "श्री"; the pooled tenant holds every earlier run's rows with it, so the search is for the run-stamped name
  if (s.found !== undefined) expect(await s.found(typed, typed), 'found again by searching for it').toBe(true);
}

/** "Apostrophes, ampersand, quotes": stored verbatim and drawn as text, never as markup. */
export async function expectDrawnAsText(s: TextSurface, typed: string): Promise<void> {
  const a = await s.attempt(typed);
  expect(a.seen.crashed, 'the page did not crash').toBe(false);
  expect(a.seen.refusal, 'nothing is refused').toBeNull();
  expect(a.stored, 'stored byte for byte').toBe(typed);
  const cell = (await s.shown(typed)).first();
  await expect(cell).toContainText(typed);
  expect(await cell.locator('b').count(), 'no <b> element was made from the text').toBe(0);
  expect(await cell.innerHTML(), 'the markup is escaped').toContain('&lt;b&gt;x&lt;/b&gt;');
}

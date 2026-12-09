import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectStatus } from '../support/api';
import { uniqueCode, uniqueName } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import { asApi, userOf } from '../orders/_helpers';
import { SAYS_HOW_TO_TYPE, readAsFigure } from '../support/typed-figures';

/**
 * Module-local helpers for T-NFR, part b1: T-NFR-082 to -185, how each money and quantity form field takes what a person types
 * (Indian grouping, a decimal comma, lakh and `/-`, a negative, a third decimal, a seventh).
 *
 * One `Subject` is one field of one form. A row types each of its values once, on a fresh form and a fresh record, and the
 * group helpers below compare what the screen answered, what the database holds (scoped to that attempt's own record) and what the
 * screen prints after a reload with literal expectations. The `bug()` calls are separate per complaint, so that any one ID closing
 * leaves the others asserted as they are (brief rule 12).
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenants.** Rows run in the module's pooled tenant (`tenantFor`) and build a record of their own per attempt, except two
 *   groups. The money rows (T-NFR-122 to -141): a bill needs a vendor, an approved order, a portal login, the company profile and
 *   the statutory catalogue, which `money/_helpers.ts` builds in a tenant of its own (`ownWorld`), so those two files provision one
 *   each. The rate-analysis rows (T-NFR-097 to -111): Trade is a select once a tenant has a trade list, and the pooled tenant is
 *   written by other parts, so `b1-estimation.spec.ts` takes a tenant of its own where Trade is free text.
 * - **Roles (brief rule 27).** None of these rows is about a role refusal, so every page login is `director`: it holds every module
 *   and a superset of `admin`'s actions plus `approve_payment`, which raising an invoice and recording a receipt need
 *   (`services/host/src/api/money.ts:84`, `:302`). Setup that the module helpers do with their own roles (a vendor by `proc`, an
 *   order's approval by `finance`) is unchanged. The plan's roles (sales, designer, proc, site, accountant, manager, finance) are
 *   not used for the screens; the role refusals of these forms belong to their own modules' tests.
 * - **Rate-limit address.** Calls made here go through `asApi` (the running test's own browser address and the server key).
 *   `expectOwnBucket` is asserted once, in T-NFR-082. The money module's builders (`fxBill`, `raiseInvoiceApi`, `makeOrder`) and
 *   `portalLogin` call `api(...)` without an address and cannot be changed from here; they only make successful calls.
 * - **What "stored" is.** The column the plan names, read for the record the attempt would have written; `[]` when there is none.
 *   Where the plan's column does not exist it is the column that does: `client_briefs.budget` is `budget_min_paise` and
 *   `budget_max_paise` (Budget from, Budget to: both are run, one at a time, the other bound fixed); `room_selections.price` is
 *   `unit_price_paise`; `client_receipts.amount`; the recce "dimension" is run for all three of its fields (Built-up area, Carpet
 *   area, Clear height). An issue is stored negative (`quantity_micros` -1000000000 for 1,000), as T-INV-032 asserts.
 * - **What "shown" is.** The place the screen prints the saved value after a reload: the Leads list's Value, the lead's Value fact
 *   (Edit lead), the Projects list's Contract (handover, New project), the library's Material/Labour/Equipment cells, the stock
 *   row's balance (so an issue shows what is left of the 2,00,000 received first), the BOQ table's Quantity and Rate cells and
 *   the line's edit page for the Cost rate (the table has no cell for it), the Pay pane's facts, the invoice pane's facts, the
 *   Brief's Budget fact, the Agreement card, the Selections row's price cell, the variation card's amount, the Recce card.
 * - **A decimal comma.** The plan's fixed branch is "refused as ambiguous, naming the field"; D-01 also allows reading it as the
 *   amount meant. Both are accepted: the refusal names the field (and, on a quantity, the accepted form), or the value is saved and
 *   shown as the amount meant. On Acknowledge the bill's claim follows D-01: the comma-multiplied value while it is open, 2,500.50
 *   once it is closed, so that an accept-the-value fix is not refused by the add-up check; the refusal must not be that check's.
 * - **Negative amounts (CF-PRJ-18, CF-RG-56, CF-RG-49, CF-PRJ-12, CF-CRM-12, D-16 and a wipe ID).** The plan files every negative
 *   row under CF-PRJ-18. Today the answer differs by form, and each is pinned as it is: a generic 400 message with no field
 *   (CF-PRJ-18, and CF-RG-56 where only a CHECK refuses: both IDs gate it), the page crashing (CF-RG-49 on the money forms), the
 *   parser's own `quantity: a quantity must not be negative` (a quantity: D-16 names the field by its key). CF-RG-56's fix (a
 *   non-negative wire) makes the contract refuse the value in the browser, which crashes the form while CF-PRJ-12 is open
 *   (CF-CRM-12 on the handover), so those rows assert the crash exactly then. The typed value surviving a refusal is a separate
 *   `bug()` per form family: CF-CRM-09 (leads), CF-PRJ-13 (projects, BOQ, rates, design-build), CF-PO-12 (stock, money, site).
 *   Behind a crash the message and the typed value are not observable; once CF-RG-49 closes the refusal comes from the
 *   contract and its wording and wipe are not asserted either (not observed).
 * - **Precision.** The parser's own refusal is asserted exactly while D-16 is open (a quantity names its field by its key), and
 *   afterwards only that it names the field and the precision. The brief, commercials and selections actions swallow the parser's
 *   message, so a third decimal, like any unparsable amount, is answered with the form's one wording ("A budget has to be an
 *   amount in rupees."), which names neither the value nor the places: that is CF-RG-102, and the sentence is asserted only
 *   while it is open. The handover form crashes on it (CF-CRM-12).
 * - **T-NFR-185.** A selection's unit price is not signed, so the "Propose it" form refuses a negative (checked first). The
 *   signed price on the tab is an alternative's difference: the plan's -50,000 is typed there under "Costs more" (CF-RG-105: the
 *   minus reverses the direction and -5000000 is stored), and "Costs less" + 50,000 is checked as the way a saving is written.
 * - **Times.** Every attempt is a page load and a write, about 6 s measured. Rows differ in how many they make (up to six on
 *   one field); T-NFR-177 makes nine and sets its own timeout in its spec, with the measurement beside it.
 */

/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

/** CF-RG-102: a design-build amount form answers any unparsable amount with one wording (see `Subject.catchAll`). */
export const PARSER_REASON_LOST = 'CF-RG-102';

/** What one submit of one typed value did, read from the screen and from the database. */
export interface Outcome {
  readonly typed: string;
  /** `saved`: the form's success note (or the subject's own signal); `refused`: the form's alert; `crashed`: Next's error page. */
  readonly verdict: 'saved' | 'refused' | 'crashed';
  /** The refusal's title line, `''` when there was none. */
  readonly title: string;
  /** The refusal's second line ("Nothing was saved."), `''` when there was none. */
  readonly detail: string;
  /** The column's value for the record this attempt would have written, as text; `[]` when no row exists. */
  readonly stored: readonly string[];
  /** The amount field's value right after the answer; `''` after a crash. */
  readonly kept: string;
  /** The saved value as the screen prints it after a reload; `''` unless saved. */
  readonly shown: string;
}

/** One field of one form, driven by the test with one value at a time. */
export interface Subject {
  /** The refusal's prefix as it is drawn today. */
  readonly label: string;
  /** The label the screen prints for the field: what the refusal names once D-16 is fixed. */
  readonly screenLabel: string;
  /**
   * The form's one wording for any amount it cannot parse ("A unit price is an amount in rupees."), when the action swallows the parser's
   * own message: it can say neither which value nor why. Absent on a form that prints the parser's refusal.
   */
  readonly catchAll?: string;
  /** What the field holds again once a refused form has reset it: `''` on a create form, the stored value on an edit form. */
  readonly resetsTo: string;
  /** Submit `typed` once, on a fresh form, and report. `n` makes the attempt's record unique inside the test. */
  readonly attempt: (typed: string, n: number) => Promise<Outcome>;
}

/** What a form answered, waiting for it: the alert, the crash page, and as success the subject's own signal or else the form's success note. */
export async function settle(page: Page, scope: Locator, signal?: Locator): Promise<Pick<Outcome, 'verdict' | 'title' | 'detail'>> {
  const alert = scope.getByRole('alert');
  const crash = page.getByText(ERROR_PAGE);
  // a pane or drawer can carry notes of its own, so a subject that names its signal gets no other success
  // the success note is the neutral one: an info or warn note is standing advice, not an answer
  const any = alert.or(crash).or(signal ?? scope.locator('.notice[role="note"]:not(.info):not(.warn):not(.bad)'));
  await expect(any.first()).toBeVisible();
  // a throttled answer must never be read as a product answer (brief rule 15)
  await expectNotThrottled(page);
  if ((await crash.count()) > 0) return { verdict: 'crashed', title: '', detail: '' };
  if ((await alert.count()) > 0) {
    const title = ((await alert.first().locator('strong.t').textContent()) ?? '').trim();
    const paragraphs = await alert.first().locator('p').allTextContents();
    return { verdict: 'refused', title, detail: paragraphs.join(' ').trim() };
  }
  return { verdict: 'saved', title: '', detail: '' };
}

/** The value of a control, or `''` when the page was replaced by the crash page. */
export async function valueOf(control: Locator): Promise<string> {
  return (await control.count()) === 0 ? '' : control.inputValue();
}

// ------------------------------------------------------------------ cases --

/** The money cases the plan types, each with the paise it must store and what the screen prints. */
export const GROUPING: ReadonlyArray<readonly [typed: string, paise: string]> = [
  ['1,00,000', '10000000'],
  ['₹ 2,50,000', '25000000'],
  [' 1000 ', '100000'],
];

/** The quantity cases the plan types, each with the micros it must store. */
export const QUANTITIES: ReadonlyArray<readonly [typed: string, micros: string]> = [
  ['1,000', '1000000000'],
  [' 12.5 ', '12500000'],
  ['0.125', '125000'],
];

/** The refusal names the field: its label appears in the message, whatever the case. */
export function namesField(title: string, label: string): boolean {
  return title.toLowerCase().includes(label.toLowerCase());
}

/**
 * The refusal names the field by its screen label once D-16 is fixed. A field that is named by its code key today (`quantity:`)
 * must lose that key prefix and carry the screen label as written ("Quantity"); a field already named by its label only has to
 * carry it.
 */
export function namesScreenLabel(s: Subject, title: string): boolean {
  if (s.label === s.screenLabel) return namesField(title, s.screenLabel);
  return !title.startsWith(`${s.label}:`) && title.includes(s.screenLabel);
}

/** The refusal of a third decimal, as `decompose` words it (`packages/money/src/input.ts`). */
export function precisionRefusal(label: string, typed: string, places: number): string {
  return `${label}: "${typed}" has more precision than this field holds (${String(places)} decimal places)`;
}

/** The refusal of a value that is not a number, as `decompose` words it. */
export function notANumber(label: string, typed: string): string {
  return `${label}: "${typed}" is not a number`;
}

// ----------------------------------------------------------------- groups --

const made = new WeakMap<Subject, number>();

/** Submit each value once on a fresh form; the attempt number runs on across calls, so no two attempts of a subject share a record. */
async function attempts(s: Subject, typed: readonly string[]): Promise<Outcome[]> {
  const out: Outcome[] = [];
  for (const t of typed) {
    const n = made.get(s) ?? 0;
    made.set(s, n + 1);
    out.push(await s.attempt(t, n));
  }
  return out;
}

/** What a group of attempts is compared on when it is accepted: the verdict, the exact stored value and what the screen prints. */
function savedAs(o: Outcome): { typed: string; verdict: string; stored: readonly string[]; shown: string } {
  return { typed: o.typed, verdict: o.verdict, stored: o.stored, shown: o.shown };
}

/**
 * The accepted forms (pass): every value is saved, stored exactly and shown back. `cases` are [typed, stored, shown].
 */
export async function expectAccepted(s: Subject, cases: ReadonlyArray<readonly [typed: string, stored: string, shown: string]>): Promise<void> {
  const got = await attempts(s, cases.map(([t]) => t));
  expect(got.map(savedAs)).toEqual(cases.map(([typed, stored, shown]) => ({ typed, verdict: 'saved', stored: [stored], shown })));
}

/**
 * A decimal comma (D-01). Today the comma is deleted wherever it sits and the value is stored `symptomStored`; once fixed it is
 * refused naming the field (nothing stored) or read as the amount it means (`meant`).
 */
export async function expectDecimalComma(
  s: Subject,
  typed: string,
  symptom: { stored: string; shown: string },
  meant: { stored: string; shown: string },
  options: { acceptedForm?: RegExp; notMessage?: RegExp; crash?: string } = {},
): Promise<void> {
  const [o] = await attempts(s, [typed]);
  if (o === undefined) throw new Error('no attempt');
  await bug('D-01', {
    symptom: async () => {
      expect(savedAs(o)).toEqual({ typed, verdict: 'saved', stored: [symptom.stored], shown: symptom.shown });
    },
    fixed: async () => {
      if (o.stored.length === 0) {
        if (o.verdict === 'crashed') {
          // the action lets the parser's refusal escape: the error page, only while that ID is open
          expect(options.crash !== undefined && isOpen(options.crash), `${typed}: the error page is only the open ${options.crash ?? 'crash ID'}`).toBe(true);
          return;
        }
        expect(o.verdict, `${o.title} ${o.detail}`).toBe('refused');
        if (options.notMessage !== undefined) expect(o.title, 'refused for the comma, not for something else').not.toMatch(options.notMessage);
        if (s.catchAll !== undefined && isOpen(PARSER_REASON_LOST)) {
          // the form swallows the parser's message (CF-RG-102): the sentence names neither the field nor the form to use
          expect(o.title).toBe(s.catchAll);
        } else {
          expect(isOpen('D-16') ? namesField(o.title, s.label) : namesScreenLabel(s, o.title), o.title).toBe(true);
          if (options.acceptedForm !== undefined) expect(o.title, 'says the accepted form').toMatch(options.acceptedForm);
        }
      } else {
        expect(o.verdict).toBe('saved');
        expect(o.stored).toEqual([meant.stored]);
        expect(o.shown).toBe(meant.shown);
      }
    },
  });
}

/**
 * The Indian ways of writing an amount or a quantity (D-04): today refused as "is not a number"; once fixed accepted as the
 * value they mean (`meant`, parallel to `typed`) or refused with an example written in figures. A form whose action lets the
 * parser's error escape (`crash`, e.g. CF-CRM-12) is thrown out to the error page instead, while that ID is open.
 */
export async function expectIndianForms(
  s: Subject,
  typed: readonly string[],
  meant: readonly string[],
  meantShown: readonly string[],
  crash?: string,
): Promise<void> {
  const got = await attempts(s, typed);
  const crashOpen = crash !== undefined && isOpen(crash);
  const swallowed = s.catchAll !== undefined && isOpen(PARSER_REASON_LOST);
  await bug('D-04', {
    symptom: async () => {
      for (const o of got) {
        expect(o.stored, `${o.typed}: nothing stored`).toEqual([]);
        expect(o.verdict, `${o.typed}: ${o.title}`).toBe(crashOpen ? 'crashed' : 'refused');
        if (crashOpen) continue;
        if (swallowed) {
          expect(o.title).toBe(s.catchAll);
          continue;
        }
        // the parser's own words now (CF-RG-102 closed on a catch-all form, or a form that always printed them)
        if (s.catchAll !== undefined) expect(o.title, 'no longer the catch-all sentence').not.toBe(s.catchAll);
        expect(o.title).toMatch(/not a number/);
        expect(isOpen('D-16') ? namesField(o.title, s.label) : namesScreenLabel(s, o.title), o.title).toBe(true);
        if (isOpen('D-16') && s.catchAll === undefined) expect(o.title).toBe(notANumber(s.label, o.typed));
      }
    },
    fixed: async () => {
      // the one answer D-04's fix gives each form (`readAsFigure`): read as the value it means, or refused saying how to type
      // the figure; the error page only while the form's own open crash (`crash`) throws the refusal out
      for (const [i, o] of got.entries()) {
        if (readAsFigure(o.typed)) {
          expect(o.verdict, `${o.typed}: ${o.title}`).toBe('saved');
          expect(o.stored).toEqual([meant[i]]);
          expect(o.shown).toBe(meantShown[i]);
        } else if (crashOpen) {
          expect(o.verdict, `${o.typed}: the error page, while ${crash ?? ''} is open`).toBe('crashed');
          expect(o.stored).toEqual([]);
        } else {
          expect(o.verdict, `${o.typed}: ${o.title}`).toBe('refused');
          expect(o.stored, `${o.typed}: nothing is stored`).toEqual([]);
          // the example cannot be drawn while the form swallows the parser's message: unobserved until CF-RG-102 closes
          if (!swallowed) expect(o.title).toMatch(SAYS_HOW_TO_TYPE);
        }
      }
    },
  });
}

/**
 * A third decimal (pass; a form that crashes on it carries `crash`). The refusal is the parser's own, names the field and the places, and nothing is stored. A field
 * that D-16 names by its code key keeps that gate here, not on the refusal being drawn.
 */
export async function expectTooPrecise(s: Subject, typed: string, places: number, crash?: string): Promise<void> {
  const [o] = await attempts(s, [typed]);
  if (o === undefined) throw new Error('no attempt');
  if (crash !== undefined) {
    expect(o.stored).toEqual([]);
    await bug(crash, {
      symptom: async () => {
        expect(o.verdict).toBe('crashed');
      },
      fixed: async () => {
        expect(o.verdict, `${o.title} ${o.detail}`).toBe('refused');
      },
    });
    // while the crash is open the refusal is not drawn: its wording is not observable (not guessed)
    if (isOpen(crash)) return;
  }
  expect(o.verdict, `${o.title} ${o.detail}`).toBe('refused');
  expect(o.stored).toEqual([]);
  // and, when the refusal marks a field, how many are marked
  expect(o.detail).toMatch(/^Nothing was saved\.( One field needs attention — it is marked below\.)?$/);
  if (s.catchAll !== undefined) {
    // the action swallows the parser's message, so a third decimal is answered with the form's one wording
    await bug(PARSER_REASON_LOST, {
      symptom: async () => {
        expect(o.title).toBe(s.catchAll);
      },
      fixed: async () => {
        expect(o.title, 'no longer the catch-all sentence').not.toBe(s.catchAll);
        expect(namesField(o.title, s.screenLabel), o.title).toBe(true);
        // the places are in the parser's own words, which D-16 still words with a machine count while it is open
        if (isOpen('D-16')) expect(o.title).toContain(`${String(places)} decimal places`);
        else expect(o.title).toMatch(/decimal|precision|places/i);
      },
    });
    return;
  }
  await bug('D-16', {
    symptom: async () => {
      expect(o.title).toBe(precisionRefusal(s.label, typed, places));
    },
    fixed: async () => {
      expect(namesScreenLabel(s, o.title), o.title).toBe(true);
      expect(o.title, 'still names the precision').toMatch(/decimal|precision|places/i);
    },
  });
}

/** The refusal the API gives a 400 whose field paths the app never prints (CF-PRJ-18, CF-RG-56): the generic one. */
export const GENERIC_REFUSAL = /^Some of the submitted values are not valid\. \(VALIDATION_FAILED, request [^)]+\)$/;

/** How a form meets a negative amount today. */
export interface NegativeWay {
  /** The ID of the crash when the contract refuses the value before the request leaves the app (CF-PRJ-12, CF-RG-49): the message and the typed value are unobservable behind it. */
  readonly crash?: string;
  /** When the crash is today's answer, for a form that crashes only while one ID is closed and another open; default: while `crash` is open. */
  readonly crashWhen?: () => boolean;
  /** The IDs under which the refusal is the generic one that names no field. */
  readonly generic?: readonly string[];
  /** The parser's own refusal of a negative, when the form prints it (a quantity: D-16 names the field by its key). */
  readonly own?: string;
  /** The ID under which a refused form resets what was typed. */
  readonly wipe?: string;
}

/**
 * A negative amount where the plan wants a refusal that names the field. Nothing is stored in either state. The three
 * complaints are separate `bug()` calls so that any one of them closing leaves the others asserted as they are.
 */
export async function expectNegative(s: Subject, typed: string, way: NegativeWay): Promise<void> {
  const [o] = await attempts(s, [typed]);
  if (o === undefined) throw new Error('no attempt');
  expect(o.stored, 'nothing is stored').toEqual([]);
  if (way.crash !== undefined && way.crashWhen !== undefined) {
    const crashing = way.crashWhen();
    test.info().annotations.push({ type: 'bug', description: `${way.crash} (${crashing ? 'crashes' : 'does not crash'})` });
    if (crashing) {
      expect(o.verdict, 'the contract refuses the value in the browser first: the page is replaced').toBe('crashed');
      return;
    }
    expect(o.verdict, `${o.title} ${o.detail}`).toBe('refused');
    if (!isOpen('CF-RG-56')) {
      // CF-RG-56 is fixed and the crash is not today's answer: the refusal comes from the contract's own check. Its wording and
      // whether the form keeps the typed value belong to CF-PRJ-18 and the wipe ID on that path: not observed, so not asserted.
      return;
    }
  } else if (way.crash !== undefined) {
    await bug(way.crash, {
      symptom: async () => {
        expect(o.verdict).toBe('crashed');
      },
      fixed: async () => {
        expect(o.verdict, `${o.title} ${o.detail}`).toBe('refused');
      },
    });
    // While the crash is open the page is gone. Once it is closed the refusal comes from the contract's own check, and its
    // wording and whether it keeps the typed value are CF-PRJ-18's / the wipe's to say when they are looked at on that path:
    // not observed here, so not asserted (nothing is derived from another ID's fix).
    return;
  } else {
    expect(o.verdict, `${o.title} ${o.detail}`).toBe('refused');
  }
  // and, when the refusal marks a field, how many are marked
  expect(o.detail).toMatch(/^Nothing was saved\.( One field needs attention — it is marked below\.)?$/);
  if (way.generic === undefined || way.wipe === undefined) throw new Error('expectNegative: a form that is not crash-only needs generic and wipe');
  await bug(way.generic, {
    symptom: async () => {
      if (way.own === undefined) expect(o.title).toMatch(GENERIC_REFUSAL);
      else expect(o.title).toBe(way.own);
    },
    fixed: async () => {
      expect(way.own === undefined ? namesField(o.title, s.screenLabel) : namesScreenLabel(s, o.title), o.title).toBe(true);
    },
  });
  await bug(way.wipe, {
    symptom: async () => {
      expect(o.kept).toBe(s.resetsTo);
    },
    fixed: async () => {
      expect(o.kept).toBe(typed);
    },
  });
}

// -------------------------------------------------------------- fixtures --

/** A project of the test's own, `in_progress`, made by `admin` from the running test's address. */
export async function makeProject(
  tenant: Tenant,
  testId: string,
  tag: string,
  over: { originalValue?: string; state?: 'lead' | 'in_progress' } = {},
): Promise<{ id: string; code: string; name: string }> {
  const admin = asApi(userOf(tenant, 'admin'));
  const code = uniqueCode(`NF${tag}`, `${testId}${tag}`, 32);
  const name = uniqueName('Kothrud corporate office fit-out', `${testId}${tag}`);
  const made = expectStatus(
    await admin.post<{ id: string }>('/api/v1/projects', {
      code,
      name,
      clientName: 'Nirmaan Infra Pvt Ltd',
      ...(over.originalValue === undefined ? {} : { originalValue: over.originalValue }),
    }),
    201,
    `create project ${code}`,
  );
  if ((over.state ?? 'in_progress') === 'in_progress') {
    for (const state of ['won', 'in_progress']) expectStatus(await admin.post(`/api/v1/projects/${made.id}/state`, { state }), 200, `move ${code} to ${state}`);
  }
  // ADR-0018: the scoped logins work on it as members
  await teamUp(made.id);
  return { id: made.id, code, name };
}

/**
 * A quantity of six decimals: the one the field holds is stored exactly and shown; the seventh digit is refused naming the
 * precision (D-16 as in `expectTooPrecise`).
 */
export async function expectQuantityPrecision(
  s: Subject,
  held: readonly [typed: string, stored: string, shown: string],
  tooLong: string,
): Promise<void> {
  await expectAccepted(s, [held]);
  await expectTooPrecise(s, tooLong, 6);
}

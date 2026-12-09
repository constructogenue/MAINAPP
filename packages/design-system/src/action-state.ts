import { NOT_SENT } from '@cog/contracts/constants';
import { MoneyInputError, parseWholeNumber } from '@cog/money';
import type { Loaded } from './data.js';

/**
 * What a form gets back, for every form in this app.
 *
 * Three outcomes and no fourth: it worked, the server refused with a reason a
 * person can act on, or nothing was reached. A refusal is rendered as the
 * server's own message rather than "something went wrong" — the messages are
 * written to be read (`a scale needs both a pixel count and a unit count`,
 * `refused while an order references it`), and replacing them with a generic
 * string throws away the only part of the response a user can do anything with.
 *
 * `MoneyInputError` is caught here too, and that is deliberate: a typo in a
 * rupee field is an ordinary outcome, and `packages/money` throws rather than
 * coercing it to zero the way the legacy's `money()` does.
 */

export interface ActionState {
  readonly error: string | null;
  readonly ok: string | null;
  /**
   * Which fields the refusal names, keyed by field `name`. `Form` provides
   * this map by context; `Field`, `Choice`, `Picker` and `MoneyField` read
   * their own name out of it when no `error` prop was given directly. Absent
   * rather than `{}` on success, so a succeeded state can never be read as
   * "zero fields failed".
   */
  readonly errors?: Readonly<Record<string, string>>;
  /**
   * The field a refusal is about, when the refusal is that field's: the form
   * says it with the label the person can see (`useKeptForm`). A server action
   * does not know the labels; `error` meanwhile says it with the field's name.
   */
  readonly names?: string;
  /**
   * Values the server says are current for the form's hidden fields, set in place after a refusal: a version that moved
   * since the page read it, handed back so a retry acts on the record as it is now, while the refusal and what was
   * typed stay on the form (CF-PRJ-26). Keyed by field `name`.
   */
  readonly fresh?: Readonly<Record<string, string>>;
  /**
   * Where the refusal sends the person: the record that already exists, say (N-13). Drawn beside the refusal
   * (`RefusalLink`). `newTab` opens it beside the page, which stays as it is, with what was typed.
   */
  readonly link?: RefusalTarget;
}

export const IDLE: ActionState = { error: null, ok: null };

/**
 * A form whose answer includes server-computed totals.
 *
 * Lives here rather than beside the action that uses it because a `'use server'`
 * module may export only async functions — a plain object exported from one is
 * a request-time failure that a build does not catch.
 */
export interface PricedState extends ActionState {
  readonly totals: { taxable: string; gst: string; gross: string } | null;
}

export const PRICED_IDLE: PricedState = { error: null, ok: null, totals: null };

/**
 * `fields`, when given, is the per-field message map `Form` threads to
 * `Field`/`Choice`/`Picker`/`MoneyField` by context — the banner says *what*
 * failed and the fields say *where*, and neither replaces the other.
 */
export function failed(
  message: string,
  fields?: Readonly<Record<string, string>>,
): ActionState {
  return { error: message, ok: null, ...(fields === undefined ? {} : { errors: fields }) };
}

export function succeeded(message: string): ActionState {
  return { error: null, ok: message };
}

/**
 * The codes the API answers a request that identifies nobody with: the session has ended, or there is none. Narrower than
 * `identifiesNobody`'s set (data.ts), which also holds TENANT_NOT_RESOLVED: a request that resolves no organisation is nobody's
 * too, so nothing redraws for it, but "your session has ended" would not be true of it, and its own sentence is said.
 */
const SIGNED_OUT: ReadonlySet<string> = new Set(['AUTH_REQUIRED', 'AUTH_INVALID', 'AUTH_EXPIRED']);

/** The message for a read or write that did not succeed. */
export function messageFor(loaded: Exclude<Loaded<unknown>, { kind: 'ok' }>): string {
  if (loaded.kind === 'unreachable') return 'The API is not reachable. Nothing was saved.';
  // no request was made, so there is no id to quote
  if (loaded.error.requestId === NOT_SENT) return loaded.error.message;
  // what the person can do about it, not the contract's sentence: they sign in again (CF-RG-74)
  const said = SIGNED_OUT.has(loaded.error.code) ? 'Your session has ended. Sign in again.' : loaded.error.message;
  return `${said} (${loaded.error.code}, request ${loaded.error.requestId})`;
}

/**
 * A write that did not succeed, as a form's answer: the message, and the fields
 * it names marked. A value refused for what it is, by the contract before
 * sending or by the server after, names its first field in the words of the
 * form (`names`). Any other refusal keeps the server's sentence, and its
 * request id to quote.
 */
export function refused(
  loaded: Exclude<Loaded<unknown>, { kind: 'ok' }>,
  /** For a form that sends one nested record: `items.0.` when its fields are named `uom`, not `items.0.uom`. */
  within = '',
): ActionState {
  const details = (loaded.kind === 'refused' ? (loaded.error.details ?? []) : []).map(({ path, reason }) => ({
    path: typedAs(path.startsWith(within) ? path.slice(within.length) : path),
    reason,
  }));
  const fields: Record<string, string> = {};
  for (const { path, reason } of details) fields[path] ??= reason;
  const first = details[0];
  // A value refused for what it is says which field and what is wrong with it, in the words of the form (`names`), whether the
  // contract refused it before sending or the server did after: "Contract value cannot be negative", not "Some of the
  // submitted values are not valid." (CF-PRJ-18). It is the person's to correct, so no code or request id follows it.
  if (loaded.kind === 'refused' && first !== undefined && (loaded.error.requestId === NOT_SENT || loaded.error.code === 'VALIDATION_FAILED')) {
    return { ...failed(spelled(asWords(first.path), first.reason), fields), names: first.path };
  }
  // A clash the server wrote a sentence for, on the field it is about (a code already taken, an item number in use), says that
  // sentence, whole, and not a code and a request id after it: what to do about it is already said (CF-PRJ-18). A refusal
  // naming no field keeps them, for the person who must quote it.
  if (loaded.kind === 'refused' && first !== undefined && loaded.error.requestId !== NOT_SENT && loaded.error.code === 'CONFLICT') {
    return failed(loaded.error.message, fields);
  }
  const answer = details.length === 0 ? failed(messageFor(loaded)) : failed(messageFor(loaded), fields);
  // a session that is gone says how to get a new one, on the form's own refusal, not only in its words (CF-RG-74)
  return loaded.kind === 'refused' && SIGNED_OUT.has(loaded.error.code) ? { ...answer, link: SIGN_IN_AGAIN } : answer;
}

/** Where a refusal sends the person (`ActionState.link`). */
export interface RefusalTarget {
  readonly href: string;
  readonly label: string;
  readonly newTab?: boolean;
}

/**
 * Where a refusal for a missing or ended session sends the person (`ActionState.link`). In a new tab: the page that was refused
 * stays as it is, with what was typed, to be sent again once signed in there (N-12). Sign-in in this tab would unload it.
 */
const SIGN_IN_AGAIN: RefusalTarget = { href: '/sign-in', label: 'Sign in again in a new tab', newTab: true };

/**
 * "Code: at most 32 characters", "Project code is required", "Contract value cannot be negative". A reason that says
 * something of the field ("is …", "cannot …", "must …", "has …") follows its name; any other follows a colon. A contract's
 * rule that wrote a whole sentence says it alone: "The file is larger than 50 MB."
 */
export function spelled(label: string, reason: string): string {
  if (/^[A-Z].*\.$/.test(reason)) return reason;
  return /^(is|cannot|must|has|needs) /.test(reason) ? `${label} ${reason}` : `${label}: ${reason}`;
}

/**
 * The field a person typed for a contract's path. Money is typed in rupees under the field's name and sent in paise under
 * the name with `Paise` after it (`budgetMax` → `budgetMaxPaise`), so a refusal of `budgetMaxPaise` is the `budgetMax`
 * field's.
 */
function typedAs(path: string): string {
  return path.replace(/Paise$/, '');
}

const SAID_IN_CAPITALS = new Set(['gst', 'gstin', 'pan', 'hsn', 'sac', 'tds', 'boq', 'loi']);

/** A field's name, for a refusal no form has a label for: `lines.0.gstRate` is "Line 1 gst rate". */
export function asWords(path: string): string {
  const parts = path.split('.');
  const words = parts.map((part, index) => {
    if (/^\d+$/.test(part)) return String(Number(part) + 1);
    const spaced = part
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(' ')
      .map((word) => (SAID_IN_CAPITALS.has(word) ? word.toUpperCase() : word))
      .join(' ');
    return /^\d+$/.test(parts[index + 1] ?? '') ? spaced.replace(/ies$/, 'y').replace(/s$/, '') : spaced;
  });
  const said = words.join(' ');
  return said.charAt(0).toUpperCase() + said.slice(1);
}

/**
 * Read one required text field from a submitted form.
 *
 * Returns `null` rather than throwing, so a missing field is a message beside
 * the form rather than a stack trace in a server log.
 */
export function text(form: FormData, name: string): string {
  return String(form.get(name) ?? '').trim();
}

/** An optional field: absent when it was left blank, never an empty string. */
export function optionalText(form: FormData, name: string): string | undefined {
  const value = text(form, name);
  return value.length === 0 ? undefined : value;
}

/**
 * A whole number as typed, or `null` when it is not one, for the action to say
 * so in its own words. `parseWholeNumber` throws, which is right for a statutory
 * figure and was a crash in a form: `1e3` threw out of the action, past the
 * `=== null` written beside the call (CF-MNY-11, CF-PRJ-12).
 */
export function wholeOrNull(typed: string): number | null {
  try {
    return parseWholeNumber(typed);
  } catch (error) {
    if (error instanceof MoneyInputError) return null;
    throw error;
  }
}

export function checked(form: FormData, name: string): boolean {
  return form.get(name) !== null;
}

/**
 * The idempotency key a form carries (ADR-0017), for an action calling a route
 * that records money, stock or a statutory document.
 *
 * `IdempotencyKeyField` puts one on every `Form`, drawn once per render of the
 * form and again after each success, so a double click sends one key twice and
 * the second click gets the first click's answer. A form submitted before the
 * page hydrated has none yet; it gets a fresh key here, which dedupes nothing
 * for that one submission and breaks nothing either.
 */
export function idempotencyKeyFrom(form: FormData): string {
  const value = form.get('idempotencyKey');
  if (typeof value === 'string' && /^[A-Za-z0-9_.:-]{8,100}$/.test(value)) return value;
  return crypto.randomUUID();
}


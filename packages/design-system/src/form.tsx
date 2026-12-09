'use client';

import {
  createContext,
  startTransition,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import { asWords, IDLE, spelled, type ActionState, type RefusalTarget } from './action-state.js';
import { Notice } from './ui.js';
import { NOTHING, getStranded, setStranded, strand, type Stranded } from './stranded.js';

/**
 * Every form in this app, wrapped once.
 *
 * It exists so the three outcomes are rendered the same way everywhere: the
 * server's own refusal message, the server's own success message, or nothing.
 * A per-screen `catch` that writes "something went wrong" would throw away the
 * only useful part of a refusal — `refused while an order references it` tells
 * a person what to do next; a generic string does not.
 *
 * Note what it does NOT do: it never disables a control because of a role. A
 * screen renders what the server said, and the server refuses what it refuses.
 */

const EMPTY_ERRORS: Readonly<Record<string, string>> = {};

/**
 * The per-field message map, provided by the nearest `Form`.
 *
 * Not part of the package's public surface — `Field`, `Choice`, `Picker` and
 * `MoneyField` read their own name out of it so a caller never has to thread
 * `errors.code` down by hand, but nothing outside this package should reach
 * into the context directly.
 */
const FormErrorsContext = createContext<Readonly<Record<string, string>>>(EMPTY_ERRORS);

/**
 * The scope a form's fields take their ids under (CF-RG-93). A field's id is its name, which is unique only while one
 * form with that name is on the screen: a form drawn per row, or two forms sharing a field name, repeated it, so a
 * second form's label named the first form's field and its own had no accessible name. A form drawn more than once, or
 * beside another with the same field names, gives each copy a scope (the row's id, say): its fields are then
 * `<scope>-<name>`. Unscoped, a field's id stays its name.
 */
export const FieldIdScope = createContext<string | undefined>(undefined);

/** A field's id: its name, under the form's scope when it has one. */
export function useFieldId(name: string): string {
  const scope = useContext(FieldIdScope);
  return scope === undefined ? name : `${scope}-${name}`;
}

/**
 * A field's own message: the explicit prop if given, else its name in the
 * nearest `Form`'s map. Exported for `Picker`, which lives in a different
 * file and needs the identical fallback.
 */
export function useFieldError(name: string, explicit: string | undefined): string | undefined {
  const fromForm = useContext(FormErrorsContext)[name];
  return explicit ?? fromForm;
}

/**
 * The ids a labelled control needs for its hint and its error, joined for
 * `aria-describedby`. Built from `useId` rather than `name` — see `Picker`'s
 * docblock for why a field name is not always unique on the page.
 */
export function describedByIds(uid: string, hasHint: boolean, hasError: boolean): string {
  const ids: string[] = [];
  if (hasHint) ids.push(`${uid}-hint`);
  if (hasError) ids.push(`${uid}-err`);
  return ids.join(' ');
}

/**
 * The form's idempotency key (ADR-0017), as a hidden field the action reads
 * with `idempotencyKeyFrom`. Drawn on mount — not during render, where the
 * server and the browser would draw two different keys and fail hydration —
 * and drawn again each time `state` comes back a success, so the next genuine
 * submit is a new request and not a replay of the last one. A failure keeps the
 * key: the server released it, and a retry with it is still one request.
 */
export function IdempotencyKeyField({ state }: { state: ActionState }): ReactNode {
  const [key, setKey] = useState('');
  const last = useRef(state);
  useEffect(() => {
    if (key === '') setKey(crypto.randomUUID());
  }, [key]);
  useEffect(() => {
    if (state === last.current) return;
    last.current = state;
    if (state.ok !== null) setKey(crypto.randomUUID());
  }, [state]);
  return <input type="hidden" name="idempotencyKey" value={key} />;
}

/**
 * Submit a form without letting React reset it.
 *
 * React 19 resets an action form when the action settles, whatever it answered,
 * so a refusal wiped everything the person typed: `requestFormReset` runs inside
 * `startHostTransition` when the form's own `action` is what it dispatches
 * (CF-CRM-09, CF-PO-05, CF-PO-12, CF-PRJ-13, CF-PTL-12). It does not when the
 * submit event was already prevented, so that is what this does, and the form
 * keeps `action` for a submit that arrives before the page has hydrated. For a
 * server action that is a whole-document post, and a refusal of it draws the form
 * as the page first said it: there is no script yet to keep anything with. A
 * client function (`ActionButton`) is queued and replayed once it has hydrated.
 *
 * `dispatchFor` is told the button that was pressed, for a form with two actions.
 */
export function submitKeeping(
  event: FormEvent<HTMLFormElement>,
  dispatchFor: (submitter: HTMLElement | null) => (form: FormData) => void,
): void {
  event.preventDefault();
  const submitter = (event.nativeEvent as SubmitEvent).submitter;
  const form = new FormData(event.currentTarget, submitter);
  // Chromium before 112 ignores the second argument, and Next's floor is 111
  if (submitter instanceof HTMLButtonElement && submitter.name !== '' && !form.has(submitter.name)) {
    form.append(submitter.name, submitter.value);
  }
  const dispatch = dispatchFor(submitter);
  startTransition(() => dispatch(form));
}

/** The label a person can see for a field a refusal names: its own, or the words of its name. */
function labelIn(form: HTMLFormElement | null, path: string): string {
  const found = form?.elements.namedItem(path);
  const control = found instanceof RadioNodeList ? found[0] : found;
  if (control instanceof HTMLElement) {
    const label =
      control.closest('.field')?.querySelector('label')?.textContent ?? control.getAttribute('aria-label');
    if (label !== null && label !== undefined && label.trim() !== '') {
      return label.trim().replace(/\s*\(optional\)$/i, '');
    }
  }
  return asWords(path);
}

/** A refusal's title, with the field it names in the words of the form, and how many fields the form has marked. */
function useRefusal(state: ActionState, form: RefObject<HTMLFormElement | null>): { title: string | null; marked: number } {
  const [read, setRead] = useState<{ title: string | null; marked: number }>({ title: null, marked: 0 });
  // before paint, so the name is never seen before the label; the form's fields are what it reads
  useLayoutEffect(() => {
    const reason = state.names === undefined ? undefined : state.errors?.[state.names];
    setRead({
      title: state.names === undefined || reason === undefined ? null : spelled(labelIn(form.current, state.names), reason),
      marked: form.current?.querySelectorAll('[aria-invalid="true"]').length ?? 0,
    });
  }, [state, form]);
  return { title: read.title ?? state.error, marked: read.marked };
}

/**
 * The form half of every `useActionState` form: what was typed stays until it
 * has been saved. On a success the fields go back to what the page now says, as
 * a form with `action` alone always did.
 */
export function useKeptForm(action: (state: ActionState, form: FormData) => Promise<ActionState>): {
  state: ActionState;
  pending: boolean;
  /** `state.error`, with the field it names in the words of the form. */
  refusal: string | null;
  /** How many fields this form has marked. */
  marked: number;
  form: {
    ref: RefObject<HTMLFormElement | null>;
    action: (form: FormData) => void;
    onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  };
} {
  // what the action said and this form has not yet drawn: if the form is gone when it would have, the page says it (CF-RG-23)
  const unsaid = useRef<Stranded | null>(null);
  const [state, dispatch, pending] = useActionState(async (previous: ActionState, data: FormData): Promise<ActionState> => {
    unsaid.current = null;
    // a new try: what was said at the top of the page about an earlier one no longer stands
    if (getStranded().length > 0) setStranded(NOTHING);
    const page = window.location.pathname;
    const answer = await action(previous, data);
    // a refusal too: a form a stale page drew is often one the reread page no longer offers (a revise refused because the
    // item moved on), and the person must still be told why nothing changed
    unsaid.current =
      answer.ok !== null
        ? { message: answer.ok, page, tone: 'ok' }
        : answer.error !== null
          ? { message: answer.error, page, tone: 'bad', ...(answer.link === undefined ? {} : { link: answer.link }) }
          : null;
    return answer;
  }, IDLE);
  // the answer and the page it redraws land in one commit: a form that is still here draws its answer and clears this
  useEffect(() => {
    unsaid.current = null;
  }, [state]);
  useEffect(
    () => () => {
      if (unsaid.current !== null) strand(unsaid.current);
    },
    [],
  );
  const ref = useRef<HTMLFormElement>(null);
  const { title: refusal, marked } = useRefusal(state, ref);
  useResetAfterSaving(ref, pending, state);
  useFreshAfterRefusal(ref, pending, state);
  return {
    state,
    pending,
    refusal,
    marked,
    form: { ref, action: dispatch, onSubmit: (event) => submitKeeping(event, () => dispatch) },
  };
}

/** After a refusal that hands back current values for hidden fields (`fresh`), set them in place: nothing else moves. */
export function useFreshAfterRefusal(form: RefObject<HTMLFormElement | null>, pending: boolean, state: ActionState): void {
  useEffect(() => {
    if (pending || state.error === null || state.fresh === undefined || form.current === null) return;
    for (const [name, value] of Object.entries(state.fresh)) {
      const field = form.current.elements.namedItem(name);
      if (field instanceof HTMLInputElement) {
        field.defaultValue = value;
        field.value = value;
      }
    }
  }, [form, pending, state]);
}

/** Back to what the page says, once an action has settled without a refusal. */
export function useResetAfterSaving(form: RefObject<HTMLFormElement | null>, pending: boolean, state: ActionState): void {
  const was = useRef(pending);
  useEffect(() => {
    // by the prototype: a control named `reset` (the column control's own button) takes `form.reset` for itself
    if (was.current && !pending && state.error === null && form.current !== null) HTMLFormElement.prototype.reset.call(form.current);
    was.current = pending;
  }, [form, pending, state]);
}

/**
 * Where a refusal sends the person (`ActionState.link`), after its words: one drawing wherever a refusal is said. A target that
 * opens in a new tab says so in its words and leaves this page, and what was typed on it, as they are.
 */
export function RefusalLink({ link }: { link: RefusalTarget | undefined }): ReactNode {
  if (link === undefined) return null;
  return (
    <>
      {' '}
      <a href={link.href} {...(link.newTab === true ? { target: '_blank', rel: 'noopener' } : {})}>
        {link.label}
      </a>
      .
    </>
  );
}

export function Form({
  action,
  submitLabel,
  pendingLabel,
  closed = false,
  disabled = false,
  idScope,
  children,
}: {
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
  submitLabel: string;
  pendingLabel?: string;
  /** It has nothing left to ask: what it last answered stays, and there is nothing to press. */
  closed?: boolean;
  /** It is drawn with its button, and the button cannot be pressed: the form's last answer stays beside a control that has nothing left to offer. */
  disabled?: boolean;
  /** The scope its fields' ids take (`FieldIdScope`): for a form drawn more than once on a screen. */
  idScope?: string;
  children: ReactNode;
}): ReactNode {
  const { state, pending, refusal, marked: fieldCount, form } = useKeptForm(action);

  return (
    <form {...form} className="stack">
      <IdempotencyKeyField state={state} />
      <FormErrorsContext.Provider value={state.errors ?? EMPTY_ERRORS}>
        <FieldIdScope.Provider value={idScope}>{children}</FieldIdScope.Provider>
      </FormErrorsContext.Provider>
      {refusal === null ? null : (
        <Notice tone="bad" title={refusal}>
          Nothing was saved.
          <RefusalLink link={state.link} />
          {fieldCount === 0
            ? ''
            : fieldCount === 1
              ? ' One field needs attention — it is marked below.'
              : ` ${fieldCount} fields need attention — they are marked below.`}
        </Notice>
      )}
      {state.ok === null ? null : <Notice tone="neutral">{state.ok}</Notice>}
      {closed ? null : (
        <div className="actions">
          <button type="submit" className={pending ? 'btn primary busy' : 'btn primary'} disabled={pending || disabled}>
            {pending ? (pendingLabel ?? 'Saving…') : submitLabel}
          </button>
        </div>
      )}
    </form>
  );
}

/** The submit of a form with no state of its own: disabled while its action runs, so a double click sends one (CF-RG-12). */
export function PendingSubmit({ label, pendingLabel, className = 'btn primary' }: { label: string; pendingLabel: string; className?: string }): ReactNode {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={pending ? `${className} busy` : className} disabled={pending}>
      {pending ? pendingLabel : label}
    </button>
  );
}

export function Field({
  name,
  label,
  hint,
  type = 'text',
  required = false,
  defaultValue,
  placeholder,
  error,
  accept,
  list,
}: {
  name: string;
  label: string;
  hint?: string;
  type?: string;
  required?: boolean;
  defaultValue?: string;
  placeholder?: string;
  error?: string;
  /** A file field's offered types, as the `accept` attribute takes them. */
  accept?: string;
  list?: string;
}): ReactNode {
  const message = useFieldError(name, error);
  const uid = useId();
  const id = useFieldId(name);
  const describedBy = describedByIds(uid, hint !== undefined, message !== undefined);

  return (
    <div className={message === undefined ? 'field' : 'field invalid'}>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        name={name}
        type={type}
        required={required}
        {...(defaultValue === undefined ? {} : { defaultValue })}
        {...(placeholder === undefined ? {} : { placeholder })}
        {...(accept === undefined ? {} : { accept })}
        {...(list === undefined ? {} : { list })}
        {...(message === undefined ? {} : { 'aria-invalid': true as const })}
        {...(describedBy === '' ? {} : { 'aria-describedby': describedBy })}
      />
      {hint === undefined ? null : (
        <span className="hint" id={`${uid}-hint`}>
          {hint}
        </span>
      )}
      {message === undefined ? null : (
        <span className="err" id={`${uid}-err`}>
          {message}
        </span>
      )}
    </div>
  );
}

/**
 * A required select that opens on nothing, not on its first option.
 *
 * Was `{required ? null : <option value="">—</option>}` — a required select
 * with no empty option opens pre-selected on its first real value, so a
 * person who never touches the control still submits something, and the form
 * cannot tell "they chose the first one" from "they did not answer". The
 * empty option is now always rendered; when `required` its label prompts
 * rather than dashes, and the browser refuses submission until it is left.
 */
export function Choice({
  name,
  label,
  options,
  hint,
  required = false,
  defaultValue,
  error,
  onChange,
}: {
  name: string;
  label: string;
  options: ReadonlyArray<readonly [string, string]>;
  hint?: string;
  required?: boolean;
  defaultValue?: string;
  error?: string;
  /** For a form whose other fields depend on this one. The value still travels by its name. */
  onChange?: (value: string) => void;
}): ReactNode {
  const message = useFieldError(name, error);
  const uid = useId();
  const id = useFieldId(name);
  const describedBy = describedByIds(uid, hint !== undefined, message !== undefined);

  return (
    <div className={message === undefined ? 'field' : 'field invalid'}>
      <label htmlFor={id}>{label}</label>
      {/* keyed by its default: a select reads `defaultValue` only when it mounts, so after a save it went on showing,
          and the next save sent, what it first opened on (CF-CRM-01, CF-MNY-03) */}
      <select
        key={defaultValue ?? ''}
        id={id}
        name={name}
        required={required}
        {...(defaultValue === undefined ? {} : { defaultValue })}
        {...(onChange === undefined ? {} : { onChange: (e: ChangeEvent<HTMLSelectElement>) => onChange(e.target.value) })}
        {...(message === undefined ? {} : { 'aria-invalid': true as const })}
        {...(describedBy === '' ? {} : { 'aria-describedby': describedBy })}
      >
        <option value="">{required ? 'Choose…' : '—'}</option>
        {options.map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
      {hint === undefined ? null : (
        <span className="hint" id={`${uid}-hint`}>
          {hint}
        </span>
      )}
      {message === undefined ? null : (
        <span className="err" id={`${uid}-err`}>
          {message}
        </span>
      )}
    </div>
  );
}

export function Notes({
  name,
  label,
  hint,
  rows = 3,
  defaultValue,
}: {
  name: string;
  label: string;
  hint?: string;
  rows?: number;
  defaultValue?: string;
}): ReactNode {
  const message = useFieldError(name, undefined);
  const uid = useId();
  const id = useFieldId(name);
  const describedBy = describedByIds(uid, hint !== undefined, message !== undefined);
  return (
    <div className={message === undefined ? 'field' : 'field invalid'}>
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        name={name}
        rows={rows}
        {...(defaultValue === undefined ? {} : { defaultValue })}
        {...(message === undefined ? {} : { 'aria-invalid': true as const })}
        {...(describedBy === '' ? {} : { 'aria-describedby': describedBy })}
        // Focused, Chromium scrolls only the caret into view, so a box whose first line is on screen and whose
        // bottom is not keeps its ring half past the window. The whole box comes into view instead.
        onFocus={(e) => {
          e.currentTarget.scrollIntoView({ block: 'nearest' });
        }}
      />
      {hint === undefined ? null : (
        <span className="hint" id={`${uid}-hint`}>
          {hint}
        </span>
      )}
      {message === undefined ? null : (
        <span className="err" id={`${uid}-err`}>
          {message}
        </span>
      )}
    </div>
  );
}

/**
 * A rupee field.
 *
 * Text, not `type="number"` — a number input hands back a float and the whole
 * point is that the value stays a string until `parseRupeesToWire` shifts it
 * exactly. The hint says what is accepted, because the parser refuses rather
 * than rounding: `10.005` is an error, not `10.01`.
 *
 * `error` is not read from context here — it is simply handed to `Field`,
 * which already reads its own name out of the nearest `Form` when no `error`
 * prop reaches it. Passing `error` through unchanged is the whole of this
 * component's part in that contract.
 */
export function MoneyField({
  name,
  label,
  hint,
  required = false,
  defaultValue,
  error,
}: {
  name: string;
  label: string;
  hint?: string;
  required?: boolean;
  defaultValue?: string;
  error?: string;
}): ReactNode {
  return (
    <Field
      name={name}
      label={label}
      type="text"
      required={required}
      placeholder="0.00"
      hint={hint ?? 'Rupees, up to two decimals. Separators are allowed.'}
      {...(defaultValue === undefined ? {} : { defaultValue })}
      {...(error === undefined ? {} : { error })}
    />
  );
}

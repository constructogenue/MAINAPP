'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { ActionState } from './action-state.js';
import { RefusalLink, useKeptForm } from './form.js';
import { NOTHING, getStranded, setStranded, subscribeStranded, type Stranded } from './stranded.js';
import { Notice } from './ui.js';

/**
 * Where an answer whose control has gone is said (`stranded.ts`), once in a shell. `place` is the page it draws.
 *
 * A refusal whose button has gone: the refusal redraws the page, because a stale page is usually why it was refused, and
 * what it redraws may no longer offer the control. A save whose form has gone is the same, and is said the same way.
 */
export function ActionAnswers({ place }: { place: string }): ReactNode {
  const answers = useSyncExternalStore(subscribeStranded, getStranded, () => NOTHING);
  // A shell that mounts starts with none, before it paints: sign-out and sign-in are soft navigations under one root layout, so
  // this module outlives the login that was refused, and nothing here prunes while no shell is drawn.
  const [cleared, setCleared] = useState(false);
  useLayoutEffect(() => {
    setStranded(NOTHING);
    setCleared(true);
  }, []);
  // in an effect's body, which runs after every cleanup of the same commit: so also after a button on the old page has gone
  useEffect(() => {
    const held = getStranded();
    if (held.some((answer) => answer.page !== place)) setStranded(held.filter((answer) => answer.page === place));
  }, [place, answers]);
  const here = answers.filter((answer) => answer.page === place);
  if (!cleared || here.length === 0) return null;
  return (
    <div className="stack">
      {here.map((answer) =>
        answer.tone === 'ok' ? (
          <Notice key={answer.message} tone="neutral">
            {answer.message}
          </Notice>
        ) : (
          <Notice key={answer.message} tone="bad" title={answer.message}>
            Nothing changed.
            <RefusalLink link={answer.link} />
          </Notice>
        ),
      )}
    </div>
  );
}

/**
 * One button that does one thing to one record, and says how it went.
 *
 * Was a bare `<form action={...}>` per screen around an action returning
 * nothing, so whatever the API answered, the page re-rendered unchanged: a
 * refused delete looked like one that had not been pressed, and a pressed one
 * could be pressed again (CF-CRM-08, CF-PRJ-08, CF-MNY-17, CF-PO-14, CF-PO-15,
 * RPT-F-1).
 *
 * `confirm` is for what cannot be undone, and it names the record. The dialog
 * is `documents/docs-list.tsx`'s; Cancel has the focus, so Enter keeps the
 * record.
 */
export function ActionButton({
  action,
  label,
  pendingLabel,
  className = 'btn sm',
  icon,
  pressed,
  confirm,
  children,
}: {
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
  label: string;
  pendingLabel: string;
  className?: string;
  /** Drawn instead of the words, which become the button's name. */
  icon?: ReactNode;
  pressed?: boolean;
  confirm?: {
    title: string;
    body?: string;
    /** The dialog's own button, when the words that open it do not say what pressing it does ("Delete this vendor" → "Remove the vendor"). */
    confirmLabel?: string;
  };
  /** Controls beside the button, sent with it. */
  children?: ReactNode;
}): ReactNode {
  // the answer and the page it redraws land in one commit, so a control the redrawn page no longer offers never renders its
  // refusal: it is noted here, as it resolves
  const unsaid = useRef<Stranded | null>(null);
  const { state, pending, refusal, form } = useKeptForm(async (previous, data) => {
    unsaid.current = null;
    // a new try: what was said about the last one no longer stands
    setStranded(NOTHING);
    const page = window.location.pathname;
    const answer = await action(previous, data);
    unsaid.current =
      answer.error === null ? null : { message: answer.error, page, tone: 'bad', ...(answer.link === undefined ? {} : { link: answer.link }) };
    // a button that is only an icon has no room beside it for a sentence: said at the top of the page, whether it stays or goes
    if (icon !== undefined && unsaid.current !== null) {
      setStranded([...getStranded().filter((s) => s.message !== answer.error), unsaid.current]);
      unsaid.current = null;
    }
    return answer;
  });
  const [asking, setAsking] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  // drawn beside the button: nothing left to strand
  useEffect(() => {
    unsaid.current = null;
  }, [state]);
  useEffect(
    () => () => {
      const answer = unsaid.current;
      if (answer !== null && !getStranded().some((s) => s.message === answer.message)) setStranded([...getStranded(), answer]);
    },
    [],
  );

  useEffect(() => {
    if (!asking) return;
    dialog.current?.showModal();
    keep.current?.focus();
  }, [asking]);

  const face = icon ?? (pending ? pendingLabel : label);
  const named = {
    ...(icon === undefined ? {} : { 'aria-label': label }),
    ...(pressed === undefined ? {} : { 'aria-pressed': pressed }),
  };

  return (
    <form {...form} className="row-action">
      {children}
      {confirm === undefined ? (
        <button type="submit" className={className} disabled={pending} {...named}>
          {face}
        </button>
      ) : (
        <>
          <button type="button" className={className} disabled={pending} onClick={() => setAsking(true)} {...named}>
            {face}
          </button>
          {/* drawn only while it asks: a table of a hundred lines would otherwise hold two hundred buttons nobody can see */}
          {asking ? (
            // kept to itself: this can be drawn inside a row that opens on a click and selects on a key, and Enter on Cancel is
            // meant to keep the record, not to open it
            <dialog
              ref={dialog}
              className="help"
              role="alertdialog"
              aria-labelledby={titleId}
              onClose={() => setAsking(false)}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <div className="card-b">
                <h2 id={titleId}>{confirm.title}</h2>
                {confirm.body === undefined ? null : <p className="muted">{confirm.body}</p>}
                <div className="actions">
                  <button type="submit" className="btn danger" onClick={() => dialog.current?.close()}>
                    {confirm.confirmLabel ?? label}
                  </button>
                  <button type="button" className="btn" ref={keep} onClick={() => dialog.current?.close()}>
                    Cancel
                  </button>
                </div>
              </div>
            </dialog>
          ) : null}
        </>
      )}
      {refusal === null || icon !== undefined ? null : (
        <Notice tone="bad" title={refusal}>
          Nothing changed.
          {/* where the refusal sends the person, as `Form` draws it: a session that has ended signs in again (CF-RG-74) */}
          <RefusalLink link={state.link} />
        </Notice>
      )}
      {state.ok === null ? null : <Notice tone="neutral">{state.ok}</Notice>}
    </form>
  );
}

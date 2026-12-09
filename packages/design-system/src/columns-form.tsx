'use client';

import type { ReactNode } from 'react';
import type { ActionState } from './action-state.js';
import { RefusalLink, useKeptForm } from './form.js';
import { Notice } from './ui.js';

/** The column control's form: what is ticked stays through a refusal, and the refusal is said. */
export function ColumnsForm({
  action,
  children,
}: {
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
  children: ReactNode;
}): ReactNode {
  const { state, pending, refusal, form } = useKeptForm(action);
  return (
    <form {...form} className="cols-pop" role="dialog" aria-label="Columns">
      {/* every control at once while it writes: a double click on Apply sends one (CF-RG-12's pattern) */}
      <fieldset disabled={pending}>{children}</fieldset>
      {refusal === null ? null : (
        <Notice tone="bad" title={refusal}>
          Nothing changed.
          <RefusalLink link={state.link} />
        </Notice>
      )}
    </form>
  );
}

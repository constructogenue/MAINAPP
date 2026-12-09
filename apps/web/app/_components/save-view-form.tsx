'use client';

import type { ReactNode } from 'react';
import { Notice, RefusalLink, useKeptForm } from '@cog/design-system';
import { saveView } from '../actions/views';

/** New view: what is typed stays through a refusal, and the refusal is said. */
export function SaveViewForm({ children }: { children: ReactNode }): ReactNode {
  const { state, pending, refusal, form } = useKeptForm(saveView);
  return (
    <form {...form} className="views-form">
      {children}
      {refusal === null ? null : (
        <Notice tone="bad" title={refusal}>
          Nothing was saved.
          <RefusalLink link={state.link} />
        </Notice>
      )}
      <div className="actions">
        <button type="submit" className="btn primary sm" disabled={pending}>
          {pending ? 'Saving…' : 'Save the view'}
        </button>
      </div>
    </form>
  );
}

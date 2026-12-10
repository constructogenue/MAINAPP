'use client';

import { useActionState } from 'react';
import type { ReactNode } from 'react';
import { signIn, type SignInState } from '../actions/session';

const INITIAL: SignInState = { error: null };

export function SignInForm({ next, local }: { next: string; local?: boolean }): ReactNode {
  const [state, action, pending] = useActionState(signIn, INITIAL);

  return (
    <form action={action} className="stack">
      <input type="hidden" name="next" value={next} />
      <div className="field">
        <label htmlFor="credential">{local ? 'Work email' : 'Credential'}</label>
        <input id="credential" name="credential" type={local ? 'email' : 'text'} autoComplete={local ? 'username' : 'off'} aria-describedby="credential-help" autoCapitalize="none" spellCheck={false} required />
        <span className="hint" id="credential-help">
          {local ? 'Use the email linked to your local demo account.' : 'Enter the credential issued by your organisation.'}
        </span>
      </div>
      {state.error === null ? null : (
        <div role="alert" className="notice refused">
          <p>{state.error}</p>
        </div>
      )}
      <div className="actions">
        <button type="submit" className="btn primary" disabled={pending}>
          {pending ? 'Checking…' : 'Sign in'}
        </button>
      </div>
    </form>
  );
}

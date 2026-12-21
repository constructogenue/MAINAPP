'use client';

import { useActionState } from 'react';
import type { ReactNode } from 'react';
import { acceptInviteWithPassword, signIn, signInWithPassword, type SignInState } from '../actions/session';

const INITIAL: SignInState = { error: null };

export function AcceptInviteForm({ token }: { token: string }): ReactNode {
  const [state, action, pending] = useActionState(acceptInviteWithPassword, INITIAL);

  return (
    <form action={action} className="stack">
      <input type="hidden" name="token" value={token} />
      <div className="field">
        <label htmlFor="new-password">Create password</label>
        <input id="new-password" name="password" type="password" autoComplete="new-password" minLength={8} required />
        <span className="hint">At least 8 characters. You will use this with your work email to sign in.</span>
      </div>
      <div className="field">
        <label htmlFor="confirm-password">Confirm password</label>
        <input id="confirm-password" name="confirmPassword" type="password" autoComplete="new-password" minLength={8} required />
      </div>
      {state.error === null ? null : (
        <div role="alert" className="notice refused">
          <p>{state.error}</p>
        </div>
      )}
      <div className="actions">
        <button type="submit" className="btn primary" disabled={pending}>
          {pending ? 'Activating…' : 'Activate account & sign in'}
        </button>
      </div>
    </form>
  );
}

export function SignInForm({ next, local }: { next: string; local?: boolean }): ReactNode {
  const [pwState, pwAction, pwPending] = useActionState(signInWithPassword, INITIAL);
  const [credState, credAction, credPending] = useActionState(signIn, INITIAL);

  return (
    <div className="stack">
      <form action={pwAction} className="stack">
        <input type="hidden" name="next" value={next} />
        <div className="field">
          <label htmlFor="email">Work email</label>
          <input id="email" name="email" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} required placeholder="you@company.com" />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required placeholder="Enter your password" />
        </div>
        {pwState.error === null ? null : (
          <div role="alert" className="notice refused">
            <p>{pwState.error}</p>
          </div>
        )}
        <div className="actions">
          <button type="submit" className="btn primary" disabled={pwPending}>
            {pwPending ? 'Signing in…' : 'Sign in'}
          </button>
        </div>
      </form>

      <details className="hint" style={{ marginTop: 8 }}>
        <summary style={{ cursor: 'pointer' }}>{local ? 'Demo email sign-in' : 'Use access key / SSO credential'}</summary>
        <form action={credAction} className="stack" style={{ marginTop: 12 }}>
          <input type="hidden" name="next" value={next} />
          <div className="field">
            <label htmlFor="credential">{local ? 'Work email' : 'Access key credential'}</label>
            <input id="credential" name="credential" type={local ? 'email' : 'text'} autoComplete={local ? 'username' : 'off'} autoCapitalize="none" spellCheck={false} required />
          </div>
          {credState.error === null ? null : (
            <div role="alert" className="notice refused">
              <p>{credState.error}</p>
            </div>
          )}
          <div className="actions">
            <button type="submit" className="btn sm" disabled={credPending}>
              {credPending ? 'Checking…' : 'Sign in with key'}
            </button>
          </div>
        </form>
      </details>
    </div>
  );
}

'use client';

import { useActionState, type ReactNode } from 'react';
import { acceptInviteWithPassword, signInWithPassword, type SignInState } from '../actions/session';

const INITIAL: SignInState = { error: null };

export function AcceptInviteForm({ token }: { token: string }): ReactNode {
  const [state, action, pending] = useActionState(acceptInviteWithPassword, INITIAL);
  return (
    <form action={action} style={{ display: 'grid', gap: 14 }}>
      <input type="hidden" name="token" value={token} />
      <label style={{ display: 'grid', gap: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 500 }}>New password</span>
        <input
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={8}
          required
          placeholder="At least 8 characters"
          style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid #d4d4d8', fontSize: 14 }}
        />
      </label>
      <label style={{ display: 'grid', gap: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 500 }}>Confirm password</span>
        <input
          name="confirmPassword"
          type="password"
          autoComplete="new-password"
          minLength={8}
          required
          placeholder="Repeat your password"
          style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid #d4d4d8', fontSize: 14 }}
        />
      </label>
      {state.error ? (
        <div role="alert" style={{ padding: '10px 12px', borderRadius: 8, background: '#fef2f2', color: '#b91c1c', fontSize: 13 }}>
          {state.error}
        </div>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        style={{
          padding: '10px 14px',
          borderRadius: 8,
          border: 'none',
          background: '#18181b',
          color: '#fff',
          fontWeight: 600,
          fontSize: 14,
          cursor: 'pointer',
        }}
      >
        {pending ? 'Activating…' : 'Activate account & sign in'}
      </button>
    </form>
  );
}

export function SignInForm({ next }: { next: string }): ReactNode {
  const [state, action, pending] = useActionState(signInWithPassword, INITIAL);
  return (
    <form action={action} style={{ display: 'grid', gap: 14 }}>
      <input type="hidden" name="next" value={next} />
      <label style={{ display: 'grid', gap: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 500 }}>Work email</span>
        <input
          name="email"
          type="email"
          autoComplete="email"
          required
          placeholder="you@company.com"
          style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid #d4d4d8', fontSize: 14 }}
        />
      </label>
      <label style={{ display: 'grid', gap: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 500 }}>Password</span>
        <input
          name="password"
          type="password"
          autoComplete="current-password"
          required
          placeholder="Enter your password"
          style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid #d4d4d8', fontSize: 14 }}
        />
      </label>
      {state.error ? (
        <div role="alert" style={{ padding: '10px 12px', borderRadius: 8, background: '#fef2f2', color: '#b91c1c', fontSize: 13 }}>
          {state.error}
        </div>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        style={{
          padding: '10px 14px',
          borderRadius: 8,
          border: 'none',
          background: '#18181b',
          color: '#fff',
          fontWeight: 600,
          fontSize: 14,
          cursor: 'pointer',
        }}
      >
        {pending ? 'Signing in…' : 'Sign in to HRMS'}
      </button>
    </form>
  );
}

import type { ReactNode } from 'react';
import { inviteIn, pathAfterSignIn } from '@cog/design-system/sign-in';
import { AcceptInviteForm, SignInForm } from './form';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in · HRMS' };

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const params = await searchParams;
  const rawInvite = params['invite']?.trim() || '';
  const next = pathAfterSignIn(params['next'] ?? '/');
  const inviteToken = rawInvite || inviteIn(next).token || '';

  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        padding: 20,
        background: '#f4f4f5',
        fontFamily: 'system-ui, -apple-system, sans-serif',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 400,
          background: '#fff',
          borderRadius: 14,
          border: '1px solid #e4e4e7',
          padding: 28,
          boxShadow: '0 8px 24px rgba(0,0,0,0.06)',
        }}
      >
        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 12, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#71717a', fontWeight: 600 }}>
            HRMS Portal
          </div>
          <h1 style={{ margin: '4px 0 6px', fontSize: 22, color: '#18181b' }}>
            {inviteToken ? 'Set your password' : 'Welcome back'}
          </h1>
          <p style={{ margin: 0, fontSize: 13, color: '#52525b' }}>
            {inviteToken
              ? 'Create a password to activate your employee account.'
              : 'Sign in with your work email and password.'}
          </p>
        </div>

        {inviteToken ? <AcceptInviteForm token={inviteToken} /> : <SignInForm next={next} />}

        <footer style={{ marginTop: 22, textAlign: 'center', fontSize: 11, color: '#a1a1aa' }}>
          Powered by Construct-O-Genie
        </footer>
      </div>
    </main>
  );
}

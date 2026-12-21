import type { ReactNode } from 'react';
import { inviteIn, pathAfterSignIn } from '@cog/design-system/sign-in';
import { AcceptInviteForm, SignInForm } from './form';

export const metadata = { title: 'Sign in · Construct-O-Genie' };

/**
 * The one screen outside the shell.
 *
 * Detects `?invite=<token>` (directly or nested inside `?next=`) and shows a
 * clean password-setup form with no shared key required. Normal sign-in uses
 * work email + password, with a collapsible fallback for access-key / SSO login.
 */
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactNode> {
  const sp = await searchParams;
  const asked = sp['next'];
  const next = typeof asked === 'string' ? asked : '/';
  const directInvite = typeof sp['invite'] === 'string' && sp['invite'].trim() !== '' ? sp['invite'].trim() : null;
  const nestedInvite = inviteIn(pathAfterSignIn(next)).token;
  const inviteToken = directInvite ?? nestedInvite;

  return (
    <main className="signin">
      <section className="card">
        <div className="card-b">
          <div className="signin-brand">Construct-O-Genie</div>
          <h1>{inviteToken ? 'Accept invitation' : 'Sign in'}</h1>
          <p className="subtitle u-mb-9">
            {inviteToken
              ? 'Set your password to activate your account and sign in.'
              : 'Sign in with your work email and password.'}
          </p>
          {inviteToken ? (
            <AcceptInviteForm token={inviteToken} />
          ) : (
            <SignInForm local={process.env['COG_LOCAL_REVIEW'] === '1'} next={next} />
          )}
        </div>
      </section>
    </main>
  );
}

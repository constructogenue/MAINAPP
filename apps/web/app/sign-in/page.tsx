import type { ReactNode } from 'react';
import { SignInForm } from './form';

export const metadata = { title: 'Sign in · Construct-O-Genie' };

/**
 * The one screen outside the shell.
 *
 * What it asks for depends on how the API is configured, and the app does not
 * know: with `AUTH_PROVIDER=local` the credential is the seeded address, with
 * WorkOS it will be an SSO redirect. Neither is decided here — the app posts
 * whatever was typed and the server says whether it resolves.
 */
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactNode> {
  // the address to go back to afterwards (`proxy.ts`); the action checks it is a path here
  // a repeated `next` arrives as a list, and is nobody's address
  const asked = (await searchParams)['next'];
  const next = typeof asked === 'string' ? asked : '/';
  return (
    <main className="signin">
      <section className="card">
        <div className="card-b">
          <div className="signin-brand">Construct-O-Genie</div>
          <h1>Sign in</h1>
          <p className="subtitle u-mb-9">
            Access your projects, orders and payments.
          </p>
          <SignInForm local={process.env['COG_LOCAL_REVIEW'] === '1'} next={next} />
        </div>
      </section>
    </main>
  );
}

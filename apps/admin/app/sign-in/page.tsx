import type { ReactNode } from 'react';
import { SignInForm } from './form';

export const metadata = { title: 'Sign in · Platform administration' };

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
      <section className="panel">
        <div className="card-b">
          <h1>Platform administration</h1>
          <p className="subtitle u-mb-9">
            Sign in with a platform account.
          </p>
          <SignInForm next={next} />
        </div>
      </section>
    </main>
  );
}

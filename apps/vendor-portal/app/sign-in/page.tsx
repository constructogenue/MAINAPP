import type { ReactNode } from 'react';
import { SignInForm } from './form';

export const metadata = { title: 'Sign in · Vendor portal' };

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
          <h1>Vendor portal</h1>
          <p className="subtitle u-mb-9">
            Sign in to see the orders issued to you.
          </p>
          <SignInForm next={next} />
        </div>
      </section>
    </main>
  );
}

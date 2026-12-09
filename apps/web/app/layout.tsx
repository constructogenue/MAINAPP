import type { ReactNode } from 'react';
import { connection } from 'next/server';
import '@cog/design-system/styles.css';
import { Sprite } from '@cog/design-system';

export const metadata = {
  title: 'Construct-O-Genie',
  description: 'ERP for commercial interior design-build contractors',
};

/**
 * The document, and nothing else.
 *
 * The application chrome — sidebar, top bar, who is signed in — is in
 * `(shell)/layout.tsx`, so the sign-in page can render outside it. A sign-in
 * screen wrapped in navigation for an account that is not signed in is the
 * shape that makes a half-authenticated state look normal.
 */
/**
 * Every page renders per request. The content security policy carries a fresh
 * nonce each time (`proxy.ts`), and Next stamps it on the scripts it renders;
 * a page prerendered at build time would carry none, and under
 * `'strict-dynamic'` would run no script at all.
 */
export default async function RootLayout({ children }: { children: ReactNode }): Promise<ReactNode> {
  await connection();
  return (
    <html lang="en" data-theme="light">
      <body>
        {/* The icon and illustration sprite, once. Every `<use>` on every screen resolves here. */}
        <Sprite />
        {children}
      </body>
    </html>
  );
}

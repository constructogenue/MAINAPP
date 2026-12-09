import type { ReactNode } from 'react';
import { connection } from 'next/server';
import '@cog/design-system/styles.css';
import { Sprite } from '@cog/design-system';

export const metadata = {
  title: 'Client portal',
  description: 'Your project, its progress, and the variations awaiting your signature.',
};

/**
 * The document, and nothing else. The chrome is in the signed-in layout, so the
 * sign-in page does not render inside navigation for an account that is not
 * signed in.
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
    <html lang="en">
      <body>
        {/* The icon and illustration sprite, once. Every `<use>` on every screen resolves here. */}
        <Sprite />
        {children}
      </body>
    </html>
  );
}

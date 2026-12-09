import { NotFoundState } from '@cog/design-system';
import type { ReactNode } from 'react';

/** Nothing at this address, or a page that said so: said inside the shell, so its navigation stays (RPT-F-2). */
export default function NotFound(): ReactNode {
  // drawn below the bar in place of a screen: it is the main landmark, as a screen's content is (CF-RG-91)
  return (
    <main className="p-body">
      <NotFoundState what="This page" backHref="/" backLabel="Go to your projects" />
    </main>
  );
}

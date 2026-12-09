import { NotFoundState } from '@cog/design-system';
import type { ReactNode } from 'react';

/** Nothing at this address, or a page that said so: said inside the shell, so its navigation stays (RPT-F-2). */
export default function NotFound(): ReactNode {
  return <NotFoundState what="This page" backHref="/" backLabel="Go to organisations" />;
}

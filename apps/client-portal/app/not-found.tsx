import { NotFoundState } from '@cog/design-system';
import type { ReactNode } from 'react';

/** A path this app has no page for: its own page, with a way back (RPT-F-2). */
export default function NotFound(): ReactNode {
  return <NotFoundState what="This page" backHref="/" backLabel="Go to your projects" />;
}

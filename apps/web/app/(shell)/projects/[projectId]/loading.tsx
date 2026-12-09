import type { ReactNode } from 'react';
import { PageHeader, Skeleton } from '@cog/design-system';

/**
 * Any page of one project, while it loads (CF-RG-36). The projects list's fallback is `projects/(list)/loading.tsx`, which
 * wraps the list only; this is the one a project's pages stream under, so none of them opens under "All projects" and a
 * table of projects shimmering, as they did when the list's fallback sat at `projects/loading.tsx` and wrapped them all.
 * The header is neutral because the page's own is not known yet; the project's code and name arrive with it.
 */
export default function Loading(): ReactNode {
  return (
    <>
      <PageHeader title="Loading…" />
      <Skeleton columns={[{ label: 'Item' }, { label: 'Detail' }, { label: 'Status' }]} rows={4} />
    </>
  );
}

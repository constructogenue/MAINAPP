import { Suspense, type ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { Skeleton } from '@cog/design-system';
import { DocumentsVault } from './vault';

export const metadata = { title: 'Documents · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

/** The firm's vault — every file, with its project. `vault.tsx` draws it; the project's twin draws the same narrowed. */
export default async function DocumentsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }): Promise<ReactNode> {
  const params = await searchParams;
  // a download the API refused comes back here: the document's own "could not be found", a 404 inside the shell, with the
  // way back to the documents (`not-found.tsx` beside this page; CF-MNY-12)
  if (params['missing'] !== undefined) notFound();
  // the vault's loading state is drawn here, around the vault, and not by a `loading.tsx` beside this page: that one is a
  // boundary around the whole page, so the page began streaming, with a 200, before the check above could say 404 (Next
  // fixes the status once the stream starts)
  return (
    <Suspense fallback={<Skeleton columns={[{ label: 'File' }, { label: 'Attached to' }, { label: 'Registered' }]} />}>
      <DocumentsVault params={params} project={null} />
    </Suspense>
  );
}

import type { ReactNode } from 'react';
import { Skeleton } from '@cog/design-system';

/** The design tab, loading. Overrides the parent project's skeleton. */
export default function Loading(): ReactNode {
  return (
    <>
      <header className="pgh">
        <div className="pgh-t">
          <h1 className="pt">Design</h1>
        </div>
      </header>
      <Skeleton columns={[{ label: 'Item' }, { label: 'Stage' }, { label: 'Version' }]} />
    </>
  );
}

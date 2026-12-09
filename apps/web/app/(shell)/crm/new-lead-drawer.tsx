'use client';

import { useRef, type ReactNode } from 'react';
import { Drawer, Icon } from '@cog/design-system';
import { useOpenedByAddress } from '../../_components/opened-by-address';
import { NewLeadForm } from './forms';

/** The page header's primary action: opens the existing create form in a drawer; `?new=1` opens it too (CF-CRM-13). */
export function NewLeadDrawer({ clientNames }: { clientNames?: readonly string[] } = {}): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useOpenedByAddress(button, 'new-lead');
  return (
    <>
      <button ref={button} data-opens="new-lead" type="button" className="btn primary" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        New lead
      </button>
      <Drawer title="New lead" open={open} onClose={() => setOpen(false)}>
        <NewLeadForm {...(clientNames === undefined ? {} : { clientNames })} />
      </Drawer>
    </>
  );
}

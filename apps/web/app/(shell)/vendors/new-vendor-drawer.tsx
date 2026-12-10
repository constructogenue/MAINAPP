'use client';

import { useRef, type ReactNode } from 'react';
import { Drawer, Icon } from '@cog/design-system';
import { useOpenedByAddress } from '../../_components/opened-by-address';
import { NewVendorForm } from './forms';

export function NewVendorDrawer({ label }: { label: string }): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useOpenedByAddress(button, 'new-vendor');

  return (
    <>
      <button
        ref={button}
        data-opens="new-vendor"
        type="button"
        className="btn primary"
        onClick={() => setOpen(true)}
      >
        <Icon name="plus" />
        Add a {label}
      </button>
      <Drawer title={`Add a ${label}`} open={open} onClose={() => setOpen(false)}>
        <NewVendorForm />
      </Drawer>
    </>
  );
}

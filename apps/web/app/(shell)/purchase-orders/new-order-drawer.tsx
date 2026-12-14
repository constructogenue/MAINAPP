'use client';

import { useRef, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Drawer, Icon } from '@cog/design-system';
import { useOpenedByAddress } from '../../_components/opened-by-address';
import { NewOrderForm } from './forms';

export function NewOrderDrawer({
  vendors,
  projects,
  defaultProjectId,
  projectRequired,
  noOwnProjects,
}: {
  vendors: ReadonlyArray<readonly [string, string]>;
  projects: ReadonlyArray<readonly [string, string]>;
  defaultProjectId?: string | undefined;
  projectRequired: boolean;
  noOwnProjects: boolean;
}): ReactNode {
  const router = useRouter();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useOpenedByAddress(button, 'new-order');

  return (
    <>
      <button
        ref={button}
        data-opens="new-order"
        type="button"
        className="btn primary"
        onClick={() => setOpen(true)}
      >
        <Icon name="plus" />
        Raise PO
      </button>
      <Drawer title="Raise purchase order" sub="Check quantities, vendor rates and GST before creating the draft." open={open} wide onClose={() => setOpen(false)}>
        {vendors.length === 0 ? (
          <div className="stack">
            <p className="muted">
              No active vendor is registered yet. Register a vendor before raising a purchase order.
            </p>
            <Link className="btn primary" href="/vendors?new=1">
              Register a vendor
            </Link>
          </div>
        ) : noOwnProjects ? (
          <p className="muted">
            Ask an administrator to add you to the project team before raising an order.
          </p>
        ) : (
          <NewOrderForm
            vendors={vendors}
            projects={projects}
            projectRequired={projectRequired}
            onCreated={() => {
              setOpen(false);
              router.refresh();
            }}
            {...(defaultProjectId === undefined ? {} : { defaultProjectId })}
          />
        )}
      </Drawer>
    </>
  );
}

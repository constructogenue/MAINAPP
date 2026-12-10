'use client';

import { useRef, type ReactNode } from 'react';
import Link from 'next/link';
import { Drawer, Icon } from '@cog/design-system';
import { useOpenedByAddress } from '../../_components/opened-by-address';
import { RegisterDocumentForm, type RecordChoices } from './forms';

export function NewDocumentDrawer({
  project,
  choices,
}: {
  project?: { readonly id: string; readonly code: string };
  choices?: RecordChoices | null;
}): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useOpenedByAddress(button, 'new-document');

  return (
    <>
      <button
        ref={button}
        data-opens="new-document"
        type="button"
        className="btn primary"
        onClick={() => setOpen(true)}
      >
        <Icon name="plus" />
        Upload
      </button>
      <Drawer title="Upload a file" open={open} onClose={() => setOpen(false)}>
        {project !== undefined ? (
          <RegisterDocumentForm project={project} />
        ) : choices === undefined || choices === null || choices.kinds.length === 0 ? (
          <div className="stack">
            <p className="muted">
              There is no project, purchase order, or vendor to attach a file to yet.
            </p>
            <div className="row">
              <Link className="btn primary" href="/projects?new=1">
                New project
              </Link>
              <Link className="btn" href="/vendors?new=1">
                New vendor
              </Link>
            </div>
          </div>
        ) : (
          <RegisterDocumentForm choices={choices} />
        )}
      </Drawer>
    </>
  );
}

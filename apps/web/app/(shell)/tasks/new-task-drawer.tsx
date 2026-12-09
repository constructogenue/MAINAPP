'use client';

import { useRef, type ReactNode } from 'react';
import { Drawer, Icon } from '@cog/design-system';
import { useOpenedByAddress } from '../../_components/opened-by-address';
import { NewTaskForm } from './forms';

/** The page header's one primary action: a drawer, not an always-open panel; `?new=1` opens it too (CF-CRM-13). */
export function NewTaskDrawer({
  people,
  projects,
  projectId,
}: {
  people: ReadonlyArray<readonly [string, string]>;
  projects: ReadonlyArray<readonly [string, string]>;
  /** The project the quick-create was raised from (`&projectId=`), chosen in the form's Project field (CF-CRM-13). */
  projectId?: string | undefined;
}): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useOpenedByAddress(button, 'new-task');
  return (
    <>
      <button ref={button} data-opens="new-task" type="button" className="btn primary" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        New task
      </button>
      <Drawer title="New task" open={open} onClose={() => setOpen(false)}>
        <NewTaskForm people={people} projects={projects} {...(projectId === undefined ? {} : { projectId })} />
      </Drawer>
    </>
  );
}

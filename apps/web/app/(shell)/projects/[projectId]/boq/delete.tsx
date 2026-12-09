'use client';

import type { ReactNode } from 'react';
import { ActionButton } from '@cog/design-system';
import { deleteBoqLine } from './actions';

/**
 * Remove one line.
 *
 * A form rather than an `onClick`, so it is a POST the server authorises rather
 * than a fetch the browser decides to make. The endpoint answers 404 when the
 * line is not visible — `deleteBOQItem` (`boq.js:339`) returns `{ ok: true }`
 * whatever happened, so deleting nothing and deleting another tenant's line
 * were indistinguishable to the caller.
 */
export function DeleteLineButton({
  projectId,
  itemId,
  line,
}: {
  projectId: string;
  itemId: string;
  /** The line as the table names it: its section and item number. */
  line: string;
}): ReactNode {
  return (
    <ActionButton
      action={deleteBoqLine.bind(null, projectId, itemId)}
      label="Delete"
      pendingLabel="Deleting…"
      className="btn ghost sm"
      confirm={{ title: `Delete ${line}?`, body: 'It cannot be brought back.' }}
    />
  );
}

'use client';

import { useState, type ReactNode } from 'react';
import { Drawer, Form, Icon, Notes } from '@cog/design-system';
import { bulkImportBoqLines } from './actions';

export function BulkImportBoqDrawer({ projectId }: { projectId: string }): ReactNode {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button type="button" className="btn" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        Bulk import (Excel / CSV)
      </button>
      <Drawer title="Bulk import BOQ lines" open={open} onClose={() => setOpen(false)}>
        <p className="muted">
          Paste rows directly from Excel / Google Sheets (tab-separated) or CSV with columns:
          <br />
          <strong>Section, Item No, Description, Unit, Quantity, Client Rate, Cost Rate (optional)</strong>
        </p>
        <Form
          action={bulkImportBoqLines.bind(null, projectId)}
          submitLabel="Import BOQ lines"
          pendingLabel="Importing…"
        >
          <Notes
            name="rows"
            label="Paste BOQ rows"
            rows={8}
            hint="Example: PARTITIONS, 1, 50mm GI Partition Frame, sqft, 4160, 26, 24"
          />
        </Form>
      </Drawer>
    </>
  );
}

'use client';

import type { ReactNode } from 'react';
import { Form, Notes } from '@cog/design-system';
import { postRecordComment } from '../actions/comments';

type DiscussionEntity = 'project' | 'purchase_order' | 'change_order' | 'boq_item';

export function RecordDiscussionForm({
  entityType,
  entityId,
  revalidateTo,
}: {
  entityType: DiscussionEntity;
  entityId: string;
  revalidateTo: string;
}): ReactNode {
  return (
    <Form
      action={postRecordComment.bind(null, entityType, entityId, revalidateTo)}
      submitLabel="Post comment"
      pendingLabel="Posting…"
    >
      <Notes
        name="body"
        label="Add to the discussion"
        rows={2}
        hint="Note a decision, question, or follow-up for the team."
      />
    </Form>
  );
}

import type { ReactNode } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { Empty, Section, indiaDay, load } from '@cog/design-system';
import { apiAsCaller } from '../../lib/api';
import { RecordDiscussionForm } from './record-discussion-form';

type DiscussionEntity = 'project' | 'purchase_order' | 'change_order' | 'boq_item';

/** Per-record discussion thread (`GET` + `POST /api/v1/records/:entityType/:entityId/comments`). */
export async function RecordDiscussion({
  entityType,
  entityId,
  revalidateTo,
}: {
  entityType: DiscussionEntity;
  entityId: string;
  revalidateTo: string;
}): Promise<ReactNode> {
  const comments = await load(await apiAsCaller(), API_ROUTES.recordComments, {
    params: { entityType, entityId },
  });

  if (comments.kind === 'unreachable' || comments.kind === 'refused') return null;

  return (
    <Section
      title="Discussion"
      sub={`${String(comments.data.items.length)} ${comments.data.items.length === 1 ? 'note' : 'notes'} from the team`}
      bare
    >
      {comments.data.items.length === 0 ? (
        <Empty illustration="leads" title="No discussion yet" size="narrow">
          Start a thread to align procurement, site, and finance on this record.
        </Empty>
      ) : (
        <ul className="list">
          {comments.data.items.map((item) => (
            <li key={item.id}>
              <div>
                <strong>{item.authorEmail}</strong> · <span className="muted">{indiaDay(item.createdAt)}</span>
                <p className="u-mt-2 u-mb0">{item.body}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="card-b">
        <RecordDiscussionForm entityType={entityType} entityId={entityId} revalidateTo={revalidateTo} />
      </div>
    </Section>
  );
}

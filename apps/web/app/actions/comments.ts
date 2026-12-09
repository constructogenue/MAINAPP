'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { failed, load, refused, succeeded, text, type ActionState } from '@cog/design-system';
import { apiAsCaller } from '../../lib/api';

type DiscussionEntity = 'project' | 'purchase_order' | 'change_order' | 'boq_item';

/** Post a comment to a record's discussion thread (`project`, `purchase_order`, `change_order`, or `boq_item`). */
export async function postRecordComment(
  entityType: DiscussionEntity,
  entityId: string,
  revalidateTo: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const body = text(form, 'body');
  if (body.length === 0) return failed('Write a comment before posting.');

  const result = await load(await apiAsCaller(), API_ROUTES.addRecordComment, {
    params: { entityType, entityId },
    body: { body },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(revalidateTo);
  return succeeded('Comment posted.');
}

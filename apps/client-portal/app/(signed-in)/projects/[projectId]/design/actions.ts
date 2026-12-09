'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { failed, load, refused, succeeded, text, type ActionState } from '@cog/design-system';
import { apiAsCaller } from '../../../../../lib/api';

/** The client acknowledges the brief issued to them, in their own name (RPT-D-27). */
export async function acknowledgeBrief(
  projectId: string,
  briefId: string,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.clientPortalAcknowledgeBrief, {
    params: { projectId, briefId },
  });
  if (result.kind !== 'ok') return refused(result);
  revalidatePath(`/projects/${projectId}/design`);
  return succeeded('Acknowledged. Thank you.');
}

/** Approve a drawing, or ask for a revision, which says what to change. */
export async function reviewDeliverable(
  projectId: string,
  deliverableId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const decision = text(form, 'decision');
  if (decision !== 'approved' && decision !== 'revision_requested') return failed('Choose a decision.');
  const feedback = text(form, 'feedback');
  if (decision === 'revision_requested' && feedback.length === 0) return failed('Say what to change.');
  const result = await load(await apiAsCaller(), API_ROUTES.clientPortalReviewDeliverable, {
    params: { projectId, deliverableId },
    body: { decision, ...(feedback.length === 0 ? {} : { feedback }) },
  });
  if (result.kind !== 'ok') return refused(result);
  revalidatePath(`/projects/${projectId}/design`);
  return succeeded(decision === 'approved' ? 'Approved.' : 'Revision requested.');
}

/** Approve a selection waiting on the client, or ask for an alternative. */
export async function decideSelection(
  projectId: string,
  selectionId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const decision = text(form, 'decision');
  if (decision !== 'approved' && decision !== 'alternative_requested') return failed('Choose a decision.');
  const note = text(form, 'note');
  const result = await load(await apiAsCaller(), API_ROUTES.clientPortalDecideSelection, {
    params: { projectId, selectionId },
    body: { decision, ...(note.length === 0 ? {} : { note }) },
  });
  if (result.kind !== 'ok') return refused(result);
  revalidatePath(`/projects/${projectId}/design`);
  return succeeded(decision === 'approved' ? 'Approved.' : 'Alternative requested.');
}

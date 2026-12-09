'use server';

import { API_ROUTES } from '@cog/contracts';
import { failed, IDLE, load, optionalText, refused, succeeded, text, type ActionState } from '@cog/design-system';
import { revalidatePath } from 'next/cache';
import { apiAsCaller } from '../../../../../lib/api';
import { revalidateAfter } from '../../../../../lib/revalidate';

export async function addMember(projectId: string, _previous: ActionState, form: FormData): Promise<ActionState> {
  const principalId = text(form, 'principalId');
  if (principalId === '') return failed('Choose who to add.', { principalId: 'Choose who to add.' });
  const designation = optionalText(form, 'designation');
  const result = await load(await apiAsCaller(), API_ROUTES.addProjectMember, {
    params: { projectId },
    body: { principalId, ...(designation === undefined ? {} : { designation }) },
  });
  if (result.kind !== 'ok') return refused(result);
  revalidatePath(`/projects/${projectId}/team`);
  revalidatePath(`/projects/${projectId}`);
  return succeeded('Added to the team.');
}

export async function removeMember(projectId: string, principalId: string, _previous: ActionState, _form: FormData): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.removeProjectMember, { params: { projectId, principalId } });
  revalidateAfter(result, `/projects/${projectId}/team`, `/projects/${projectId}`);
  return result.kind === 'ok' ? IDLE : refused(result);
}

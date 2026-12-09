'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { apiAsCaller } from '../../../lib/api';
import { type ActionState, IDLE, load, refused } from '@cog/design-system';
import { revalidateAfter } from '../../../lib/revalidate';

/**
 * Read state, the caller's only. Both routes scope to the signed-in person on
 * the server, so these send no recipient — there is none to send.
 */
export async function markNotificationRead(id: string, _previous: ActionState, _form: FormData): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.markNotificationRead, { params: { id } });
  if (result.kind === 'unreachable') return refused(result);
  revalidateAfter(result, ['/', 'layout']);
  return result.kind === 'ok' ? IDLE : refused(result);
}

export async function markAllNotificationsRead(_previous: ActionState, _form: FormData): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.markAllNotificationsRead, {});
  if (result.kind === 'unreachable') return refused(result);
  revalidateAfter(result, ['/', 'layout']);
  return result.kind === 'ok' ? IDLE : refused(result);
}

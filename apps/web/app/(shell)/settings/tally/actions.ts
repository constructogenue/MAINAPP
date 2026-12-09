'use server';

import { API_ROUTES } from '@cog/contracts';
import { load, refused, succeeded, text, type ActionState } from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { revalidateAfter } from '../../../../lib/revalidate';

/**
 * Issue a key for the Tally connector (RPT-A-3). Its plaintext is in this answer once: the server keeps only its prefix and
 * hash, so the sentence says to copy it now.
 */
export async function issueConnectorKey(_previous: ActionState, form: FormData): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.issueConnectorKey, { body: { label: text(form, 'label') } });
  revalidateAfter(result, '/settings/tally');
  if (result.kind !== 'ok') return refused(result);
  return succeeded(`Key ${result.data.key.prefix} issued. Copy it now, into the connector's set-up; it is not shown again: ${result.data.plaintext}`);
}

/** Revoke a key: the connector holding it is refused from its next call. */
export async function revokeConnectorKey(keyId: string, _previous: ActionState, _form: FormData): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.revokeConnectorKey, { params: { keyId } });
  revalidateAfter(result, '/settings/tally');
  if (result.kind !== 'ok') return refused(result);
  return succeeded(result.data.revoked ? 'Revoked. The connector holding it is refused from its next call.' : 'That key was already revoked.');
}

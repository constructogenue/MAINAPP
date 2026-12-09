import type { Loaded } from '@cog/design-system';

/** An id the API could hold: a uuid, in any case. Anything else is not a record, and is not sent. */
export const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The record a list's address names (`?bill=`, `?payment=`, `?invoice=`, `?holding=`), read by its id when the drawn page
 * does not hold it (CF-MNY-08): wherever the list's filter and pages put it, it opens. `null` when there is none to open:
 * an id that cannot be one (never sent), one the API answers not found (another tenant's, or outside the caller's projects),
 * or one `keep` refuses (inside a project, another project's record is not this project's). Any other refusal, and an API
 * that did not answer, are passed on for the page to say.
 */
export async function openedById<T>(
  id: string,
  read: () => Promise<Loaded<T>>,
  keep: (record: T) => boolean = () => true,
): Promise<Loaded<T | null>> {
  if (!RECORD_ID.test(id)) return { kind: 'ok', data: null };
  const answer = await read();
  if (answer.kind === 'refused') return answer.error.code === 'NOT_FOUND' ? { kind: 'ok', data: null } : answer;
  if (answer.kind !== 'ok') return answer;
  return keep(answer.data) ? answer : { kind: 'ok', data: null };
}

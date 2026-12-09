import { revalidatePath } from 'next/cache';
import type { Loaded } from '@cog/design-system';

/**
 * After a refusal that says the record moved since the page read it (a CONFLICT), read the page again: its data and the
 * version it names become current, so a retry acts on what is there now rather than being refused again and again
 * until a manual reload (CF-PRJ-26, CF-PTL-10). The refusal stays on the form. A field the person typed in keeps what
 * they typed; one they did not touch shows the newer value. Nothing happens for any other refusal.
 */
export function rereadOnConflict(result: Loaded<unknown>, path: string, type?: 'layout' | 'page'): void {
  if (result.kind === 'refused' && result.error.code === 'CONFLICT') {
    if (type === undefined) revalidatePath(path);
    else revalidatePath(path, type);
  }
}

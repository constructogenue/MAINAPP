'use server';

import type { RecordKind } from '@cog/contracts';
import { apiAsCaller } from '../../lib/api';
import { noteOpened } from '../../lib/opened';
import { rememberProject } from './preferences';

/** What a record page says it is, for the shell's Recent (CF-RG-10). */
export interface Opened {
  readonly kind: RecordKind;
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly href: string;
  readonly projectId: string | null;
}

/**
 * A record was opened, in a browser (`NoteOpened`): noted in Recent, and a project kept as the one opened last. Asked from the
 * page once it is on the screen, never while it is drawn on the server: a server render is also a prefetch of a link nobody
 * followed, and a trail written then would list what was never opened.
 */
export async function noteOpenedInBrowser(opened: Opened): Promise<void> {
  const client = await apiAsCaller();
  await Promise.all([
    noteOpened(client, opened),
    opened.kind === 'project' ? rememberProject(opened.id).catch(() => undefined) : null,
  ]);
}

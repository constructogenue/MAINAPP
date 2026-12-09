import { API_ROUTES, type ApiClient, type RecordKind } from '@cog/contracts';
import { load } from '@cog/design-system';

/**
 * What a record page notes when it opens, from the browser (`NoteOpened`): the shell's Recent list reads it back (CF-RG-10). Best-effort, and said so here
 * rather than in each page: a trail that cannot be written must never take the page that is being read down, so a refusal,
 * an unreachable API or a body the two sides disagree about are all swallowed.
 */
export async function noteOpened(
  client: ApiClient,
  opened: { kind: RecordKind; id: string; title: string; subtitle: string; href: string; projectId: string | null },
): Promise<void> {
  try {
    await load(client, API_ROUTES.recordOpened, {
      body: { ...opened, title: opened.title.slice(0, 200), subtitle: opened.subtitle.slice(0, 300) },
    });
  } catch {
    // a trail that did not take is a trail with a gap, not a page that failed
  }
}

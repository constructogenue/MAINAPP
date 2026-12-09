import { revalidatePath } from 'next/cache';
import { identifiesNobody, type Loaded } from '@cog/design-system';

/** A page to redraw: its path, or its path with the kind `revalidatePath` takes (`'page'` for a dynamic route, `'layout'`). */
export type Redraw = string | readonly [path: string, type: 'page' | 'layout'];

/**
 * Redraw these pages as an action's answer (N-12). Not when the API was not reached: nothing changed, and the page is not what
 * is stale. Not when the request identified nobody (an ended session): the redraw runs the shell's layout, which sends a
 * request with no session to sign in, and a redirect answering an action crashes the page and loses what was typed; the
 * refusal says the session ended, beside the form. Any other answer redraws, a refusal included, because a page gone stale is
 * usually why it was refused.
 */
export function revalidateAfter(result: Loaded<unknown>, ...pages: readonly Redraw[]): void {
  if (result.kind === 'unreachable' || identifiesNobody(result)) return;
  for (const page of pages) {
    if (typeof page === 'string') revalidatePath(page);
    else revalidatePath(page[0], page[1]);
  }
}

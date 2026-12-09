'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES, type UpdatePreferencesInput } from '@cog/contracts';
import { type ActionState, failed, IDLE, load, refused } from '@cog/design-system';
import { apiAsCaller } from '../../lib/api';

/**
 * A person's preferences are written here and nowhere else: one write per
 * change, to the server, never to the browser (COMPONENT-MAP §6). Each action
 * sends only the key that changed; the server merges it into the document
 * and every later request reads the whole. What the shell remembers by itself
 * (a fold, the last project) fails quietly: it simply does not stick, and the
 * next request draws what the server holds. What a person pressed a control for
 * says whether it took.
 */
async function write(change: UpdatePreferencesInput): Promise<boolean> {
  return (await load(await apiAsCaller(), API_ROUTES.updatePreferences, { body: change })).kind === 'ok';
}

/** The sections this person opened and left open; the collapse is kept as it was. */
export async function rememberOpen(open: readonly string[], collapsed: boolean): Promise<void> {
  await write({ sidebar: { collapsed, open: [...open] } });
}

/** The sidebar collapsed to its rail, or open. The sections are kept as they were. */
export async function rememberCollapse(collapsed: boolean, open: readonly string[]): Promise<void> {
  // redrawn only when it took, as `setSingleKeyShortcuts` is: a write refused for want of a session would otherwise redraw
  // the shell's layout, whose redirect to sign in, answering this action, crashes the page (N-12)
  if (await write({ sidebar: { collapsed, open: [...open] } })) revalidatePath('/', 'layout');
}

/** The project opened last, for the switcher's Recent when the trail is empty. */
export async function rememberProject(projectId: string | null): Promise<void> {
  await write({ lastProjectId: projectId });
}

/** WCAG 2.1.4: single-key shortcuts on or off. A setting asked for by name, so it says whether it took. */
export async function setSingleKeyShortcuts(on: boolean): Promise<boolean> {
  const saved = await write({ singleKeyShortcuts: on });
  if (saved) revalidatePath('/', 'layout');
  return saved;
}

/** The column choice on one list, or its default when `columns` is null. */
export async function rememberColumns(listKey: string, columns: readonly string[] | null, path: string): Promise<ActionState> {
  const client = await apiAsCaller();
  const current = await load(client, API_ROUTES.preferences, {});
  if (current.kind !== 'ok') return refused(current);
  const all: Record<string, string[]> = { ...current.data.columns };
  if (columns === null) delete all[listKey];
  else all[listKey] = [...columns];
  const saved = await load(client, API_ROUTES.updatePreferences, { body: { columns: all } });
  if (saved.kind !== 'ok') return refused(saved);
  revalidatePath(path);
  return IDLE;
}

/** A starred view or report, on or off. */
export async function star(kind: 'view' | 'report', id: string, on: boolean, path: string, _previous: ActionState, _form: FormData): Promise<ActionState> {
  const client = await apiAsCaller();
  const current = await load(client, API_ROUTES.preferences, {});
  if (current.kind !== 'ok') return refused(current);
  const key = kind === 'view' ? 'starredViews' : 'starredReports';
  const have = current.data[key].filter((x) => x !== id);
  const saved = await load(client, API_ROUTES.updatePreferences, { body: { [key]: on ? [...have, id] : have } });
  if (saved.kind !== 'ok') return refused(saved);
  revalidatePath(path);
  return IDLE;
}

/**
 * The column control's own action, bound to the list's base address: the
 * form posts the list key and the columns ticked, or `reset` for the default.
 */
export async function chooseColumns(base: string, _previous: ActionState, form: FormData): Promise<ActionState> {
  const listKey = String(form.get('list') ?? '');
  if (listKey === '') return failed('Those columns could not be read. Reload and try again.');
  const reset = form.get('reset') === '1';
  const columns = form.getAll('column').map(String);
  return rememberColumns(listKey, reset ? null : columns, base);
}

import type { QuickCreateResponse } from '@cog/contracts';

/** What the New menu offers here. An item that needs a project is drawn only inside one (`needsProject`, ADR-0018). */
export function creatableFor(quickCreate: QuickCreateResponse | null, projectId: string | null): QuickCreateResponse['groups'] {
  return (quickCreate?.groups ?? [])
    .map((g) => ({ ...g, items: g.items.filter((i) => i.needsProject !== true || projectId !== null) }))
    .filter((g) => g.items.length > 0);
}

/**
 * Where a quick-create item goes from this page. The server's address keeps `[projectId]` for an item that belongs to a
 * project (the layout reads the menu once, for every page); inside a project it is that project, and at the firm level
 * the item that has no firm page of its own sends the person to choose one. An item whose page takes the project as a
 * query (`/tasks?new=1`) carries it as `projectId` (CF-CRM-13).
 */
export function quickHref(item: { readonly key: string; readonly href: string; readonly projectScoped: boolean }, projectId: string | null): string {
  if (item.href.includes('[projectId]')) return projectId === null ? `/projects?new=${item.key}` : item.href.replace('[projectId]', projectId);
  if (projectId === null || !item.projectScoped || item.href.includes('projectId=')) return item.href;
  return `${item.href}${item.href.includes('?') ? '&' : '?'}projectId=${projectId}`;
}

import type { Context } from 'hono';

/**
 * The projects a staff caller reaches (ADR-0018, RPT-C-13).
 *
 * `all`: the caller's role holds `see_all_projects`. Otherwise `ids` are the projects whose team the caller is on,
 * and nothing else is theirs to read or change. Decided once per request by the host's `authorize`, from the caller's
 * entitlements and `projects.project_members`, before any handler runs; a handler never decides it.
 */
export type ProjectScope = { readonly all: true } | { readonly all: false; readonly ids: readonly string[] };

export const EVERY_PROJECT: ProjectScope = { all: true };

/** The key `authorize` sets the scope under. */
export const CTX_PROJECT_SCOPE = 'cog.projectScope' as const;

export function setProjectScope(c: Context, scope: ProjectScope): void {
  c.set(CTX_PROJECT_SCOPE, scope);
}

/**
 * The caller's scope, inside a handler that lists across projects.
 *
 * Throws rather than defaulting to every project: a list route reached without `authorize` having decided the scope
 * is mounted wrongly, and answering it with every project is the leak this exists to close.
 */
export function projectScopeOf(c: Context): ProjectScope {
  const scope = c.get(CTX_PROJECT_SCOPE) as ProjectScope | undefined;
  if (scope === undefined) throw new Error('a project-scoped list ran before authorize set the caller’s project scope');
  return scope;
}

/**
 * The project a document being registered belongs to, decided by the composition root from the record it is filed on
 * (O-08; `workflow.documents.project_id`, 0105). `null`: on no project. Absent: nobody decided, which a route mounted
 * without the host's step meets.
 */
export const CTX_FILED_PROJECT = 'cog.filedProject' as const;

export function setFiledProject(c: Context, projectId: string | null): void {
  c.set(CTX_FILED_PROJECT, projectId);
}

export function filedProjectOf(c: Context): string | null | undefined {
  return c.get(CTX_FILED_PROJECT) as string | null | undefined;
}

/** Does the scope reach this project? */
export function reaches(scope: ProjectScope, projectId: string): boolean {
  return scope.all || scope.ids.includes(projectId);
}

/**
 * The scope as one SQL parameter: `null` for every project, or the ids. A query filters with
 * `($n::uuid[] IS NULL OR <alias>.project_id = ANY($n::uuid[]))`, so one statement serves both.
 */
export function scopeParam(scope: ProjectScope): string[] | null {
  return scope.all ? null : [...scope.ids];
}

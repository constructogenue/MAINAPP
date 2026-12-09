import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { HTTP_STATUS } from '@cog/contracts';
import { txOf, requestIdFor } from '@cog/service-kit';
import { findPrincipalOfKind, loadEntitlements, loadPrincipalRoles } from '@cog/identity';
import { projectsFor } from '@cog/projects';
import { taskAssignment } from '@cog/workflow';

/**
 * A task is assigned to a staff member (CF-NEW-04).
 *
 * The Tasks screen offered vendor and client portal logins in "Assign to", and the route took any principal id: a
 * task for a portal login is a task nobody inside the firm will see. The screen now offers only colleagues
 * (`/shell/colleagues`); this is the rule on the server, which a hand-made request meets as well. Workflow owns tasks
 * and may not import identity, so the composition root checks the assignee before the handler runs: an id that is
 * not an enabled staff login of this tenant is refused on the field, as a validation failure, and nothing is written.
 *
 * Only a well-formed body is examined; anything else is the handler's own validation to answer.
 *
 * A task on a project goes to someone who reaches that project (ADR-0018): for a login that reaches only its own, a task
 * on another is one it could neither list nor open, which is the same task nobody will see.
 *
 * Both rules are judged when the assignee is CHOSEN, not while one stands (CF-CRM-18): a task keeps showing who it is
 * assigned to after they are disabled or leave the team, and an edit that leaves them assigned is not refused for it.
 */
export function staffAssignee(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'POST' && c.req.method !== 'PATCH') return next();
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = z.object({ assignedTo: z.uuid(), projectId: z.uuid().optional() }).safeParse(body);
    if (!parsed.success) return next();
    const tx = txOf(c);
    const taskId = c.req.param('taskId');
    const current = taskId === undefined || !z.uuid().safeParse(taskId).success ? null : await taskAssignment(tx, taskId);
    if (current !== null && current.assignedTo === parsed.data.assignedTo) return next();

    const assignee = await findPrincipalOfKind(tx, 'staff', parsed.data.assignedTo);
    if (assignee === null || assignee.disabled) return refuse(c);
    const projectId = current === null ? parsed.data.projectId : current.projectId;
    if (projectId !== undefined && projectId !== null) {
      const { actions } = await loadEntitlements(tx, await loadPrincipalRoles(tx, parsed.data.assignedTo));
      if (!actions.includes('see_all_projects') && !(await projectsFor(tx, parsed.data.assignedTo)).includes(projectId)) {
        return refuse(c, 'That person is not on this project’s team, so they could not open the task. Put them on the team first.');
      }
    }
    return next();
  };
}

function refuse(c: Context, reason = 'A task is assigned to someone in the firm: a staff login that is not disabled.'): Response {
  return c.json(
    {
      code: 'VALIDATION_FAILED' as const,
      message: 'Some of the submitted values are not valid.',
      requestId: requestIdFor(c),
      details: [{ path: 'assignedTo', reason }],
    },
    HTTP_STATUS.VALIDATION_FAILED as 400,
  );
}

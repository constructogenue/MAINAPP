import { ShownRefusal } from '@cog/service-kit';
import { naturalOrder } from './change-orders.js';
import type { TxLike } from './project-team.js';

/**
 * What a tax invoice may say it bills (J-15-INV): a milestone of its own project, or a variation on it the client signed off,
 * and not both. Asked by the composition root before the invoice is raised, as finance may not read this service's tables;
 * a refusal names the field, in the words the form shows.
 */
export async function assertBillableOnProject(
  tx: TxLike,
  projectId: string,
  bills: { readonly milestoneId?: string | null | undefined; readonly changeOrderId?: string | null | undefined },
): Promise<void> {
  const milestoneId = bills.milestoneId ?? null;
  const changeOrderId = bills.changeOrderId ?? null;
  if (milestoneId !== null && changeOrderId !== null) {
    throw new ShownRefusal('VALIDATION_FAILED', 'An invoice bills one milestone or one variation, not both.', [
      { path: 'changeOrderId', reason: 'An invoice bills one milestone or one variation, not both.' },
    ]);
  }
  if (milestoneId !== null) {
    const [on] = await tx.query<{ id: string }>(`SELECT id FROM projects.delivery_milestones WHERE id = $1 AND project_id = $2`, [milestoneId, projectId]);
    if (on === undefined) {
      throw new ShownRefusal('VALIDATION_FAILED', 'That milestone is not on this project.', [{ path: 'milestoneId', reason: 'That milestone is not on this project.' }]);
    }
  }
  if (changeOrderId !== null) {
    const [on] = await tx.query<{ state: string }>(`SELECT state FROM projects.change_orders WHERE id = $1 AND project_id = $2`, [changeOrderId, projectId]);
    if (on === undefined) {
      throw new ShownRefusal('VALIDATION_FAILED', 'That variation is not on this project.', [{ path: 'changeOrderId', reason: 'That variation is not on this project.' }]);
    }
    if (on.state !== 'client_approved') {
      throw new ShownRefusal('VALIDATION_FAILED', 'Only a variation the client has signed off is billed.', [
        { path: 'changeOrderId', reason: 'Only a variation the client has signed off is billed.' },
      ]);
    }
  }
}

/**
 * What a tax invoice on this project may bill (J-15-INV): its milestones, in the order they are planned to finish, and the
 * variations on it the client signed off, in the order the Variations page lists them (`naturalOrder`: VO-2 before VO-10). Read for the person raising the invoice, who need not
 * see the project's other pages: the same two kinds `assertBillableOnProject` takes. Whether the firm keeps milestones is the
 * composition root's to say.
 */
export async function billablesOfProject(
  tx: TxLike,
  projectId: string,
): Promise<{ milestones: Array<{ id: string; name: string }>; variations: Array<{ id: string; number: string; title: string }> }> {
  const milestones = await tx.query<{ id: string; name: string }>(
    `SELECT id::text AS id, name FROM projects.delivery_milestones WHERE project_id = $1 ORDER BY planned_finish NULLS LAST, name, id`,
    [projectId],
  );
  const variations = await tx.query<{ id: string; number: string; title: string }>(
    `SELECT id::text AS id, number, title FROM projects.change_orders WHERE project_id = $1 AND state = 'client_approved'
      ORDER BY ${naturalOrder('number')}, id`,
    [projectId],
  );
  return { milestones, variations };
}

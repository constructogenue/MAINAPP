import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@cog/contracts';
import type { TxLike } from './boq-writes.js';
import { assertProjectOpen } from './project-guard.js';

/**
 * GFC drawings.
 *
 * **A drawing points at a document in the vault, or at nothing.** There is no
 * URL column, which is what makes GFC-01 and GFC-02 unrepresentable rather than
 * merely discouraged:
 *
 *   * `DesignView.js:117` invents
 *     `https://luxeworx-vault.s3.amazonaws.com/gfc/<no>.pdf` when no file was
 *     chosen — one tenant's bucket, and a link to a file that may not exist.
 *   * `DesignView.js:87-100` base64-encodes a chosen file into that same field.
 *
 * **Superseding is inserting the next revision, not editing the last one.**
 * `createGFCDrawing` (`change-orders.js:146`) updates every row matching
 * `LOWER(project) = LOWER(?)` to `'Superseded'` — a project matched by name
 * (GFC-03) — and then inserts. Here the project is an id and a partial unique
 * index allows exactly one active revision per drawing number.
 */

const UNIQUE_VIOLATION = '23505';
const FK_VIOLATION = '23503';

export class DrawingRefused extends Error {
  override readonly name = 'DrawingRefused';
}

export class DrawingNotFound extends Error {
  override readonly name = 'DrawingNotFound';
}

export interface Drawing {
  readonly id: string;
  readonly projectId: string;
  readonly drawingNo: string;
  readonly title: string;
  readonly category: string;
  readonly revision: string;
  readonly status: string;
  readonly documentId: string | null;
  readonly uploadedBy: string;
}

type Row = {
  id: string;
  project_id: string;
  drawing_no: string;
  title: string;
  category: string;
  revision: string;
  status: string;
  document_id: string | null;
  uploaded_by: string;
};

const COLUMNS = `id, project_id, drawing_no, title, category, revision, status,
                 document_id, uploaded_by`;

function toDrawing(r: Row): Drawing {
  return {
    id: r.id,
    projectId: r.project_id,
    drawingNo: r.drawing_no,
    title: r.title,
    category: r.category,
    revision: r.revision,
    status: r.status,
    documentId: r.document_id,
    uploadedBy: r.uploaded_by,
  };
}

/** A drawing as its project's list shows it, with where its file is (O-09, `drawingFile` in the contract). */
export interface ListedDrawing extends Drawing {
  readonly file: 'none' | 'on_project' | 'elsewhere' | 'missing';
}

export async function listDrawings(tx: TxLike, projectId: string): Promise<ListedDrawing[]> {
  // the vault's row, read here as the issue check reads it: a file filed elsewhere before a drawing could name only its
  // project's is a link its people would be refused
  const rows = await tx.query<Row & { file: ListedDrawing['file'] }>(
    `SELECT g.id, g.project_id, g.drawing_no, g.title, g.category, g.revision, g.status, g.document_id, g.uploaded_by,
            CASE WHEN g.document_id IS NULL THEN 'none'
                 WHEN w.id IS NULL THEN 'missing'
                 WHEN w.project_id = g.project_id THEN 'on_project'
                 ELSE 'elsewhere' END AS file
       FROM projects.gfc_drawings g
       LEFT JOIN workflow.documents w ON w.tenant_id = g.tenant_id AND w.id = g.document_id
      WHERE g.project_id = $1 ORDER BY g.drawing_no, g.revision`,
    [projectId],
  );
  return rows.map((r) => ({ ...toDrawing(r), file: r.file }));
}

export interface IssueDrawingInput {
  readonly projectId: string;
  readonly drawingNo: string;
  readonly title: string;
  readonly category?: string | undefined;
  readonly revision: string;
  readonly documentId?: string | undefined;
}

/**
 * Issue a revision.
 *
 * Any existing active revision of the same drawing number is superseded first,
 * **in the same transaction** — the middleware opened one, so the supersede and
 * the insert land together or neither does. The legacy issues both statements
 * loose (`change-orders.js:146`, `:152`), so a failure between them leaves two
 * active revisions or none.
 */
export async function issueDrawing(
  tx: TxLike,
  ctx: TenantContext,
  input: IssueDrawingInput,
): Promise<Drawing> {
  await assertProjectOpen(tx, input.projectId);
  if (input.documentId !== undefined) {
    // The vault is another service's table, so there is no foreign key. Checked
    // here instead, and a bad id is refused rather than stored dangling. A file of
    // another project is refused too: the drawing's link opens it for this
    // project's people, who could not reach that one (O-09).
    const docs = await tx.query<{ id: string; project_id: string | null }>(
      `SELECT id, project_id FROM workflow.documents WHERE id = $1`,
      [input.documentId],
    );
    if (docs[0] === undefined) {
      throw new DrawingRefused('that document does not exist in this organisation');
    }
    if (docs[0].project_id !== input.projectId) {
      throw new DrawingRefused('that document is not one of this project’s files');
    }
  }

  await tx.query(
    `UPDATE projects.gfc_drawings
        SET status = 'superseded'
      WHERE project_id = $1 AND drawing_no = $2 AND status = 'active'`,
    [input.projectId, input.drawingNo],
  );

  const id = randomUUID();
  try {
    await tx.query(
      `INSERT INTO projects.gfc_drawings
         (tenant_id, id, project_id, drawing_no, title, category, revision,
          document_id, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        ctx.tenantId,
        id,
        input.projectId,
        input.drawingNo,
        input.title,
        input.category ?? 'architectural',
        input.revision,
        input.documentId ?? null,
        ctx.principal.id,
      ],
    );
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === UNIQUE_VIOLATION) {
      throw new DrawingRefused(
        `revision ${input.revision} of ${input.drawingNo} already exists on this project`,
      );
    }
    if (code === FK_VIOLATION) {
      throw new DrawingRefused('that project does not exist in this organisation');
    }
    throw error;
  }

  const rows = await tx.query<Row>(`SELECT ${COLUMNS} FROM projects.gfc_drawings WHERE id = $1`, [
    id,
  ]);
  return toDrawing(rows[0]!);
}

/**
 * Withdraw a drawing. Not a delete: an issued drawing was on site. Another
 * project's drawing is not found: the URL's project is checked, not just the id.
 */
export async function withdrawDrawing(tx: TxLike, projectId: string, id: string): Promise<Drawing> {
  await assertProjectOpen(tx, projectId);
  const rows = await tx.query<Row>(
    `UPDATE projects.gfc_drawings SET status = 'withdrawn'
      WHERE id = $1 AND project_id = $2 AND status = 'active'
    RETURNING ${COLUMNS}`,
    [id, projectId],
  );
  const row = rows[0];
  if (row === undefined) {
    // told apart (CF-RG-88): a drawing of this project no longer current is a conflict with its state, any other id is not
    // found. Only the current revision is withdrawn, as the screen offers it only there: a superseded one is already out of
    // use, and withdrawing it would lose the record that a later revision replaced it
    const there = await tx.query<{ status: string }>(
      `SELECT status FROM projects.gfc_drawings WHERE id = $1 AND project_id = $2`,
      [id, projectId],
    );
    if (there[0]?.status === 'withdrawn') throw new DrawingRefused('That drawing is already withdrawn.');
    if (there[0]?.status === 'superseded') {
      throw new DrawingRefused('That revision was superseded by a later one. Only the current revision can be withdrawn.');
    }
    throw new DrawingNotFound(`no such drawing: ${id}`);
  }
  return toDrawing(row);
}

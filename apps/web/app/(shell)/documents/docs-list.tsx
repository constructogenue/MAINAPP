'use client';

import { useId, useRef, useState, useTransition, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { BulkBar, Icon, formatBytes, ListFrame, Notice, RefusalLink, indiaDay, useRowSelection, type RefusalTarget } from '@cog/design-system';
import { bulkDeleteDocuments } from './actions';

export interface DocRow {
  readonly id: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly entityType: string;
  readonly entityId: string;
  readonly createdAt: string;
  /** The project's code at the firm level; null inside a project, or for a file with none. */
  readonly projectCode: string | null;
  /** The code of the project the record is, where the record is a project and its code is known: drawn alone, in place of its id (J-15 e). */
  readonly entityCode?: string | null;
}

/**
 * The vault list — `docs/design/06-projects.html`'s "Project · Documents"
 * frame, `.docs.sel` with a checkbox column and a bulk bar. A client island
 * for `useRowSelection`, same reason `OrdersTable` and the BOQ `LinesTable`
 * are: nothing here fetches, `rows` is what `page.tsx` already loaded.
 *
 * No row "opens" anything — there is no per-document detail page — so
 * `useRowSelection` runs with no `onOpen`. The file name is the download: it
 * links to `/documents/<id>/download`, which needs a session and redirects to
 * a signed URL minted for that click. A permanent, session-free URL to a
 * document is VAULT-01, and none appears here.
 */
/**
 * `mayDelete`: the person holds "Delete documents" (`delete_document`), the power the server checks; without it no
 * Delete is drawn (CF-MNY-04). Delete asks first, and a refusal is said, not dropped.
 */
export function DocsList({ rows, mayDelete }: { rows: readonly DocRow[]; mayDelete: boolean }): ReactNode {
  const [pending, startTransition] = useTransition();
  // the refusal, and how many of the chosen files went before it (a bulk delete stops at the first refusal)
  const [refusal, setRefusal] = useState<{ message: string; deleted: number; link?: RefusalTarget } | null>(null);
  // the confirmation is a modal dialog (the plan's T-DOC-033): the page behind it cannot be used until it is answered
  const confirm = useRef<HTMLDialogElement>(null);
  const confirmTitle = useId();
  // the safe answer has the focus when the question opens: Enter keeps the files
  const keep = useRef<HTMLButtonElement>(null);
  const ids = rows.map((r) => r.id);
  const selection = useRowSelection(ids);

  return (
    <ListFrame>
      <ul className="docs sel">
        {rows.map((row) => {
          // `rowProps` is documented for a `<tr>`; every field but `ref` and
          // `onKeyDown` is a plain HTML attribute that works the same on an
          // `<li>`. Both of those only ever touch generic `HTMLElement`
          // members (`.focus()`, `.key`) internally, so the casts below are
          // safe — this is a list, not a table, and there is no
          // table-row-shaped element the design gives it instead.
          const { ref, onKeyDown, ...rest } = selection.rowProps(row.id, row.fileName);
          return (
            <li
              key={row.id}
              {...(selection.selected.has(row.id) ? { className: 'picked' } : {})}
              {...rest}
              ref={(node) => {
                ref(node as unknown as HTMLTableRowElement | null);
              }}
              onKeyDown={(event: ReactKeyboardEvent<HTMLLIElement>) => {
                onKeyDown(event as unknown as ReactKeyboardEvent<HTMLTableRowElement>);
              }}
            >
              {/* the label is the checkbox's hit area: a tap target of the control's size on a phone */}
              <label className="hit">
                <input
                  type="checkbox"
                  aria-label={`Select ${row.fileName}`}
                  checked={selection.selected.has(row.id)}
                  onChange={() => selection.toggle(row.id)}
                />
              </label>
              <Icon name="doc" />
              <div>
                {/* a link minted per click: the route asks the API for a two-minute signed URL */}
                <b>
                  <a href={`/documents/${row.id}/download`}>{row.fileName}</a>
                </b>
                <small>
                  {row.contentType} · {formatBytes(row.sizeBytes)} ·{' '}
                  {row.entityType === 'project' && row.entityCode != null ? row.entityCode : `${row.entityType} ${row.entityId.slice(0, 8)}`}
                  {row.projectCode === null || (row.entityType === 'project' && row.entityCode != null) ? '' : ` · ${row.projectCode}`}
                </small>
              </div>
              <span>{indiaDay(row.createdAt)}</span>
            </li>
          );
        })}
      </ul>

      {refusal === null ? null : (
        <Notice tone="bad" title={refusal.deleted === 0 ? 'Not deleted' : `${String(refusal.deleted)} deleted, then stopped`}>
          {refusal.message}
          <RefusalLink link={refusal.link} />
        </Notice>
      )}
      {mayDelete ? (
        <BulkBar count={selection.selected.size} onClear={selection.clear} clearLabel="Clear selection">
          <button
            type="button"
            className="btn sm danger"
            disabled={pending}
            onClick={() => {
              setRefusal(null);
              confirm.current?.showModal();
              keep.current?.focus();
            }}
          >
            {pending ? 'Deleting…' : 'Delete'}
          </button>
        </BulkBar>
      ) : null}
      {mayDelete ? (
        <dialog ref={confirm} className="help" role="alertdialog" aria-labelledby={confirmTitle}>
          <div className="card-b">
            <h2 id={confirmTitle}>Delete {selection.selected.size === 1 ? 'this file' : `these ${String(selection.selected.size)} files`}?</h2>
            <p className="muted">The stored copy is removed too, and it cannot be brought back.</p>
            <div className="actions">
              <button
                type="button"
                className="btn danger"
                disabled={pending}
                onClick={() => {
                  const chosen = [...selection.selected];
                  confirm.current?.close();
                  startTransition(async () => {
                    const result = await bulkDeleteDocuments(chosen);
                    setRefusal(
                      result.refusal === null
                        ? null
                        : { message: result.refusal, deleted: result.deleted, ...(result.link === undefined ? {} : { link: result.link }) },
                    );
                    selection.clear();
                  });
                }}
              >
                Delete
              </button>
              <button type="button" className="btn" ref={keep} onClick={() => confirm.current?.close()}>
                Keep them
              </button>
            </div>
          </div>
        </dialog>
      ) : null}
    </ListFrame>
  );
}


'use client';

import { Children, createContext, isValidElement, useContext, useEffect, useRef, type ReactNode } from 'react';
import { BulkBar } from './list.js';
import { useRowSelection, type RowSelection } from './row-selection.js';
import { Icon } from './sprite.js';

/**
 * The rows of a list, as the one client island a list needs: the keyboard
 * model (13-decisions, "Keyboard" — a table is one tab stop, ↑↓ move the row,
 * Enter opens it, Space selects, Shift+↑↓ extends, Ctrl+A selects the page)
 * and the click that opens a row's record. Everything else on the list — the
 * toolbar, the head, the pager — is server-rendered around this.
 *
 * A row opens by NAVIGATING to its `href` — the list's address plus the
 * record's key (`?order=…`), or the full page — never by a click handler
 * that shows something the address does not name. The cells arrive already
 * rendered; nothing here formats, counts or decides.
 *
 * Each cell carries the design's `data-p` (1 identity · 2 decision · 3 the
 * second line · 4 drops) so the stylesheet can stack the row on a phone; the
 * identity is the row's link, and the row's own actions are also drawn under
 * a kebab that only the stacked row shows.
 */
export interface RowCell {
  readonly cell: ReactNode;
  readonly className: string;
  /** The design's priority for this cell on a phone. */
  readonly p?: 1 | 2 | 3 | 4;
  /** What names a figure on the stacked row's second line. */
  readonly label?: string;
  /** The row's own actions: drawn in place, and again under the stacked row's kebab. */
  readonly action?: boolean;
  readonly detail?: ReactNode;
  readonly detailPane?: ReactNode;
}

export interface ListRow {
  readonly key: string;
  readonly href?: string;
  readonly open: boolean;
  readonly mine: boolean;
  readonly selectLabel: string;
  readonly cells: readonly RowCell[];
}

/** Whether a rendered cell already carries a link, so the identity is not wrapped in a second one. */
function hasLink(node: ReactNode): boolean {
  let found = false;
  Children.forEach(node, (child) => {
    if (found || !isValidElement(child)) return;
    const props = child.props as { href?: unknown; children?: ReactNode };
    if (child.type === 'a' || props.href !== undefined) found = true;
    else if (props.children !== undefined) found = hasLink(props.children);
  });
  return found;
}

/**
 * A row's own actions under one kebab, for the stacked row on a phone (the stylesheet shows it only there,
 * and hides the row's `.row-act` cells). `ListRows` draws it from a list's action columns; a plain table
 * with actions draws it by hand as its row's last cell.
 */
export function RowKebab({ label, children }: { label: string; children: ReactNode }): ReactNode {
  return (
    <td className="row-kebab">
      <details className="menu-wrap kebab-wrap">
        <summary className="btn icon ghost" aria-label={`Actions for ${label}`} title="Actions">
          <Icon name="more" />
        </summary>
        <div className="popup menu-pop end row-acts">{children}</div>
      </details>
    </td>
  );
}

const Selection = createContext<{ selection: RowSelection; count: number } | null>(null);

/**
 * A list's selection, shared by its rows and the box in its head, and the bar selecting shows (CF-CRM-17): the count,
 * and a way to clear it. A list whose page offers actions on a set draws its own bar with them (the BOQ's lines, the
 * vault's files); this one says only how many are selected, which is all a selection of rows nothing acts on can say,
 * and is no longer a box that selects in silence.
 */
export function ListSelection({
  keys,
  hrefs,
  select,
  children,
}: {
  keys: readonly string[];
  hrefs: Readonly<Record<string, string>>;
  select: boolean;
  children: ReactNode;
}): ReactNode {
  const selection = useRowSelection(keys, (key) => {
    const href = hrefs[key];
    if (href !== undefined) window.location.assign(href);
  });
  return (
    <Selection.Provider value={{ selection, count: keys.length }}>
      {children}
      {select ? (
        <BulkBar count={selection.selected.size} clearLabel="Clear selection" onClear={selection.clear}>
          {null}
        </BulkBar>
      ) : null}
    </Selection.Provider>
  );
}

function useSelection(): { selection: RowSelection; count: number } {
  const shared = useContext(Selection);
  if (shared === null) throw new Error('the rows and the head of a list are drawn inside its ListSelection');
  return shared;
}

/** The head's box: every row on this page, or none; part-way while some are. */
export function SelectAllBox(): ReactNode {
  const { selection, count } = useSelection();
  const all = count > 0 && selection.selected.size === count;
  const some = selection.selected.size > 0 && !all;
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (box.current !== null) box.current.indeterminate = some;
  }, [some]);
  return (
    <input
      ref={box}
      type="checkbox"
      aria-label="Select every row on this page"
      checked={all}
      onChange={() => (all ? selection.clear() : selection.selectAll())}
    />
  );
}

export function ListRows({ rows, select }: { rows: readonly ListRow[]; select: boolean }): ReactNode {
  const hrefOf = new Map(rows.filter((r) => r.href !== undefined).map((r) => [r.key, r.href as string]));
  const { selection } = useSelection();
  return (
    <tbody>
      {rows.map((r) => (
        <tr
          key={r.key}
          className={`row-link${r.open ? ' open' : ''}${r.mine ? ' mine' : ''}`}
          {...(r.open ? { 'aria-current': 'true' as const } : {})}
          {...selection.rowProps(r.key, r.selectLabel)}
          onClick={(e) => {
            const target = e.target as HTMLElement;
            // a link or a control inside the row keeps its own click
            if (target.closest('a, button, input, label, details') !== null) return;
            const href = hrefOf.get(r.key);
            if (href !== undefined) window.location.assign(href);
          }}
        >
          {select ? (
            <td className="check">
              <input
                type="checkbox"
                aria-label={`Select ${r.selectLabel}`}
                checked={selection.selected.has(r.key)}
                onChange={() => selection.toggle(r.key)}
              />
            </td>
          ) : null}
          {r.cells.map((c, i) => (
            <td
              key={i}
              {...(c.className === '' && c.action !== true ? {} : { className: [c.className, c.action === true ? 'row-act' : ''].filter(Boolean).join(' ') })}
              {...(c.p === undefined ? {} : { 'data-p': String(c.p) })}
              {...(c.label === undefined || c.label === '' ? {} : { 'data-label': c.label })}
            >
              {c.p === 1 && r.href !== undefined && !hasLink(c.cell) ? (
                <a className="row-id" href={r.href}>
                  {c.cell}
                </a>
              ) : (
                c.cell
              )}
              {c.detail === undefined ? null : <span className="sub alt">{c.detail}</span>}
              {c.detailPane === undefined ? null : <span className="sub alt-pane">{c.detailPane}</span>}
            </td>
          ))}
          {r.cells.some((c) => c.action === true) ? (
            // the same actions, under one kebab, for the stacked row; hidden at every other width
            <RowKebab label={r.selectLabel}>
              {r.cells.filter((c) => c.action === true).map((c, i) => (
                <div key={i}>{c.cell}</div>
              ))}
            </RowKebab>
          ) : null}
        </tr>
      ))}
    </tbody>
  );
}

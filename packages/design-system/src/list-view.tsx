import Link from 'next/link';
import type { ReactNode } from 'react';
import { Icon } from './sprite.js';
import { unitFor } from './count.js';
import { ListRows, ListSelection, SelectAllBox } from './list-rows.js';
import { ToolbarFold } from './toolbar-fold.js';
import { PaneIntoView } from './pane-into-view.js';

/**
 * The list pattern — one list for every list screen (`docs/design/00-
 * foundations.html`, "The patterns"; `build/patterns.mjs` listView).
 *
 * A card leading with its full width in the reference's columns: the
 * toolbar (search, then `View by:` and every filter as its field and value,
 * a spacer, the column control, Export), the applied filters as removable
 * tags, the table with a checkbox column and sortable heads, the bulk bar —
 * after the table in the DOM and above it on screen — and the pager with the
 * count. A row opens its record in a pane BESIDE the list, and the list
 * stays live; the overlay drawer is kept for a step in a flow.
 *
 * Columns carry a priority. 1 is identity or the decision and never drops;
 * 2 is money or status; 3 is reference, and a priority-3 cell folds into the
 * row's detail line when the list is narrow — which it is whenever a record
 * is open beside it. Beside a record the list keeps number, status and
 * amount as columns; only reference folds. The stylesheet does the folding
 * from the `p2`/`p3` classes; this component only declares them.
 *
 * **On a phone the rows stack, they never scroll sideways** — the design's own rule
 * (13-decisions, "Responsive, as a rule"). Each column's priority becomes the
 * design's `data-p`, and the stylesheet draws a row under the list's 520 rung
 * as two lines: the identity (the row's link) with the decision at the right,
 * then status, date and money, the money at the right. Reference drops, and a
 * row's own actions go under a kebab. The same attributes stack a plain table
 * (`table.tbl[data-priority]`), so a list and its twins stack one way.
 *   - the first priority-1 column is the identity — `data-p="1"`;
 *   - any other priority-1 column is the decision — `data-p="2"`;
 *   - priority 2 (money, status) and a `date` column go to the second line —
 *     `data-p="3"`; the date is named by `data-label`, the amount is not;
 *   - priority 3 is reference and drops — `data-p="4"`;
 *   - an unlabelled column that is not the clip holds the row's actions.
 *
 * Every link here is a real `<a href>`: sorting, filtering and paging are
 * navigations the server answers, never a click handler that reorders what
 * is on screen (13-decisions, "four thousand of them"). A record pane's Back,
 * full page and Close are Next's `Link`: still a real anchor the server
 * answers, but in place, where a plain one reloaded the whole page to close a
 * pane (a second and more under load, T-NFR-034).
 */

export type ColumnPriority = 1 | 2 | 3;
export type SortDir = 'asc' | 'desc';

export interface Column {
  readonly key: string;
  readonly label: string;
  readonly p: ColumnPriority;
  readonly num?: boolean;
  /** The attachment clip's column: no label, a paperclip in the head. */
  readonly clip?: boolean;
  /**
   * The row's date — raised, due, dated, paid on. A reference column at every other width, but on a phone
   * it keeps its place on the row's second line beside the status and the money, where reference drops.
   */
  readonly date?: boolean;
  /** `null`: sortable, not sorted; a direction: sorted; absent: not sortable. */
  readonly sort?: SortDir | null;
  readonly sortHref?: string;
}

export interface Row {
  readonly key: string;
  /** Where the row opens — its record in the pane beside the list, or the full page. Enter and a click both go there. */
  readonly href?: string;
  readonly cells: readonly ReactNode[];
  /** What the reference columns fold into, under the identity cell, when the list is narrow. */
  readonly detail?: ReactNode;
  /** The same, beside an open record, where only reference folds. */
  readonly detailPane?: ReactNode;
  readonly open?: boolean;
  /** Waiting on this person: the purple tint. */
  readonly mine?: boolean;
  readonly selectLabel?: string;
}

export interface ToolbarFilter {
  readonly key: string;
  readonly label: string;
  /** The value on, or `null` for All. */
  readonly value: string | null;
  readonly control: ReactNode;
}

/**
 * The toolbar: search, View by: and the filters, a spacer, Columns, Export. On a phone the filters fold behind
 * one Filters button, Columns is absent and Export keeps its icon, on one line (`ToolbarFold`).
 */
export function ListToolbar({
  search,
  filters = [],
  columns,
  exportHref,
  compact,
  formAction,
  hidden = {},
}: {
  search?: {
    readonly name: string;
    readonly placeholder: string;
    readonly value: string;
    readonly label?: string;
  };
  filters?: readonly ToolbarFilter[];
  columns?: ReactNode;
  exportHref?: string | undefined;
  /** Beside a record the Columns and Export controls fold to their icons. */
  compact?: boolean;
  formAction: string;
  /** The rest of the address the toolbar's form must keep (sort, a saved view). */
  hidden?: Readonly<Record<string, string>>;
}): ReactNode {
  // The search and the filters are one GET form; Columns and Export sit
  // beside it in the same toolbar, each its own control, so no form nests.
  // the fold takes the on state a set filter takes; the search is on the line, not in the fold
  const on = filters.some((f) => f.value !== null);
  return (
    <ToolbarFold filters={filters.length > 0} on={on}>
      <form method="get" action={formAction} className="lv-q">
        {search === undefined ? null : (
          <div className="search">
            <Icon name="search" />
            <input type="search" name={search.name} defaultValue={search.value} aria-label={search.label ?? search.placeholder} placeholder={search.placeholder} />
          </div>
        )}
        {filters.length === 0 ? null : <span className="viewby">View by:</span>}
        {filters.map((f) => (
          <details key={f.key} className="fwrap">
            <summary className={f.value === null ? 'fbtn' : 'fbtn on'} aria-haspopup="dialog">
              <span>
                {f.label}: <b>{f.value ?? 'All'}</b>
              </span>
              <Icon name="chevron" size="sm" />
            </summary>
            <div className="popup filter-pop" role="dialog" aria-label={f.label}>
              {f.control}
              <div className="filter-foot">
                <button type="submit" className="btn sm primary">
                  Apply
                </button>
              </div>
            </div>
          </details>
        ))}
        {Object.entries(hidden).map(([k, v]) => (
          <input key={k} type="hidden" name={k} value={v} />
        ))}
      </form>
      <span className="spacer" />
      {columns === undefined ? null : <div className="colwrap">{columns}</div>}
      {exportHref === undefined ? null : compact ? (
        <a className="btn icon tb-export" href={exportHref} aria-label="Export">
          <Icon name="download" />
        </a>
      ) : (
        <a className="btn tb-export" href={exportHref} aria-label="Export">
          <Icon name="download" />
          <span className="tb-word">Export</span>
        </a>
      )}
    </ToolbarFold>
  );
}

/** A removable applied filter, and the row of them. */
export function AppliedFilters({
  applied,
  clearAllHref,
}: {
  applied: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly value: string;
    readonly removeHref: string;
  }>;
  clearAllHref: string;
}): ReactNode {
  if (applied.length === 0) return null;
  return (
    <div className="chips">
      <span className="chips-l">Filtered by</span>
      {applied.map((a) => (
        <span key={a.key} className="tag removable">
          <span className="tk">{a.label}</span>
          <b>{a.value}</b>
          <a className="tag-x" href={a.removeHref} aria-label={`Remove the filter ${a.label}: ${a.value}`}>
            <Icon name="x" size="sm" />
          </a>
        </span>
      ))}
      <a className="btn sm ghost" href={clearAllHref}>
        Clear all
      </a>
    </div>
  );
}

const cls = (c: Column): string => [c.num === true ? 'num' : '', c.date === true ? 'dt' : '', c.p === 3 ? 'p3' : '', c.p === 2 ? 'p2' : '', c.clip === true ? 'clipc' : ''].filter(Boolean).join(' ');

/** The design's `data-p` for a column (see the file head): 1 identity, 2 decision, 3 the second line, 4 drops. */
function designP(c: Column, i: number, idCol: number): 1 | 2 | 3 | 4 {
  if (i === idCol) return 1;
  if (c.p === 1) return 2;
  if (c.p === 2 || c.date === true) return 3;
  return 4;
}
/** An unlabelled column that is not the attachment clip holds the row's own actions. */
const isAction = (c: Column): boolean => c.label === '' && c.clip !== true;

/** The table on the pattern: a checkbox column, sortable heads, the detail line under the identity. */
export function ListTable({ columns, rows, select = true, label }: { columns: readonly Column[]; rows: readonly Row[]; select?: boolean; label: string }): ReactNode {
  const idCol = Math.max(
    0,
    columns.findIndex((c) => c.p === 1),
  );
  // The stacked row's second line is one status, one amount and the date. Any other detail (an order's rate
  // check) is marked `more` and takes a line of its own beneath, so the amount keeps the right edge.
  const second = (c: Column, i: number): boolean => designP(c, i, idCol) === 3 && !isAction(c) && c.date !== true;
  const statusCol = columns.findIndex((c, i) => second(c, i) && c.num !== true);
  const amountCol = columns.findIndex((c, i) => second(c, i) && c.num === true);
  const more = (c: Column, i: number): boolean => second(c, i) && i !== statusCol && i !== amountCol;
  const hrefs = Object.fromEntries(rows.filter((r) => r.href !== undefined).map((r) => [r.key, r.href as string]));
  return (
    <ListSelection keys={rows.map((r) => r.key)} hrefs={hrefs} select={select}>
      <div className="tbl-wrap">
        <table className="tbl lv-t" aria-label={label} data-priority="">
          <thead>
            <tr>
              {select ? (
                <th className="check">
                  <SelectAllBox />
                </th>
              ) : null}
              {columns.map((c) => {
                const k = cls(c);
                if (c.clip === true) {
                  return (
                    <th key={c.key} className={k}>
                      <span className="sr-only">Attachment</span>
                      <Icon name="paperclip" size="sm" />
                    </th>
                  );
                }
                if (c.sort === undefined) {
                  return (
                    <th key={c.key} {...(k === '' ? {} : { className: k })}>
                      {c.label}
                    </th>
                  );
                }
                const ariaSort = c.sort === 'asc' ? 'ascending' : c.sort === 'desc' ? 'descending' : 'none';
                return (
                  <th key={c.key} {...(k === '' ? {} : { className: k })} aria-sort={ariaSort}>
                    <a className="sort" href={c.sortHref ?? '#'}>
                      {c.label}
                      {c.sort === null ? (
                        // the unsorted column's glyph shows on hover and focus only (`.sort .i.off`)
                        <svg className="i sm off" aria-hidden="true">
                          <use href="#i-sort" />
                        </svg>
                      ) : (
                        <Icon name={c.sort === 'asc' ? 'up' : 'down'} size="sm" bare />
                      )}
                    </a>
                  </th>
                );
              })}
              {/* the header row's cell over the kebab's column, drawn where a row's actions fold into it (CF-RG-35,
                  styles.css): no column of its own to name, each row's kebab is named for its row */}
              {columns.some(isAction) ? <td className="row-kebab" aria-hidden="true" /> : null}
            </tr>
          </thead>
          <ListRows
            rows={rows.map((r) => ({
              key: r.key,
              ...(r.href === undefined ? {} : { href: r.href }),
              open: r.open === true,
              mine: r.mine === true,
              selectLabel: r.selectLabel ?? 'this row',
              cells: r.cells.map((cell, i) => {
                const c = columns[i];
                return {
                  cell,
                  className: c === undefined ? '' : [cls(c), more(c, i) ? 'more' : ''].filter(Boolean).join(' '),
                  p: c === undefined ? 4 : designP(c, i, idCol),
                  // a date is named on the stacked row ("Due 2026-09-20"); the row's amount at the right is not
                  ...(c !== undefined && c.date === true ? { label: c.label } : {}),
                  action: c !== undefined && isAction(c),
                  detail: i === idCol ? r.detail : undefined,
                  detailPane: i === idCol ? r.detailPane : undefined,
                };
              }),
            }))}
            select={select}
          />
        </table>
      </div>
    </ListSelection>
  );
}

/**
 * The card that holds a list, and the record beside it.
 *
 * `pane` present puts the list and the record side by side (`.lv.with-pane`),
 * folds priority-3 columns into the detail line and the toolbar's Columns and
 * Export to icons; below 760px the pane takes the screen with Back to the list.
 * A pane the page opened by itself (`paneChosen` false: the first of a queue,
 * with no record asked for) gives way to the list there instead, so a narrow
 * screen can still reach the list (CF-RG-98).
 */
export function ListCard({
  label,
  toolbar,
  applied,
  children,
  bulk,
  pager,
  pane,
  paneChosen = true,
}: {
  label: string;
  toolbar?: ReactNode;
  applied?: ReactNode;
  /** The table, or one of the six states in its place. */
  children: ReactNode;
  bulk?: ReactNode;
  pager?: ReactNode;
  pane?: ReactNode;
  /** Whether the person asked for the record in the pane, or the page opened one itself. */
  paneChosen?: boolean;
}): ReactNode {
  return (
    <div className={pane === undefined ? 'lv' : paneChosen ? 'lv with-pane' : 'lv with-pane pane-auto'}>
      <section className="card lv-list" aria-label={label}>
        {toolbar}
        {applied}
        {children}
        {bulk}
        {pager}
      </section>
      {pane}
    </div>
  );
}

/** The count line and the pages: `Total 41 orders · 50 per page · 1–12`, previous and next. */
export function ListPager({
  from,
  to,
  total,
  unit,
  perPage,
  filteredFrom,
  prevHref,
  nextHref,
  perPageHrefs,
}: {
  from: number;
  to: number;
  total: number;
  unit: string;
  perPage: number;
  filteredFrom?: number;
  prevHref: string | null;
  nextHref: string | null;
  /** The page-size control: each size and the address that shows it. */
  perPageHrefs?: ReadonlyArray<readonly [number, string]>;
}): ReactNode {
  const n = (v: number): string => v.toLocaleString('en-IN');
  return (
    <div className="pager">
      <div className="count">
        {total === 0 ? (
          <>
            <b>No {unit}</b>
            {filteredFrom === undefined ? null : <span className="of"> of {n(filteredFrom)} match</span>}
          </>
        ) : (
          <>
            Total <b>{n(total)}</b> {unitFor(total, unit)}
            {filteredFrom === undefined ? null : <span className="of"> filtered from {n(filteredFrom)}</span>} ·{' '}
            {perPageHrefs === undefined ? (
              <>{n(perPage)} per page</>
            ) : (
              <details className="per-wrap">
                <summary className="per">{n(perPage)} per page</summary>
                <div className="popup per-pop" role="dialog" aria-label="Rows per page">
                  {perPageHrefs.map(([size, href]) => (
                    <a key={size} href={href} {...(size === perPage ? { 'aria-current': 'true' as const } : {})}>
                      {n(size)} per page
                    </a>
                  ))}
                </div>
              </details>
            )}{' '}
            ·{' '}
            <b>
              {n(from)}–{n(to)}
            </b>
          </>
        )}
      </div>
      {total === 0 ? null : (
        <nav className="pages" aria-label="Pages">
          <a className="pg" aria-label="Previous page" {...(prevHref === null ? { 'aria-disabled': 'true' as const } : { href: prevHref })}>
            <Icon name="left" size="sm" />
          </a>
          <a className="pg" aria-label="Next page" {...(nextHref === null ? { 'aria-disabled': 'true' as const } : { href: nextHref })}>
            <Icon name="right" size="sm" />
          </a>
        </nav>
      )}
    </div>
  );
}

/** The record beside the list: its own header, the two ways out, its facts and body, its actions docked at the foot. */
export function RecordPane({
  title,
  status,
  sub,
  backHref,
  fullHref,
  closeHref,
  children,
  actions,
  top,
}: {
  title: ReactNode;
  status?: ReactNode;
  sub?: ReactNode;
  backHref: string;
  fullHref?: string;
  closeHref: string;
  children: ReactNode;
  /** Docked at the foot: the primary at the far right, a secondary beside it, the destructive action at the far left. */
  actions?: ReactNode;
  /** PDF and Send, at the top of a document's pane. */
  top?: ReactNode;
}): ReactNode {
  return (
    <aside className="pane" aria-label={typeof title === 'string' ? title : 'Record'}>
      <PaneIntoView record={typeof title === 'string' ? title : (fullHref ?? closeHref)} />
      <div className="pane-h">
        <Link className="pane-back link-btn" href={backHref}>
          <Icon name="left" size="sm" />
          Back to the list
        </Link>
        <div>
          <h2 className="pane-t">
            {title}
            {status}
          </h2>
          {sub === undefined ? null : <small>{sub}</small>}
        </div>
        {fullHref === undefined ? null : (
          <Link className="btn icon ghost" href={fullHref} aria-label="Open the full page">
            <Icon name="expand" size="sm" />
          </Link>
        )}
        <Link className="btn icon ghost" href={closeHref} aria-label="Close the record">
          <Icon name="x" size="sm" />
        </Link>
      </div>
      {top === undefined ? null : <div className="pane-top">{top}</div>}
      <div className="pane-b">{children}</div>
      {actions === undefined ? null : <div className="pane-f">{actions}</div>}
    </aside>
  );
}

'use client';

import { useState, type ReactNode } from 'react';
import { Icon } from './sprite.js';

/**
 * The list toolbar, and its fold on a phone (the design's decision on later-list
 * row 19: `docs/design/CHANGES.md`, 27 September 2026).
 *
 * Under the content ladder's 520 rung the fold holds the filters and nothing
 * else, and is called Filters. It carries no count: which filters are on is the
 * chips row under the toolbar (`AppliedFilters`), and the fold takes the same
 * on state a set filter takes. The search stays on the line, Columns is absent
 * and Export keeps its icon — the stylesheet's, at that rung. A list with no
 * filter has no fold at all. Open, the filters show under it as they would
 * unfolded. Every list folds the same way, because every list's toolbar is
 * `ListToolbar`. Before this hydrates the fold is closed, and the button opens
 * it once it has.
 */
export function ToolbarFold({ filters, on, children }: { filters: boolean; on: boolean; children: ReactNode }): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <div className="toolbar lv-tb" {...(open ? { 'data-open': '' } : {})}>
      {filters ? (
        <button
          type="button"
          className={on ? 'fbtn tb-fold on' : 'fbtn tb-fold'}
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
        >
          <span>Filters</span>
          <Icon name="chevron" size="sm" />
        </button>
      ) : null}
      {children}
    </div>
  );
}

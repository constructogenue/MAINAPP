'use client';

import type { ReactNode } from 'react';
import { useState } from 'react';

/**
 * A daily report's manpower rows (floor, trade and head count) and the button that adds one. Both daily-report forms
 * draw them, the firm's on `/site-reports` and a project's own on its Site page, so the two cannot drift apart.
 *
 * An editing grid (`data-stack="fields"`): under the content ladder's 760 rung each row stacks as its three fields, each
 * full width under its label, instead of leaving Trade and Head count off to the side of a scroller (N-09).
 */
export function ManpowerRows(): ReactNode {
  const [rowCount, setRowCount] = useState(2);
  const rows = Array.from({ length: rowCount }, (_, index) => index);

  return (
    <>
      <h3>Manpower on site</h3>
      <div className="tbl-wrap">
        <table className="tbl" data-stack="fields">
          <thead>
            <tr>
              <th>Floor</th>
              <th>Trade</th>
              <th className="num">Head count</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((index) => (
              <tr key={index}>
                <td data-label="Floor">
                  <input name="manpowerFloor" aria-label={`Row ${index + 1} floor`} />
                </td>
                <td data-label="Trade">
                  <input name="manpowerTrade" aria-label={`Row ${index + 1} trade`} />
                </td>
                <td data-label="Head count">
                  <input name="manpowerCount" size={6} aria-label={`Row ${index + 1} count`} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="actions">
        <button type="button" className="btn" onClick={() => setRowCount(rowCount + 1)}>
          Add a row
        </button>
      </div>
    </>
  );
}

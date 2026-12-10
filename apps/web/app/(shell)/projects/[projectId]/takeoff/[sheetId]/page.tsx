import { projectForRender } from '../../../../../../lib/project-for-render';
import type { ReactNode } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { formatBasisPoints, formatIndianRupeesOrDash, formatQuantity, formatRupeesOrEmpty } from '@cog/money';
import { apiAsCaller } from '../../../../../../lib/api';
import { Empty, Section, Stat, StatRow, UnreachableState, answer, load } from '@cog/design-system';
import { ProjectHead, isReadOnly } from '../../header';
import { SheetItemsEditor, type ItemRow } from './forms';

export const metadata = { title: 'Takeoff sheet' };
export const dynamic = 'force-dynamic';

/**
 * One takeoff sheet: its items, typed and saved as a set, and its totals (CF-PRJ-24). A sheet could be made and never
 * opened again, because no screen read its items or its summary.
 *
 * **The totals are the server's, and a total over part of the sheet is not drawn.** The value is absent while any item has
 * no client rate, and the cost while any has no cost rate, and the items without one are named (TAKE-01): a figure over the
 * priced subset reads as the sheet's and is not.
 */
export default async function TakeoffSheetPage({
  params,
}: {
  params: Promise<{ projectId: string; sheetId: string }>;
}): Promise<ReactNode> {
  const { projectId, sheetId } = await params;
  const client = await apiAsCaller();
  const [read, summary, project] = await Promise.all([
    load(client, API_ROUTES.takeoffSheetItems, { params: { projectId, sheetId } }),
    load(client, API_ROUTES.takeoffSummary, { params: { projectId, sheetId } }),
    projectForRender(projectId),
  ]);
  if (read.kind === 'unreachable' || summary.kind === 'unreachable' || project.kind === 'unreachable') return <UnreachableState />;
  // a sheet that is not there, or not this project's, is the sheet's own "could not be found" with the way back to the
  // sheets; takeoff is no optional workflow, so there is no switch to ask about. Any other refusal says its reason
  const missing = { what: 'This takeoff sheet', backHref: `/projects/${projectId}/takeoff`, backLabel: 'Back to Takeoff' };
  if (read.kind === 'refused') return answer(read, missing);
  if (summary.kind === 'refused') return answer(summary, missing);

  const { sheet, items } = read.data;
  const totals = summary.data;
  // a project handed over, closed or lost takes no save of its sheets: the server refuses it (CF-PRJ-09), so no editor is
  // drawn. A project read that was refused draws the editor, as its siblings do, and the server still holds the rule
  const worked = project.kind !== 'ok' || !isReadOnly(project.data);
  const named = (ids: readonly string[]): string =>
    items
      .filter((item) => ids.includes(item.id))
      .map((item) => item.description)
      .join(', ');
  const rows: ItemRow[] = items.map((item) => ({
    description: item.description,
    category: item.category,
    uom: item.uom,
    quantity: formatQuantity(item.measuredMicros),
    // the rate as it is typed: "5", not "5%"
    wastage: item.wastageBp === 0 ? '' : formatBasisPoints(item.wastageBp).replace(/%$/, ''),
    costRate: formatRupeesOrEmpty(item.costRate),
    clientRate: formatRupeesOrEmpty(item.clientRate),
    geometry: item.geometry.length === 0 ? '' : JSON.stringify(item.geometry),
  }));

  return (
    <>
      <ProjectHead projectId={projectId} section="Build" title={sheet.title} />
      <StatRow n={3}>
        <Stat label="Items" value={totals.itemCount} />
        <Stat
          label="Value at client rates"
          value={formatIndianRupeesOrDash(totals.value)}
          note={totals.unpricedItems.length === 0 ? undefined : `No client rate: ${named(totals.unpricedItems)}`}
        />
        <Stat
          label="Cost at cost rates"
          value={formatIndianRupeesOrDash(totals.cost)}
          note={totals.uncostedItems.length === 0 ? undefined : `No cost rate: ${named(totals.uncostedItems)}`}
        />
      </StatRow>

      <Section bare title="Items" {...(sheet.floorName === '' ? {} : { sub: sheet.floorName })}>
        <div className="card-b">
          {worked ? (
            // keyed on the sheet, not its items: a save writes every item again under a new id, and a key on those remounted the
            // editor whenever the page was read again, after a refusal too, taking the refusal and every typed row with it. The
            // editor takes the page's rows after its own save succeeds (`forms.tsx`)
            <SheetItemsEditor key={sheetId} projectId={projectId} sheetId={sheetId} version={sheet.version} rows={rows} />
          ) : items.length === 0 ? (
            <Empty illustration="projects" title="No items measured">
              Nothing was measured on this sheet, and nothing can be measured now.
            </Empty>
          ) : (
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Description</th>
                    <th>Unit</th>
                    <th className="num">Quantity</th>
                    <th className="num">Client rate</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id}>
                      <td>{item.description}</td>
                      <td>{item.uom}</td>
                      <td className="num">{formatQuantity(item.measuredMicros)}</td>
                      <td className="num">{formatIndianRupeesOrDash(item.clientRate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Section>
    </>
  );
}

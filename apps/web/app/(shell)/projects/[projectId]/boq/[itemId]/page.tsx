import type { ReactNode } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { API_ROUTES } from '@cog/contracts';
import { formatQuantity, formatRupees } from '@cog/money';
import { apiAsCaller } from '../../../../../../lib/api';
import { load } from '@cog/design-system';
import { Section, Refusal, UnreachableState } from '@cog/design-system';
import { ProjectHead, isReadOnly } from '../../header';
import { DeleteBoqLineButton, EditBoqLineForm } from './form';

export const dynamic = 'force-dynamic';

/**
 * Edit one BOQ line.
 *
 * The line is re-read here so the form carries the CURRENT version, and the
 * write sends it back as `expectedVersion`. That is BOQ-04 closed: until
 * migration `0030` added the column, two people editing the same line lost one
 * edit with no error, because there was no version to compare.
 *
 * The whole line is replaced rather than patched, which is why every field is
 * present in the form even when only one is being changed.
 */
export default async function EditBoqLinePage({
  params,
}: {
  params: Promise<{ projectId: string; itemId: string }>;
}): Promise<ReactNode> {
  const { projectId, itemId } = await params;
  const boq = await load(await apiAsCaller(), API_ROUTES.projectBoq, { params: { projectId } });

  if (boq.kind === 'unreachable') return <UnreachableState />;
  if (boq.kind === 'refused') return <Refusal error={boq.error} />;

  const line = boq.data.items.find((i) => i.id === itemId);
  if (line === undefined) notFound();
  // a project handed over, closed or lost takes no edit of a line: the server refuses it (CF-PRJ-09), so the line is shown, not a form
  const owner = await load(await apiAsCaller(), API_ROUTES.getProject, { params: { projectId } });
  const worked = owner.kind !== 'ok' || !isReadOnly(owner.data);

  return (
    <>
      {/* the page's h1 (CF-RG-92): the line, under the project's header */}
      <ProjectHead projectId={projectId} section="Build" title={`${line.section} · ${String(line.itemNo)}`} />
      <Section
        bare
        title={`${worked ? 'Edit' : 'BOQ line'} ${line.section} · ${String(line.itemNo)}`}
        action={worked ? <DeleteBoqLineButton projectId={projectId} itemId={itemId} label={`${line.section} · ${String(line.itemNo)}`} /> : undefined}
      >
        <div className="card-b">
          <p className="muted u-mt0">
            <Link href={`/projects/${projectId}/boq`}>Back to the BOQ</Link> · version{' '}
            {line.version}
          </p>
          {!worked ? (
            <dl className="kv">
              <dt>Description</dt>
              <dd>{line.description}</dd>
              <dt>Quantity</dt>
              <dd>
                {formatQuantity(line.quantityMicros)} {line.uom}
              </dd>
              <dt>Client rate</dt>
              <dd>{formatRupees(line.rate)}</dd>
              <dt>Cost rate</dt>
              <dd>{line.costRate === null ? '—' : formatRupees(line.costRate)}</dd>
            </dl>
          ) : (
          <EditBoqLineForm
            projectId={projectId}
            itemId={itemId}
            line={{
              section: line.section,
              itemNo: String(line.itemNo),
              description: line.description,
              uom: line.uom,
              quantity: formatQuantity(line.quantityMicros),
              rate: formatRupees(line.rate),
              costRate: line.costRate === null ? '' : formatRupees(line.costRate),
              version: String(line.version),
            }}
          />
          )}
        </div>
      </Section>
    </>
  );
}

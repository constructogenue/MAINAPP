import type { ReactNode } from 'react';
import { billedBy } from '../../../../../lib/billed-by';
import { API_ROUTES, type ChangeOrderEvidenceResponse } from '@cog/contracts';
import { apiAsCaller } from '../../../../../lib/api';
import { terms } from '../../../../../lib/terms';
import { indiaDay, load, type Loaded } from '@cog/design-system';
import Link from 'next/link';
import { Empty, Icon, Money, Notice, Section, Pill, Refusal, Stat, StatRow, UnreachableState } from '@cog/design-system';
import {
  DecideChangeOrderForm,
  EditChangeOrderForm,
  NewChangeOrderForm,
  ReviseChangeOrderButton,
  SubmitChangeOrderForm,
  WithdrawChangeOrderButton,
} from './forms';
import { RegisterDocumentForm } from '../../../documents/forms';
import { variationLabel, variationTone } from '../../vocabulary';
import { mayExportLists, myEntitlements } from '../../../../../lib/may-export';
import { ProjectHead } from '../header';

export const dynamic = 'force-dynamic';

/**
 * Variations — `docs/design/06-projects.html`, "Project › Commercial ·
 * Variations". Every card carries the customer's own words for the state
 * (`../../vocabulary.ts`), never the raw enum with its underscores replaced.
 *
 * **`original` is what was agreed, before any variation.** That figure
 * does not exist in the legacy: `change-orders.js:82` adds each approved
 * variation straight into `client_boqs.contract_value`, so after the first
 * variation there is no record of what the contract was — and CO-04 means a
 * double-approval adds it twice into the same column. Here `original` and
 * `current` are both returned, and `current` is derived from the approved
 * variations on every read rather than accumulated.
 *
 * **The two other stats are counts, not sums.** The design's sample shows a
 * ₹ figure for "Waiting for the client" and a signed-off delta amount on the
 * contract stat; `contractValueResponse.contract` gives `approvedVariations`
 * and `pendingVariations` as counts only, and there is no endpoint that sums
 * an arbitrary set of `costImpact` values — summing them here would be the
 * same client-side money arithmetic `packages/money` exists to forbid.
 * `HUMAN(DATA-variations-sums)`: a per-stage sum of `costImpact` (signed-off,
 * pending, declined/withdrawn) would let these three stats carry the design's
 * money figures instead of counts.
 *
 * A credit's minus sign travels in the wire itself — `Money` renders it,
 * nothing here does arithmetic to detect one; `costImpact.startsWith('-')`
 * only chooses which caption to print underneath.
 */
export default async function ChangeOrdersPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const { projectId } = await params;
  const asked = await searchParams;
  const raising = asked['new'] === '1';
  const t = await terms();
  const client = await apiAsCaller();
  const [variations, me] = await Promise.all([
    load(client, API_ROUTES.listChangeOrders, { params: { projectId } }),
    // the grants the shell layout already read, shared through `cache`
    myEntitlements(),
  ]);
  // recording the client's decision needs `record_client_decision` (RPT-C-28): the form is drawn only for who holds it
  const mayRecord =
    me.kind === 'ok' && me.data.actions.includes('record_client_decision') && variations.kind === 'ok' && variations.data.decisionsOpen;
  // attaching the client's signed approval is an upload (`upload_document` in Documents)
  const mayAttach = me.kind === 'ok' && me.data.modules.includes('documents') && me.data.actions.includes('upload_document');

  if (variations.kind === 'unreachable') return <UnreachableState />;
  if (variations.kind === 'refused') return <Refusal error={variations.error} />;

  const { items, contract, writesOpen, decisionsOpen, withdrawOpen, handedOver } = variations.data;
  // only a draft: anything further along has been read by someone
  const editing = writesOpen ? items.find((co) => co.id === asked['edit'] && co.state === 'draft') : undefined;
  const pending = items.filter((co) => co.state === 'pending_client');
  // what each waiting or signed-off variation has attached: an approval recorded here names one, and a decided
  // variation's files are its record (RPT-C-28). The file names are the vault's, read only with Documents
  const mayReadDocuments = me.kind === 'ok' && me.data.modules.includes('documents');
  const evidenceOf = new Map(
    mayReadDocuments
      ? await Promise.all(
          items
            .filter((co) => co.state === 'pending_client' || co.state === 'client_approved')
            .map(async (co) => [co.id, await load(client, API_ROUTES.changeOrderEvidence, { params: { projectId, changeOrderId: co.id } })] as const),
        )
      : [],
  );
  // the invoices that bill each signed variation (J-15-INV)
  const billed = await billedBy(client, projectId);
  const declinedOrWithdrawn = items.filter(
    (co) => co.state === 'client_rejected' || co.state === 'withdrawn',
  );

  return (
    <>
      <ProjectHead
        projectId={projectId}
        section="Commercial"
        title={t.variations}
        help="Know what the client has signed off and what is still waiting on them, before the next bill goes out."
        actions={
          (await mayExportLists()) ? (
            <a className="btn" href={`/export/variations?projectId=${projectId}`}>
              <Icon name="download" />
              Export
            </a>
          ) : undefined
        }
        primary={
          <Link className="btn primary" href={`/projects/${projectId}/change-orders?new=1#raise`}>
            <Icon name="plus" />
            New variation
          </Link>
        }
      />
      <StatRow n={3}>
        <Stat
          label="Contract, with signed-off variations"
          value={<Money wire={contract.current} />}
          delta={{ direction: 'flat', figure: `${contract.approvedVariations}`, period: 'signed off' }}
        />
        <Stat
          label="Waiting for the client"
          value={pending.length}
          {...(pending.length === 0
            ? {}
            : {
                delta: {
                  direction: 'flat' as const,
                  figure: `${pending.length} variation${pending.length === 1 ? '' : 's'}`,
                  period: pending.map((co) => co.number).join(', '),
                },
              })}
        />
        <Stat
          label="Declined or withdrawn"
          value={declinedOrWithdrawn.length}
          {...(declinedOrWithdrawn.length === 0
            ? {}
            : {
                delta: {
                  direction: 'flat' as const,
                  figure: declinedOrWithdrawn.map((co) => co.number).join(' · '),
                  period: '',
                },
              })}
        />
      </StatRow>

      <div data-hero>
      <Section title={t.variations} sub={`${String(items.length)} on this project`} bare>
        {items.length === 0 ? (
          <Empty
            illustration="money"
            title={`No ${t.variationsLower}`}
            action={
              <Link className="btn primary" href={`/projects/${projectId}/change-orders?new=1#raise`}>
                <Icon name="plus" />
                New variation
              </Link>
            }
          >
            Raise one when the scope changes; the client signs it off in their portal.
          </Empty>
        ) : (
          <>
            {items.map((co) => (
              <div key={co.id} className="variation">
                <div className="vh">
                  <b>
                    {co.number} · {co.title}
                  </b>
                  <Pill tone={variationTone(co.state)}>{variationLabel(co.state)}</Pill>
                </div>
                {co.description === '' ? null : <p>{co.description}</p>}
                {co.state === 'client_approved' ? <DecidedRecord evidence={evidenceOf.get(co.id)} /> : null}
                {co.state === 'client_approved' && billed !== null ? (
                  <p className="hint u-m0">{(billed.variations.get(co.id) ?? []).length === 0 ? 'Not billed yet.' : `Billed on ${(billed.variations.get(co.id) ?? []).join(', ')}.`}</p>
                ) : null}
                {co.decidedBy === null ? null : (
                  <p className="muted">
                    {/* the signatory named on it; `decidedBy` is who recorded it (RPT-C-28, migration 0122) */}
                    {co.signedBy ?? co.decidedBy}
                    {co.decidedAt === null ? '' : ` · ${indiaDay(co.decidedAt)}`}
                  </p>
                )}
                <div className="num">
                  <Money wire={co.costImpact} />
                  <small>
                    {co.costImpact.startsWith('-') ? 'a credit against the contract' : co.costImpact === '0' ? 'no change to the contract value' : 'added to the contract value'}
                  </small>
                </div>
                {co.state === 'draft' ? (
                  <>
                    {co.reviewNote === null ? null : (
                      <Notice tone="warn" title="Why this came back">
                        {co.reviewNote}
                      </Notice>
                    )}
                    <SubmitChangeOrderForm projectId={projectId} changeOrderId={co.id} version={co.version} />
                    <div className="actions">
                      {writesOpen ? (
                        <Link className="btn sm" href={`/projects/${projectId}/change-orders?edit=${co.id}#edit`}>
                          Edit
                        </Link>
                      ) : null}
                      {withdrawOpen ? <WithdrawChangeOrderButton projectId={projectId} changeOrderId={co.id} version={co.version} number={co.number} /> : null}
                    </div>
                  </>
                ) : co.state === 'pending_review' ? (
                  <>
                    <p className="muted">
                      With the firm&rsquo;s own review, on <Link href="/approvals">Approvals</Link>. The client sees it once it is approved.
                    </p>
                    {withdrawOpen ? <WithdrawChangeOrderButton projectId={projectId} changeOrderId={co.id} version={co.version} number={co.number} /> : null}
                  </>
                ) : co.state === 'client_rejected' ? (
                  <div className="actions">
                    {writesOpen ? <ReviseChangeOrderButton projectId={projectId} changeOrderId={co.id} version={co.version} /> : null}
                    {withdrawOpen ? <WithdrawChangeOrderButton projectId={projectId} changeOrderId={co.id} version={co.version} number={co.number} /> : null}
                  </div>
                ) : co.state === 'pending_client' ? (
                  <>
                  <WaitingOnClient
                    projectId={projectId}
                    changeOrder={co}
                    evidence={evidenceOf.get(co.id)}
                    mayRecord={mayRecord}
                    mayAttach={mayAttach}
                    closedAs={decisionsOpen ? null : handedOver ? 'handed over' : 'closed'}
                  />
                  {withdrawOpen ? <WithdrawChangeOrderButton projectId={projectId} changeOrderId={co.id} version={co.version} number={co.number} /> : null}
                  </>
                ) : null}
              </div>
            ))}
          </>
        )}
      </Section>
      </div>

      {editing === undefined ? null : (
        <Section bare title={`Edit ${editing.number}`}>
          <div className="card-b" id="edit">
            <EditChangeOrderForm key={`${editing.id}:${String(editing.version)}`} projectId={projectId} changeOrder={editing} />
          </div>
        </Section>
      )}

      {raising ? (
        <Section bare title="Raise a variation">
          <div className="card-b" id="raise">
            <NewChangeOrderForm projectId={projectId} />
          </div>
        </Section>
      ) : null}
    </>
  );
}

/**
 * A variation waiting on the client: what is attached as their signed approval, a place to attach it, and the
 * decision for who may record it (RPT-C-28). For anyone else, who decides and how, rather than nothing.
 */
function WaitingOnClient({
  projectId,
  changeOrder,
  evidence,
  mayRecord,
  mayAttach,
  closedAs,
}: {
  projectId: string;
  changeOrder: { readonly id: string; readonly number: string; readonly version: number };
  evidence: Loaded<ChangeOrderEvidenceResponse> | undefined;
  mayRecord: boolean;
  mayAttach: boolean;
  /** Why the client's decision can no longer be recorded, when it cannot: the project is handed over, or closed or lost. */
  closedAs: 'handed over' | 'closed' | null;
}): ReactNode {
  const files = evidence?.kind === 'ok' ? evidence.data.items : [];
  return (
    <>
      {evidence === undefined ? null : (
      <p className="muted">
        {evidence.kind !== 'ok'
          ? 'What is attached to this variation could not be read.'
          : files.length === 0
            ? "No signed approval from the client is attached yet."
            : `Attached: ${files.map((f) => f.fileName).join(', ')}`}
      </p>
      )}
      {mayAttach ? (
        <RegisterDocumentForm
          record={{
            entityType: 'change_order',
            entityId: changeOrder.id,
            projectId,
            base: `/projects/${projectId}/change-orders`,
            what: `The client's signed approval of ${changeOrder.number}, attached to it.`,
          }}
        />
      ) : null}
      {mayRecord ? (
        <DecideChangeOrderForm projectId={projectId} changeOrderId={changeOrder.id} version={changeOrder.version} evidence={files} />
      ) : closedAs !== null ? (
        // a project handed over, closed or lost takes no decision (CF-PRJ-09-VO): the client's portal says the same
        <Notice tone="neutral" title="No longer decided">
          {closedAs === 'handed over'
            ? `The project has been handed over, so the client's decision on ${changeOrder.number} can no longer be recorded. Withdraw it to take it off the client's list.`
            : `The project has closed, so the client's decision on ${changeOrder.number} can no longer be recorded.`}
        </Notice>
      ) : (
        <Notice tone="neutral" title="Waiting for the client">
          The client decides in their portal, or someone holding &quot;Record client decisions&quot; records it here with
          the client&apos;s signed approval attached.
        </Notice>
      )}
    </>
  );
}

/** A signed-off variation's record: the files attached to it, the client's signed approval among them (RPT-C-28). */
function DecidedRecord({ evidence }: { evidence: Loaded<ChangeOrderEvidenceResponse> | undefined }): ReactNode {
  if (evidence === undefined) return null;
  if (evidence.kind !== 'ok') return <p className="hint u-m0">The files kept with this decision could not be read.</p>;
  if (evidence.data.items.length === 0) return null;
  return <p className="hint u-m0">Kept with the decision: {evidence.data.items.map((f) => f.fileName).join(', ')}</p>;
}

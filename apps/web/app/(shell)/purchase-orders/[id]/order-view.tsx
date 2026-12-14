import type { ReactNode } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { formatBasisPoints, formatQuantity, formatRupees } from '@cog/money';
import {
  ActionButton,
  answer,
  Empty,
  Hero,
  Icon,
  indiaDay,
  load,
  Money,
  MoneyExact,
  Notice,
  NotFoundState,
  PageHeader,
  Pill,
  Section,
  Stepper,
} from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { drawSteps } from '../../../../lib/approval-steps';
import { DecisionPane } from '../../approvals/forms';
import { cancelOrder, deleteOrder, duplicateOrder, sendOrderForApproval } from '../actions';
import { EditOrderLinesButton, RenameOrderForm } from '../forms';
import { namesFor } from '../../../../lib/names';
import { NoteOpened } from '../../../_components/note-opened';
import { orderStateLabel, orderStateTone } from '../status';
import { ProjectPageHeader } from '../../projects/[projectId]/header';
import { DownloadPdf } from './download-pdf';
import { PoTermsEditor } from './po-terms-editor';
import { vendorAnswer } from '../../../../lib/vendor-answer';
import { everyRow } from '../../../../lib/export';
import { RecordDiscussion } from '../../../_components/record-discussion';

/**
 * One purchase order — `docs/design/07-buying.html`, "The full order page":
 * the total is the hero, the decision under it, then the lines, the approval
 * steps and the activity.
 *
 * **No Send to vendor or Cancel… action.** The design's toolbar shows them;
 * `packages/contracts` has no route that notifies a vendor, or transitions an
 * order to `cancelled` (the state exists on the wire, nothing reaches it).
 * HUMAN(DATA): each needs an endpoint this screen does not have, so neither is
 * wired to a button that would do nothing.
 *
 * The lines are `purchaseOrderLines` — the server's amount and rate check on
 * each — and the provenance line names the BOQ items they came from when the
 * project's BOQ still carries them. Every figure on the page is the server's.
 */
const PDF_WORDS: Readonly<Record<string, string>> = {
  waiting: 'The PDF is still being made. Press Download the PDF again in a moment.',
  failed: 'The PDF could not be made. Press Download the PDF again in a moment; if it keeps happening, tell us.',
  unreachable: 'The API is not reachable, so the PDF cannot be fetched.',
  refused: 'The PDF could not be made for this order.',
};

/**
 * The order's page, wherever it is opened from. From the firm's Orders it is the firm's page; from a project's Orders
 * (`projectId`) it is that project's, under its bar, crumbs and menu, so opening an order does not drop the person out of
 * the project (N-11). An order on another project, or on none, is not found there.
 */
export async function OrderView({ id, pdf, projectId }: { id: string; pdf: string | undefined; projectId?: string }): Promise<ReactNode> {
  const pdfSaid = PDF_WORDS[pdf ?? ''];
  const client = await apiAsCaller();
  const listHref = projectId === undefined ? '/purchase-orders' : `/projects/${projectId}/orders`;
  // the page this is: a decision and the PDF come back to it, inside the project when it was opened there (N-11)
  const orderPath = `${listHref}/${id}`;

  // the record itself — never a page of the list hoping the record is on it. Read before its lines, so an edit landing between
  // the two draws newer lines under an older version, and a decision on them is refused rather than landing unread (RPT-D-3).
  const one = await load(client, API_ROUTES.getPurchaseOrder, { params: { id } });
  const [lines, history, approval, blocked, whoami, me] = await Promise.all([
    load(client, API_ROUTES.purchaseOrderLines, { params: { id } }),
    load(client, API_ROUTES.approvalHistory, { params: { entityType: 'purchase_order', entityId: id } }),
    // the steps, decided by workflow: this page draws them
    load(client, API_ROUTES.purchaseOrderApprovalSteps, { params: { id } }),
    load(client, API_ROUTES.blockedApprovals, {}),
    load(client, API_ROUTES.whoami, {}),
    load(client, API_ROUTES.myEntitlements, {}),
  ]);
  // every decision needs `approve_po` on the server (super admins with `manage_users` may also approve)
  const isSuperAdmin = me.kind === 'ok' && me.data.actions.includes('manage_users');
  const mayDecide = me.kind === 'ok' && (me.data.actions.includes('approve_po') || isSuperAdmin);
  // renumbering answers to `create_po` (`route-grants.ts`): finance and the accountant reach the order without it
  const mayRename = me.kind === 'ok' && me.data.actions.includes('create_po');

  if (one.kind !== 'ok') return answer(one, { what: 'This order', backHref: listHref, backLabel: 'Back to Orders' });
  const order = one.data;
  // an order on another project, or on none, is not this project's to show
  if (projectId !== undefined && order.projectId !== projectId) {
    return <NotFoundState what="This order" backHref={listHref} backLabel="Back to Orders" />;
  }

  // the vendors a draft's vendor can be changed to, every one of them (a first page would leave the order's own vendor off
  // the choice once a firm has more): read only for a draft this login may edit (CF-PO-03)
  const vendorChoices =
    order.state !== 'cancelled' && mayRename && lines.kind === 'ok'
      ? await everyRow((cursor) => load(client, API_ROUTES.listVendors, { query: { limit: '200', ...(cursor === undefined ? {} : { cursor }) } }))
      : null;

  // the order's project by its id: not a search of the first window of projects, which a later one was never in
  const read = order.projectId === null ? null : await load(client, API_ROUTES.getProject, { params: { projectId: order.projectId } });
  const project = read !== null && read.kind === 'ok' ? read.data : null;
  const vendorName = order.vendorName ?? 'Vendor no longer registered';

  // the BOQ items the lines came from, named by their number
  const items = lines.kind === 'ok' ? lines.data.items : [];
  const fromBoq = items.filter((l) => l.boqItemId !== null);
  const boq = project !== null && fromBoq.length > 0 ? await load(client, API_ROUTES.projectBoq, { params: { projectId: project.id } }) : null;
  const boqItemOf = new Map(boq !== null && boq.kind === 'ok' ? boq.data.items.map((b) => [b.id, b]) : []);
  const answered = vendorAnswer(order);
  const boqNumbers = fromBoq.map((l) => boqItemOf.get(l.boqItemId ?? '')).filter((b) => b !== undefined).map((b) => `${b.section} ${String(b.itemNo)}`);

  // the approvers' names: a lookup for the ids the history and the steps name, not the directory (RPT-C-12)
  const named = await namesFor(client, [
    ...(history.kind === 'ok' ? history.data.items.map((h) => h.approverId) : []),
    ...(approval.kind === 'ok' ? (approval.data.steps ?? []).map((s) => s.decidedBy) : []),
  ]);
  const personName = new Map([...named].map(([pid, n]) => [pid, n.name] as const));
  const approverLabel = (approverId: string): string => personName.get(approverId) ?? `Approver ${approverId.slice(0, 8)}`;

  const waiting = blocked.kind === 'ok' ? (blocked.data.items.find((b) => b.id === id) ?? null) : null;
  const steps = drawSteps(approval.kind === 'ok' ? approval.data.steps : null, approverLabel);
  const ownOrder = !isSuperAdmin && whoami.kind === 'ok' && waiting !== null && whoami.data.principalId === waiting.requesterId;

  const rates = new Set(items.map((l) => l.gstRate));
  const oneRate = rates.size === 1 ? [...rates][0] : undefined;
  const covered = items.filter((l) => l.contractedUnitRate !== null).length;
  const above = items.filter((l) => l.excessBp !== null && l.excessBp > 0).length;
  const lineWord = (n: number): string => `${String(n)} ${n === 1 ? 'line' : 'lines'}`;

  return (
    <>
      {/* opened: in Recent, under the firm's address wherever it was opened from, once the page is on the screen (CF-RG-10) */}
      <NoteOpened kind="order" id={id} title={order.number} subtitle={order.vendorName ?? 'Vendor no longer registered'} href={`/purchase-orders/${id}`} projectId={order.projectId} />
      {projectId !== undefined && project !== null ? (
        <ProjectPageHeader
          project={project}
          section="Procurement"
          title={order.number}
          status={<Pill tone={orderStateTone(order.state)}>{orderStateLabel(order.state)}</Pill>}
          actions={<DownloadPdf href={`${orderPath}/document`} printHref={`/po/${order.id}`} />}
          sub={
            <>
              {vendorName}
              {' · raised '}
              {indiaDay(order.createdAt)}
            </>
          }
        />
      ) : (
        <PageHeader
          crumbs={[
            { href: '/purchase-orders', label: 'Procurement' },
            { href: '/purchase-orders', label: 'Orders' },
          ]}
          title={order.number}
          status={<Pill tone={orderStateTone(order.state)}>{orderStateLabel(order.state)}</Pill>}
          actions={<DownloadPdf href={`${orderPath}/document`} printHref={`/po/${order.id}`} />}
          sub={
            <>
              {vendorName}
              {project === null ? '' : <> · <span className="nowrap">{project.code}</span></>}
              {' · raised '}
              {indiaDay(order.createdAt)}
            </>
          }
        />
      )}

      {/* the vendor's answer from their portal (CF-PO-07): a rejection is the one to act on */}
      {answered === null ? null : (
        <Notice tone={order.vendorAcceptance?.decision === 'rejected' ? 'warn' : 'neutral'} title={answered}>
          {order.vendorAcceptance?.decision === 'rejected'
            ? 'They will not supply it as it stands. Settle it with them, or raise the order with another vendor.'
            : 'They hold to it as approved.'}
        </Notice>
      )}

      {boqNumbers.length === 0 ? null : (
        <Notice tone="info" icon={<Icon name="info" />}>
          Raised from the {project?.code ?? ''} BOQ — {boqNumbers.length === 1 ? `line ${boqNumbers[0] ?? ''}` : `lines ${boqNumbers.slice(0, -1).join(', ')} and ${boqNumbers[boqNumbers.length - 1] ?? ''}`}.
          Quantities and cost rates were copied at that moment; later BOQ edits don’t change this order.
        </Notice>
      )}

      <div data-hero>
        <Hero
          ariaLabel="Total, GST included"
          eyebrow="Total, GST included"
          value={<MoneyExact wire={order.gross} />}
          sentence={
            <>
              <Money wire={order.taxable} /> before GST, and GST of <Money wire={order.gst} />{' '}
              {oneRate === undefined ? 'at the rates typed on each line' : `at the provisional ${formatBasisPoints(oneRate)} typed on every line`} — see Settings › Tax.{' '}
              {lines.kind !== 'ok'
                ? 'The lines could not be read.'
                : items.length === 0
                  ? 'No lines yet.'
                  : covered === 0
                    ? `${items.length === 1 ? 'One line, not' : `${lineWord(items.length)}, none`} covered by an agreed rate with ${vendorName}.`
                    : above === 0
                      ? `${lineWord(covered)} of ${String(items.length)} covered by an agreed rate with ${vendorName}, none above it.`
                      : `${lineWord(above)} above the agreed rate with ${vendorName}.`}{' '}
              <Money wire={order.billed} /> billed so far.
            </>
          }
          side={
            <>
              <b>{lineWord(items.length)}</b> · {covered === 0 ? 'no agreed rate to check against' : `${String(covered)} checked against an agreed rate`}
            </>
          }
          actions={
            <div className="stack">
              {order.state !== 'cancelled' && mayRename && vendorChoices !== null && vendorChoices.kind === 'ok' ? (
                <EditOrderLinesButton
                  id={order.id}
                  number={order.number}
                  version={order.version}
                  vendorId={order.vendorId}
                  vendors={vendorChoices.data.map((v) => [v.id, `${v.code} — ${v.name}`] as const)}
                  lines={items.map((l) => ({
                    lineNo: l.lineNo,
                    description: l.description,
                    hsnSac: l.hsnSac,
                    quantity: formatQuantity(l.quantityMicros),
                    uom: l.uom ?? '',
                    unitRate: formatRupees(l.unitRate),
                    gstPct: formatBasisPoints(l.gstRate).replace('%', ''),
                    tradeCode: l.tradeCode ?? '',
                  }))}
                />
              ) : null}
              {order.state === 'pending_approval' ? (
                <DecisionPane orderId={order.id} version={order.version} after={orderPath} mayDecide={mayDecide} ownOrder={ownOrder} />
              ) : order.state === 'draft' && mayRename ? (
                <>
                  <ActionButton
                    action={sendOrderForApproval.bind(null, order.id, order.version)}
                    label="Send for approval"
                    pendingLabel="Sending…"
                    className="btn primary"
                  />
                  <ActionButton
                    action={cancelOrder.bind(null, order.id, order.version)}
                    label="Cancel order"
                    pendingLabel="Cancelling…"
                    className="btn danger sm"
                    confirm={{
                      title: `Cancel ${order.number}?`,
                      body: 'A cancelled order cannot be reopened or billed against.',
                    }}
                  />
                </>
              ) : order.state === 'approved' && mayRename ? (
                <ActionButton
                  action={cancelOrder.bind(null, order.id, order.version)}
                  label="Cancel order"
                  pendingLabel="Cancelling…"
                  className="btn danger sm"
                  confirm={{
                    title: `Cancel ${order.number}?`,
                    body: 'A cancelled order cannot be reopened or billed against.',
                  }}
                />
              ) : null}
              {mayRename ? (
                <ActionButton
                  action={duplicateOrder.bind(null, order.id, listHref)}
                  label="Duplicate PO"
                  pendingLabel="Duplicating…"
                  className="btn"
                />
              ) : null}
              {mayRename && order.billed === '0' ? (
                <ActionButton
                  action={deleteOrder.bind(null, order.id, listHref)}
                  label="Delete order"
                  pendingLabel="Deleting…"
                  className="btn danger sm"
                  confirm={{
                    title: `Delete ${order.number}?`,
                    body: 'This permanently deletes the purchase order and its line items.',
                  }}
                />
              ) : null}
            </div>
          }
          {...(waiting === null
            ? {}
            : {
                owners: [
                  {
                    initial: waiting.approverRole.slice(0, 1).toUpperCase(),
                    name: waiting.stageName,
                    role: `waiting for ${waiting.approverRole} · ${String(waiting.days)} ${waiting.days === 1 ? 'day' : 'days'}`,
                  },
                ],
              })}
        />
      </div>

      <Section title="Lines" {...(lines.kind === 'ok' ? { sub: `${lineWord(items.length)} · checked against the agreed rates with ${vendorName}` } : {})} bare>
        {lines.kind !== 'ok' ? (
          <div className="card-b">
            <p className="muted">The lines could not be read.</p>
          </div>
        ) : items.length === 0 ? (
          <Empty illustration="orders" title="No lines on this order" size="narrow">
            An order raised from the BOQ carries its lines; this one has none yet.
          </Empty>
        ) : (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th className="num p3">#</th>
                  <th className="p1">Item</th>
                  <th className="num p2">Quantity</th>
                  <th className="num p2">Rate</th>
                  <th className="num p3">Agreed rate</th>
                  <th className="num p1">Amount</th>
                  <th className="p2">Check</th>
                </tr>
              </thead>
              <tbody>
                {items.map((l) => {
                  const b = l.boqItemId === null ? undefined : boqItemOf.get(l.boqItemId);
                  return (
                    <tr key={l.lineNo}>
                      <td className="num p3">{l.lineNo}</td>
                      <td className="p1">
                        {l.description}
                        {b === undefined && l.tradeCode === null ? null : (
                          <span className="sub">
                            {b === undefined ? '' : `BOQ ${b.section} ${String(b.itemNo)}`}
                            {b !== undefined && l.tradeCode !== null ? ' · ' : ''}
                            {l.tradeCode ?? ''}
                          </span>
                        )}
                      </td>
                      <td className="num p2">
                        {formatQuantity(l.quantityMicros)}
                        {/* the line's own unit, as the order and its PDF state it (0141): none for a line written without one */}
                        {l.uom === null ? '' : ` ${l.uom}`}
                      </td>
                      <td className="num p2">
                        <MoneyExact wire={l.unitRate} />
                      </td>
                      <td className="num p3">
                        {l.contractedUnitRate === null ? (
                          <span className="muted" title="No agreed rate for this item with this vendor">
                            —
                          </span>
                        ) : (
                          <MoneyExact wire={l.contractedUnitRate} />
                        )}
                      </td>
                      <td className="num p1">
                        <MoneyExact wire={l.amount} />
                      </td>
                      <td className="p2">
                        {l.excessBp === null ? (
                          <span className="muted">No agreed rate</span>
                        ) : l.excessBp > 0 ? (
                          <Pill tone="warn">{formatBasisPoints(l.excessBp)} above</Pill>
                        ) : (
                          <Pill tone="ok">Agreed rate</Pill>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={5}>Before GST, calculated for you</td>
                  <td className="num">
                    <MoneyExact wire={order.taxable} />
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </Section>

      <Section title="Approval" {...(steps === null ? {} : { sub: `${String(steps.length)} ${steps.length === 1 ? 'step' : 'steps'} — the chain this organisation configured` })}>
        {steps === null ? (
          <Empty illustration="approvals" title="No approval chain is configured" size="narrow">
            Nothing decides who approves what yet, so every decision is refused rather than let through by default.
          </Empty>
        ) : (
          <Stepper steps={steps} />
        )}
      </Section>

      <Section title="Activity" sub="every change is recorded" bare>
        {history.kind !== 'ok' ? (
          <div className="card-b">
            <p className="muted">The history could not be read.</p>
          </div>
        ) : history.data.items.length === 0 ? (
          <Empty illustration="approvals" title="No decision has been recorded" size="narrow">
            Nothing has been approved or declined on this order yet.
          </Empty>
        ) : (
          <ul className="list">
            {history.data.items.map((entry) => (
              <li key={entry.id}>
                <div>
                  {approverLabel(entry.approverId)} {entry.decision === 'approved' ? 'approved it' : entry.decision === 'rejected' ? 'declined it' : entry.decision} at {entry.stageName}
                  {entry.remarks === '' ? null : <small>{entry.remarks}</small>}
                  {entry.round < order.approvalRound || (order.state === 'draft' && entry.round === order.approvalRound) ? (
                    <small>On an earlier version of this order.</small>
                  ) : null}
                </div>
                <span className="muted">{entry.occurredAt.slice(0, 16).replace('T', ' ')}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {pdfSaid === undefined ? null : <Notice tone="warn" title={pdfSaid}>Nothing else has changed on this order.</Notice>}

      <PoTermsEditor orderId={order.id} canEdit={mayRename && order.state !== 'cancelled'} />

      {mayRename ? (
        <Section title="Number" sub="rename this order">
          <RenameOrderForm id={order.id} number={order.number} version={order.version} />
        </Section>
      ) : null}

      <RecordDiscussion entityType="purchase_order" entityId={order.id} revalidateTo={orderPath} />
    </>
  );
}

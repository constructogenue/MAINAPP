import { lookupPages } from '../../../../lib/lookup-pages';
import { NoteOpened } from '../../../_components/note-opened';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES, type VendorPayment } from '@cog/contracts';
import { formatBasisPoints } from '@cog/money';
import { AppliedFilters, AttachmentClip, type Column, ColumnControl, DayDate, Empty, Icon, KebabMenu, ListCard, ListPager, ListTable, ListToolbar, load, Money, MoneyExact, MoneyOut, Notice, PageHeader, Pill, RecordPane, Refusal, type Row, Section, Stat, StatRow, UnreachableState } from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { openedById } from '../../../../lib/opened-by-id';
import { Unopened } from '../../../_components/unopened';
import { columnsIn, terms } from '../../../../lib/terms';
import { exportHref } from '../../../../lib/export';
import { myEntitlements, mayExportLists } from '../../../../lib/may-export';
import { applied, listAddress, pageSizeOf, withView } from '../../../../lib/lists';
import { pageLinks, pageState } from '../../../../lib/paging';
import { chooseColumns } from '../../../actions/preferences';
import { ViewsMenu } from '../../../_components/views-menu';
import { NewPaymentRequestDrawer } from './request-drawer';
import { RequestDecisionButtons } from './remit-button';

export const metadata = { title: 'Payments · Money' };
export const dynamic = 'force-dynamic';

/**
 * Money › Payments — `docs/design/09-money.html`, "Payments".
 *
 * *See what went out, what was deducted and what was withheld, voucher by
 * voucher, before the tax is deposited.*
 *
 * Every figure is the server's: gross, taxable value, tax deducted at the
 * provisional rate, retention at the order's rate, net paid. Where a rate is
 * shown it says *Provisional*; a voucher computed from a provisional value
 * says *Draft: provisional rates* — a generated statutory document resting on
 * a value no chartered accountant has verified (ADR-0014 addendums;
 * STATUTORY_OUTPUTS=draft), never sent to Tally. The voucher's project is
 * its order's, resolved when the voucher is open.
 */
const LIST = 'payments';
const BASE = '/money/payments';
const FILTER_KEYS = ['vendor', 'q'] as const;
const VALUE = 'See what went out, what was deducted and what was withheld, voucher by voucher, before the tax is deposited.';

const COLUMNS: readonly Column[] = [
  { key: 'on', label: 'Paid on', p: 3, num: true, date: true },
  { key: 'voucher', label: 'Voucher', p: 1 },
  { key: 'to', label: 'Paid to', p: 3 },
  { key: 'for', label: 'For', p: 3 },
  { key: 'tax', label: 'Tax', p: 2, num: true },
  { key: 'net', label: 'Net paid', p: 2, num: true },
  { key: 'clip', label: '', p: 3, clip: true },
];

const REASONS: Readonly<Record<string, string>> = {
  deducted: 'Deducted',
  higher_rate_no_valid_pan: 'Deducted at the no-PAN rate',
  below_threshold: 'Below the threshold',
  transporter_declaration: 'Transporter declaration on file',
  no_section: 'No section on the vendor',
  buyer_not_covered: '194Q does not apply to you',
  retention_release: 'Retention released',
};

export default async function PaymentsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }): Promise<ReactNode> {
  const raw = await searchParams;
  const client = await apiAsCaller();

  const viewId = raw['view'] ?? null;
  const views = viewId === null ? null : await load(client, API_ROUTES.savedViews, { query: { list: LIST } });
  const view = views === null || views.kind !== 'ok' ? null : (views.data.items.find((v) => v.id === viewId) ?? null);
  const params = withView(raw, view?.criteria ?? null);

  const vendorFilter = params['vendor'] ?? '';
  // the voucher number, the UTR, the bill or the payee (D-19)
  const q = (params['q'] ?? '').trim();
  const anyFilter = vendorFilter !== '' || q !== '';
  const limit = pageSizeOf(params);
  const paging = pageState(params, '', limit);
  const openId = params['payment'] ?? null;

  // "New payment" (`?new=1`): a payment is made against a bill, so the form offers the bills that are due (CF-CRM-13)
  const paying = raw['new'] === '1';
  const [t, list, everyPayment, vendors, prefs, me, due, prList, pos, allProjects, rollup] = await Promise.all([
    terms(),
    load(client, API_ROUTES.listPayments, { query: { ...paging.query, ...(vendorFilter === '' ? {} : { vendorId: vendorFilter }), ...(q === '' ? {} : { q }) } }),
    anyFilter ? load(client, API_ROUTES.listPayments, { query: { limit: '1' } }) : null,
    lookupPages((query) => load(client, API_ROUTES.listVendors, { query })),
    load(client, API_ROUTES.preferences, {}),
    myEntitlements(),
    load(client, API_ROUTES.listBills, { query: { view: 'due', limit: '50' } }),
    load(client, API_ROUTES.listPaymentRequests, {}),
    lookupPages((query) => load(client, API_ROUTES.listPurchaseOrders, { query })),
    lookupPages((query) => load(client, API_ROUTES.listProjects, { query })),
    load(client, API_ROUTES.projectRollup, {}),
  ]);
  const { hrefFor, perPageHrefs, clearAll, criteria } = listAddress(BASE, params, FILTER_KEYS);

  if (list.kind === 'unreachable') return <UnreachableState />;

  const mayShare = me.kind === 'ok' && me.data.actions.includes('manage_settings');
  // the view's own columns when it chose some (CF-CRM-10), else the person's
  const chosen = view?.columns ?? (prefs.kind === 'ok' ? (prefs.data.columns[LIST] ?? null) : null);
  const columns = columnsIn(COLUMNS, t).filter((c) => c.p === 1 || chosen === null || chosen.includes(c.key));
  const vendorNameOf = new Map(vendors.kind === 'ok' ? vendors.data.items.map((v) => [v.id, v.name]) : []);
  const chips = applied(hrefFor, [
    { key: 'vendor', label: t.vendor, value: vendorFilter, show: (v) => vendorNameOf.get(v) ?? v },
    { key: 'q', label: 'Search', value: q },
  ]);
  const summary = list.kind === 'ok' ? list.data.summary : null;

  const projectNameById = new Map(allProjects.kind === 'ok' ? allProjects.data.items.map((p) => [p.id, `${p.code} — ${p.name}`]) : []);
  const vendorChoices = vendors.kind === 'ok' ? vendors.data.items.filter((v) => v.status === 'active').map((v) => ({ id: v.id, name: v.name })) : [];
  const orderById = new Map(pos.kind === 'ok' ? pos.data.items.map((o) => [o.id, o]) : []);
  const rollupById = new Map(rollup.kind === 'ok' ? rollup.data.items.map((r) => [r.id, r]) : []);
  const orderChoices = pos.kind === 'ok'
    ? pos.data.items.map((o) => ({
        id: o.id,
        number: o.number,
        vendorId: o.vendorId,
        projectId: o.projectId,
        projectName: o.projectId ? (projectNameById.get(o.projectId) ?? '') : '',
        gross: o.gross,
        paid: o.paid ?? '0',
        balance: o.balance ?? o.gross,
      }))
    : [];
  const stageFilter = raw['stage'] ?? 'pending';
  const prItems = prList.kind === 'ok' ? prList.data.items : [];
  const prSummary = prList.kind === 'ok' ? prList.data.summary : null;
  // Once approved or remitted, payment requests move to Reports and no longer appear in Payments.
  const activePrs = prItems.filter(
    (item) => item.stage === 'procurement' || item.stage === 'finance' || item.stage === 'director' || item.stage === 'rejected',
  );
  const filteredPrs = activePrs.filter((item) => {
    if (vendorFilter && item.vendorId !== vendorFilter) return false;
    if (q && ![item.requestNo, item.vendorName, item.projectName, item.poNumber].join(' ').toLowerCase().includes(q.toLowerCase())) return false;
    if (stageFilter === 'pending') return item.stage === 'procurement' || item.stage === 'finance' || item.stage === 'director';
    return item.stage === stageFilter;
  });

  const header = (
    <PageHeader
      crumbs={[{ href: '/money/bills', label: 'Money' }]}
      title="Payment Requests"
      help={VALUE}
      sub="Review vendor requests here. Record payments for approved requests in Reports."
      more={<KebabMenu sortHrefs={[]} exportHref={(await mayExportLists()) ? exportHref('payments', { vendor: vendorFilter, q }, ['vendor', 'q']) : undefined} refreshHref={hrefFor({})} />}
      primary={
        <div className="row">
          <Link className="btn" href="/reports">
            Reports
          </Link>
          <Link className="btn" href="/money/bills?view=due">
            Bills due
          </Link>
          {vendors.kind === 'ok' && pos.kind === 'ok' && allProjects.kind === 'ok' ? (
            <NewPaymentRequestDrawer vendors={vendorChoices} orders={orderChoices} />
          ) : (
            <span role="alert">Payment details unavailable. <Link href={hrefFor({})}>Retry</Link></span>
          )}
        </div>
      }
    />
  );

  if (list.kind === 'refused') {
    return (
      <>
        {header}
        <ListCard label="Payments">
          <div className="card-b">
            <Refusal error={list.error} />
          </div>
        </ListCard>
      </>
    );
  }
  const s = list.data.summary;
  const month = s.paidThisMonth;
  const links = pageLinks(paging, list.data, hrefFor, limit);
  const totalCount = everyPayment !== null && everyPayment.kind === 'ok' ? everyPayment.data.count : list.data.count;
  const onPage = openId === null ? null : (list.data.items.find((x) => x.id === openId) ?? null);
  // the payment the address names opens wherever the list's pages put it, read by its id (CF-MNY-08): a back-dated one past the
  // first page, the one a release or a payment sends here. What stops it from opening is said, not drawn as nothing
  const sought =
    openId === null || onPage !== null
      ? null
      : await openedById(openId, () => load(client, API_ROUTES.getPayment, { params: { paymentId: openId } }));
  const open = onPage ?? (sought !== null && sought.kind === 'ok' ? sought.data : null);
  const unopened = <Unopened sought={sought} noun="payment" notFound={<>It is not among the payments you can see: the link may be old.</>} />;
  // the voucher's project is its order's
  const order = open === null ? null : await load(client, API_ROUTES.getPurchaseOrder, { params: { id: open.purchaseOrderId } });
  const projects = order !== null && order.kind === 'ok' && order.data.projectId !== null ? await load(client, API_ROUTES.getProject, { params: { projectId: order.data.projectId } }) : null;
  const project = projects !== null && projects.kind === 'ok' ? projects.data : null;

  const rows: Row[] = list.data.items.map((p) => ({
    key: p.id,
    href: hrefFor({ payment: p.id }),
    open: p.id === openId,
    selectLabel: p.number,
    cells: [
      <DayDate key="o" iso={p.paidOn} />,
      <span key="v">{p.number}</span>,
      <span key="t">{p.payeeName}</span>,
      p.kind === 'bill' ? <span key="f">{p.billNumber ?? ''}</span> : <span key="f" className="muted">Retention released</span>,
      <MoneyExact key="x" wire={p.tdsAmount} />,
      <MoneyOut key="n">
        <MoneyExact wire={p.netPaid} />
      </MoneyOut>,
      <AttachmentClip key="c" what={p.reference === '' ? null : 'the bank’s advice'} />,
    ],
    detail: (
      <>
        <DayDate iso={p.paidOn} /> · {p.payeeName} · {p.kind === 'bill' ? (p.billNumber ?? '') : 'retention released'}
      </>
    ),
  }));

  const toolbar = (
    <ListToolbar
      formAction={BASE}
      search={{ name: 'q', placeholder: 'Voucher, UTR, bill or payee', value: q, label: 'Voucher, UTR, bill or payee' }}
      hidden={viewId === null ? {} : { view: viewId }}
      compact={open !== null}
      filters={[
        {
          key: 'vendor',
          label: t.vendor,
          value: vendorFilter === '' ? null : (vendorNameOf.get(vendorFilter) ?? vendorFilter),
          control: (
            <div className="field">
              <label htmlFor="f-vendor">{t.vendor}</label>
              <select id="f-vendor" name="vendor" defaultValue={vendorFilter}>
                <option value="">All</option>
                {[...vendorNameOf].map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          ),
        },
      ]}
      columns={<ColumnControl listKey={LIST} columns={columnsIn(COLUMNS, t).map((c) => ({ key: c.key, label: c.label === '' ? 'Attachment' : c.label, locked: c.p === 1 }))} chosen={chosen} action={chooseColumns.bind(null, BASE)} compact={open !== null} />}
      exportHref={(await mayExportLists()) ? exportHref('payments', { vendor: vendorFilter, q }, ['vendor', 'q']) : undefined}
    />
  );

  const body =
    totalCount === 0 ? (
      <Empty illustration="money" title="Nothing paid yet">
        A payment is made from an acknowledged bill, on <Link href="/money/bills">Bills</Link>; the voucher lands here with what was deducted and withheld.
      </Empty>
    ) : rows.length === 0 ? (
      <Empty
        illustration="search"
        variant="filtered"
        title={`No payment matches ${chips.length === 1 ? 'this filter' : 'these filters'}`}
        action={
          <a className="btn primary" href={clearAll}>
            {chips.length === 1 ? 'Clear the filter' : 'Clear the filters'}
          </a>
        }
      >
        {chips.map((c) => `${c.label} ${c.value}`).join(' · ')}. Widen it, or drop it.
      </Empty>
    ) : (
      <ListTable label="Payments" columns={columns} rows={rows} />
    );

  const pane = open === null ? undefined : <Voucher payment={open} project={project} backHref={hrefFor({ payment: undefined })} />;

  return (
    <>
      {header}

      {prSummary ? (
        <StatRow n={4}>
          <Stat label="Total Awaiting" value={<Money wire={prSummary.totalAwaiting} />} note={`${prSummary.awaitingCount} pending`} disc={{ hue: 'yellow', icon: 'due' }} />
          <Stat label="Procurement" value={<Money wire={prSummary.procurementTotal} />} note={`${prSummary.procurementCount} in review`} disc={{ hue: 'teal', icon: 'voucher' }} />
          <Stat label="Finance" value={<Money wire={prSummary.financeTotal} />} note={`${prSummary.financeCount} TDS & ledger`} disc={{ hue: 'purple', icon: 'held' }} />
          <Stat label="Director" value={<Money wire={prSummary.directorTotal} />} note={`${prSummary.directorCount} final auth`} disc={{ hue: 'red', icon: 'voucher' }} />
        </StatRow>
      ) : null}

      {prList.kind === 'unreachable' ? (
        <div className="card card-b" role="alert">Payment requests could not be loaded. <Link href={hrefFor({})}>Retry</Link></div>
      ) : prList.kind === 'refused' ? (
        <Refusal error={prList.error} />
      ) : (
      <Section
        title="Approval Pipeline"
        sub="Procurement → Finance → Director → Reports Remittance"
        action={
          <nav className="subtabs" aria-label="Pipeline stages">
            <Link href={hrefFor({ stage: 'pending' })} {...(stageFilter === 'pending' ? { 'aria-current': 'page' as const } : {})}>All Pending ({prSummary?.awaitingCount ?? 0})</Link>
            <Link href={hrefFor({ stage: 'procurement' })} {...(stageFilter === 'procurement' ? { 'aria-current': 'page' as const } : {})}>Procurement ({prSummary?.procurementCount ?? 0})</Link>
            <Link href={hrefFor({ stage: 'finance' })} {...(stageFilter === 'finance' ? { 'aria-current': 'page' as const } : {})}>Finance ({prSummary?.financeCount ?? 0})</Link>
            <Link href={hrefFor({ stage: 'director' })} {...(stageFilter === 'director' ? { 'aria-current': 'page' as const } : {})}>Director ({prSummary?.directorCount ?? 0})</Link>
            <Link href={hrefFor({ stage: 'rejected' })} {...(stageFilter === 'rejected' ? { 'aria-current': 'page' as const } : {})}>Rejected</Link>
          </nav>
        }
      >
        {filteredPrs.length === 0 ? (
          <Empty illustration="money" title="No payment requests in this stage">
            Raise a new payment request above to enter the Treasury approval pipeline.
          </Empty>
        ) : (
          <div className="tbl-wrap">
            <table className="tbl" data-stack="fields">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Vendor / Project</th>
                  <th>Mode</th>
                  <th className="num">P.O Value</th>
                  <th className="num">Paid</th>
                  <th className="num">Requested / TDS</th>
                  <th className="num">Net payable</th>
                  <th className="num">Current PO balance</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredPrs.map((req) => {
                  const linkedPo = req.purchaseOrderId ? orderById.get(req.purchaseOrderId) : undefined;
                  const linkedRollup = req.projectId ? rollupById.get(req.projectId) : undefined;
                  return (
                  <tr key={req.id}>
                    <td data-label="Request">
                      <strong>{req.requestNo}</strong>
                      <div className="sub"><DayDate iso={req.createdAt} /></div>
                    </td>
                    <td data-label="Vendor / Project">
                      <strong>{req.vendorName}</strong>
                      <div className="sub">
                        {req.projectName || 'General'}
                        {req.poNumber ? ` · ${req.poNumber}` : ''}
                      </div>
                    </td>
                    <td data-label="Mode"><Pill tone="idle">{req.paymentMode}</Pill></td>
                    <td data-label="PO value" className="num"><MoneyExact wire={req.poValue} /></td>
                    <td data-label="Paid" className="num">{!req.purchaseOrderId ? 'No PO' : linkedPo ? <MoneyExact wire={linkedPo.paid ?? '0'} /> : 'Unavailable'}</td>
                    <td data-label="Requested / TDS" className="num">
                      <MoneyExact wire={req.requestedAmount} />
                      <div className="muted">TDS <MoneyExact wire={req.tdsAmount} /></div>
                    </td>
                    <td data-label="Net payable" className="num"><strong><MoneyExact wire={req.netAmount} /></strong></td>
                    <td data-label="Current PO balance" className="num">{!req.purchaseOrderId ? 'No PO' : linkedPo ? <MoneyExact wire={linkedPo.balance ?? req.poValue} /> : 'Unavailable'}</td>
                    <td data-label="Stage">
                      <Pill
                        tone={
                          req.stage === 'remitted' || req.stage === 'approved'
                            ? 'ok'
                            : req.stage === 'rejected'
                              ? 'bad'
                              : 'waiting'
                        }
                      >
                        {req.stage}
                      </Pill>
                    </td>
                    <td data-label="Action">
                      {req.stage === 'rejected' || req.stage === 'procurement' || req.stage === 'finance' || req.stage === 'director' ? (
                        <RequestDecisionButtons
                          request={req}
                          poPaid={linkedPo?.paid ?? null}
                          poBalance={linkedPo?.balance ?? null}
                          projectInflow={linkedRollup?.inflow ?? null}
                          projectOutflow={linkedRollup?.outflow ?? null}
                          projectCollectionPct={linkedRollup?.collectionPct ?? null}
                        />
                      ) : req.stage === 'approved' ? (
                        <Link className="btn sm" href="/reports">
                          Remit in Reports
                        </Link>
                      ) : req.stage === 'remitted' ? (
                        <span className="muted">UTR: {req.utrReference}</span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      )}

      <StatRow n={4}>
        <Stat label="Paid this month" value={<MoneyOut><Money wire={month.net} /></MoneyOut>} note="net, as it left the bank" disc={{ hue: 'red', icon: 'voucher' }} />
        {/* the deposit is the firm's, per deductor: a login that reaches only its own projects would read a part as the whole (ADR-0018) */}
        {me.kind === 'ok' && !me.data.actions.includes('see_all_projects') ? null : (
          <Stat label="Tax deducted this month" value={<Money wire={month.tds} />} note="to deposit by the 7th of next month" disc={{ hue: 'yellow', icon: 'due' }} />
        )}
        <Stat label="Retention withheld this month" value={<Money wire={month.retention} />} note="held against orders" disc={{ hue: 'purple', icon: 'held' }} />
        <Stat label="Retention held" value={<Money wire={s.retentionHeld} />} note="withheld and not yet released" disc={{ hue: 'purple', icon: 'held' }} />
      </StatRow>

      {unopened}
      <div data-hero>
        <ListCard
          label="Payments"
          toolbar={totalCount === 0 ? undefined : toolbar}
          applied={<AppliedFilters applied={chips} clearAllHref={clearAll} />}
          pager={
            totalCount === 0 ? undefined : (
              <ListPager
                from={links.shown.from}
                to={links.shown.to}
                total={list.data.count}
                unit="payments"
                perPage={limit}
                prevHref={links.prev}
                nextHref={links.next}
                perPageHrefs={perPageHrefs}
                {...(anyFilter ? { filteredFrom: totalCount } : {})}
              />
            )
          }
          {...(pane === undefined ? {} : { pane })}
        >
          {body}
        </ListCard>
      </div>

      {paying && me.kind === 'ok' && me.data.actions.includes('create_payment') ? (
        <Section bare title="Pay a bill">
          <div className="card-b" id="pay-a-bill">
            <p className="muted">A payment is made against a bill that has been acknowledged. Choose the bill; its page takes the date and the bank reference.</p>
            <form method="get" action="/money/bills">
              <input type="hidden" name="view" value="due" />
              {due !== null && due.kind === 'ok' && due.data.items.length > 0 ? (
                <div className="field">
                  <label htmlFor="pay-bill">Bill</label>
                  <select id="pay-bill" name="bill" required defaultValue="" {...(due.data.count > due.data.items.length ? { 'aria-describedby': 'pay-bill-cut' } : {})}>
                    <option value="">Choose…</option>
                    {due.data.items.map((b) => (
                      <option key={b.id} value={b.id}>
                        {`${b.billNumber} · ${b.vendorName}`}
                      </option>
                    ))}
                  </select>
                  {/* the choice holds one window of what is due: a longer list says so, and where the rest are */}
                  {due.data.count > due.data.items.length ? (
                    <p className="hint" id="pay-bill-cut">
                      These are the first {due.data.items.length} of {due.data.count} bills due, soonest first. To pay another, search for it in{' '}
                      <Link href="/money/bills?view=due">Bills due</Link>.
                    </p>
                  ) : null}
                </div>
              ) : due !== null && due.kind === 'refused' ? (
                <Refusal error={due.error} />
              ) : due !== null && due.kind === 'unreachable' ? (
                <Notice tone="bad" title="The bills that are due could not be read">
                  The service did not answer, so what is due to be paid is not known. Try again in a moment.
                </Notice>
              ) : (
                <p className="muted">Nothing is due to be paid. A bill is due once it is acknowledged with its taxable value, GST and due date.</p>
              )}
              <div className="actions">
                <button type="submit" className="btn primary">
                  {due !== null && due.kind === 'ok' && due.data.items.length > 0 ? 'Open the bill' : 'See the bills'}
                </button>
              </div>
            </form>
          </div>
        </Section>
      ) : null}
    </>
  );
}

function Voucher({ payment, project, backHref }: { payment: VendorPayment; project: { readonly id: string; readonly code: string } | null; backHref: string }): ReactNode {
  return (
    <>
    {/* the shell's Recent lists the voucher opened (CF-RG-10), back to this pane */}
    <NoteOpened kind="payment" id={payment.id} title={`Payment voucher ${payment.number}`} subtitle={payment.payeeName} href={`${BASE}?payment=${payment.id}`} projectId={project?.id ?? null} />
    <RecordPane
      title={`Payment voucher ${payment.number}`}
      sub={
        <>
          {payment.payeeName} · {payment.kind === 'bill' ? (payment.billNumber ?? '') : 'retention released'}
          {project === null ? '' : <> · <Link href={`/projects/${project.id}`}>{project.code}</Link></>}
        </>
      }
      backHref={backHref}
      closeHref={backHref}
      fullHref={`/purchase-orders/${payment.purchaseOrderId}`}
    >
      {payment.provisional ? (
        <Notice tone="warn" title="Draft: provisional rates">
          The tax on this voucher was worked out from values a chartered accountant has not yet verified. Unless drafts are switched on, it is refused — and a draft is never sent to Tally.
        </Notice>
      ) : null}
      <div className="figbox">
        <div className="fig">
          <MoneyExact wire={payment.netPaid} />
        </div>
      </div>
      <dl className="kv">
        <dt>Paid to</dt>
        <dd>
          {payment.payeeName}
          {payment.payeePan === null ? ' · no PAN on file' : ` · ${payment.payeePan}`}
        </dd>
        <dt>{payment.kind === 'bill' ? 'Bill' : 'Released'}</dt>
        <dd>{payment.billNumber ?? 'Retention held against the order'}</dd>
        <dt>Paid on</dt>
        <dd>
          <DayDate iso={payment.paidOn} />
          {payment.reference === '' ? '' : ` · ${payment.reference}`}
        </dd>
        <dt>Gross</dt>
        <dd>
          <Money wire={payment.grossAmount} />
        </dd>
        <dt>Taxable value</dt>
        <dd>
          <Money wire={payment.taxableAmount} />
        </dd>
        <dt>Tax deducted</dt>
        <dd>
          <Money wire={payment.tdsAmount} />
          {payment.tdsSection === null ? null : (
            <>
              {` · ${payment.tdsSection}`}
              {payment.tdsRateBp === null ? '' : ` at ${formatBasisPoints(payment.tdsRateBp)}`} <Pill tone={payment.provisional ? 'warn' : 'ok'}>{payment.provisional ? 'Provisional' : 'Verified'}</Pill>
            </>
          )}
          <br />
          <span className="muted">{REASONS[payment.tdsReason] ?? payment.tdsReason}</span>
        </dd>
        <dt>Retention withheld</dt>
        <dd>
          <Money wire={payment.retentionWithheld} />
        </dd>
        <dt>Net paid</dt>
        <dd>
          <Money wire={payment.netPaid} />
        </dd>
        <dt>Tally</dt>
        <dd>
          <span className="muted">{payment.provisional ? 'Not sent — a voucher resting on a provisional rate never is' : 'Not sent'}</span>
        </dd>
      </dl>
    </RecordPane>
    </>
  );
}


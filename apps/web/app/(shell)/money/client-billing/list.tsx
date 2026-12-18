import { NoteOpened } from '../../../_components/note-opened';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES, type ClientInvoice, type Project } from '@cog/contracts';
import { formatBasisPoints } from '@cog/money';
import { AppliedFilters, AttachmentClip, type Column, ColumnControl, type Crumb, DayDate, Empty, Icon, KebabMenu, ListCard, ListPager, ListTable, ListToolbar, load, Money, MoneyExact, MoneyIn, Notice, OweCard, PageHeader, Pill, RecordPane, Refusal, type Row, Section, Stat, UnreachableState } from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { openedById } from '../../../../lib/opened-by-id';
import { Unopened } from '../../../_components/unopened';
import { exportHref } from '../../../../lib/export';
import { myEntitlements, mayExportLists } from '../../../../lib/may-export';
import { applied, listAddress, pageSizeOf, withView } from '../../../../lib/lists';
import { pageLinks, pageState } from '../../../../lib/paging';
import { chooseColumns } from '../../../actions/preferences';
import { ViewsMenu } from '../../../_components/views-menu';
import { ProjectPageHeader } from '../../projects/[projectId]/header';
import { CancelInvoiceForm, ConvertClientDocForm, RaiseInvoiceForm, ReceiptSection, SendClientDocForm } from './forms';
import { DownloadPdf } from '../../purchase-orders/[id]/download-pdf';

/** What the pane says when its PDF did not come straight back (the document route's `pdf`). */
const PDF_WORDS: Readonly<Record<string, string>> = {
  waiting: 'The PDF is still being made. Press Download the PDF again in a moment.',
  failed: 'The PDF could not be made. Press Download the PDF again in a moment; if it keeps happening, tell us.',
  unreachable: 'The API is not reachable, so the PDF cannot be fetched.',
  refused: 'The PDF could not be made for this invoice.',
};

/**
 * Money › Client billing — `docs/design/09-money.html`, "Client billing".
 *
 * *Know what each client still owes and when it is expected, before the
 * month closes.*
 *
 * The list on the pattern with the receivables owe card and its stats over
 * every invoice (the firm's, or the project's inside one), the Project column
 * and filter at the firm level, and the tax invoice beside the list
 * (`?invoice=`): its figure, its facts, GST at the provisional rate marked
 * so, and the two things its state takes — record a receipt, or cancel it.
 * An invoice resting on a provisional rate is a draft (ADR-0014 addendums;
 * STATUTORY_OUTPUTS=draft) and says so. Every figure is the server's.
 */
const FIRM_KEYS = ['docType', 'project', 'state', 'q'] as const;
const PROJECT_KEYS = ['docType', 'state', 'q'] as const;
const VALUE = 'Send quotes, proforma invoices and GST tax invoices to clients, track sends and receivables.';

const DOC_TYPE_LABEL: Record<string, string> = {
  quote: 'Quote',
  proforma: 'Proforma',
  tax_invoice: 'Tax Invoice',
};

const FIRM_COLUMNS: readonly Column[] = [
  { key: 'dated', label: 'Dated', p: 3, num: true, date: true },
  { key: 'invoice', label: 'Document', p: 1 },
  { key: 'type', label: 'Type', p: 2 },
  { key: 'client', label: 'Client', p: 3 },
  { key: 'project', label: 'Project', p: 3 },
  { key: 'status', label: 'Status', p: 2 },
  { key: 'total', label: 'Total', p: 2, num: true },
  { key: 'received', label: 'Received', p: 2, num: true },
  { key: 'clip', label: '', p: 3, clip: true },
];

function status(i: ClientInvoice, today: string): ReactNode {
  if (i.state === 'cancelled') return <Pill tone="idle">Cancelled</Pill>;
  if (i.docType !== 'tax_invoice') {
    return i.sendCount > 0 ? <Pill tone="ok">Sent ({i.sendCount})</Pill> : <Pill tone="idle">Draft</Pill>;
  }
  if (i.balance === '0') return <Pill tone="ok">Paid</Pill>;
  if (i.expectedOn < today) return <Pill tone="warn">Overdue</Pill>;
  return i.sendCount > 0 ? <Pill tone="active">Sent · Due</Pill> : <Pill tone="idle">Due</Pill>;
}

export async function ClientBillingList({ params: raw, project, base }: { params: Record<string, string | undefined>; project: Project | null; base?: string }): Promise<ReactNode> {
  const client = await apiAsCaller();
  const LIST = project === null ? 'client-billing' : 'project-client-billing';
  const BASE = base ?? (project === null ? '/money/client-billing' : `/projects/${project.id}/client-billing`);
  const KEYS = project === null ? FIRM_KEYS : PROJECT_KEYS;
  const COLUMNS = project === null ? FIRM_COLUMNS : FIRM_COLUMNS.filter((c) => c.key !== 'project');

  const viewId = raw['view'] ?? null;
  const viewsRead = load(client, API_ROUTES.savedViews, { query: { list: LIST } });
  const view = viewId === null ? null : await viewsRead.then((views) => views.kind !== 'ok' ? null : (views.data.items.find((v) => v.id === viewId) ?? null));
  const params = withView(raw, view?.criteria ?? null);

  const projectFilter = project === null ? (params['project'] ?? '') : project.id;
  const docTypeAsked = params['docType'] ?? '';
  const docTypeFilter = docTypeAsked === 'quote' || docTypeAsked === 'proforma' || docTypeAsked === 'tax_invoice' ? docTypeAsked : '';
  const stateAsked = params['state'] ?? '';
  const stateFilter = stateAsked === 'issued' || stateAsked === 'cancelled' ? stateAsked : '';
  const q = (params['q'] ?? '').trim();
  const isInflowsTab = params['tab'] === 'inflows';
  const anyFilter = (project === null && projectFilter !== '') || stateFilter !== '' || q !== '';
  const limit = pageSizeOf(params);
  const paging = pageState(params, '', limit);
  const openId = params['invoice'] ?? null;

  const [views, list, ageing, projects, prefs, me] = await Promise.all([
    viewsRead,
    load(client, API_ROUTES.listClientInvoices, { query: { ...paging.query, ...(projectFilter === '' ? {} : { projectId: projectFilter }), ...(docTypeFilter === '' ? {} : { docType: docTypeFilter }), ...(stateFilter === '' ? {} : { state: stateFilter }), ...(q === '' ? {} : { q }) } }),
    load(client, API_ROUTES.receivablesAgeing, { query: project === null ? {} : { projectId: project.id } }),
    load(client, API_ROUTES.listProjects, { query: { limit: '200' } }),
    load(client, API_ROUTES.preferences, {}),
    myEntitlements(),
  ]);
  const { hrefFor, perPageHrefs, clearAll, criteria } = listAddress(BASE, params, KEYS);

  if (list.kind === 'unreachable') return <UnreachableState />;

  const mayShare = me.kind === 'ok' && me.data.actions.includes('manage_settings');
  // raising, sending, converting, receipting and cancelling client billing documents answer to `client_billing` on the server (`route-grants.ts`)
  const mayBill = me.kind === 'ok' && me.data.modules.includes('client_billing');
  // the view's own columns when it chose some (CF-CRM-10), else the person's
  const chosen = view?.columns ?? (prefs.kind === 'ok' ? (prefs.data.columns[LIST] ?? null) : null);
  const columns = COLUMNS.filter((c) => c.p === 1 || chosen === null || chosen.includes(c.key));
  const projectItems = projects.kind === 'ok' ? projects.data.items : [];
  const codeOf = new Map(projectItems.map((p) => [p.id, p.code]));
  const projectOptions = (project === null ? projectItems : projectItems.filter((p) => p.id === project.id)).map((p) => [p.id, `${p.code} — ${p.clientName}`] as const);
  // inside a project, what an invoice may bill (J-15-INV): its milestones (none while the firm keeps no milestones: the
  // server's billable read says so) and its signed variations. A read that fails is said, not drawn as nothing to bill.
  const bills =
    project === null
      ? undefined
      : await (async () => {
          // one read, under Money: whoever raises invoices sees what they may bill, without the project's other pages
          const billable = await load(client, API_ROUTES.clientInvoiceBillables, { params: { projectId: project.id } });
          if (billable.kind !== 'ok') return { read: false } as const;
          return {
            read: true,
            milestones: billable.data.milestones.map((m) => [m.id, m.name] as const),
            variations: billable.data.variations.map((v) => [v.id, `${v.number} · ${v.title}`] as const),
          } as const;
        })();

  const chips = applied(hrefFor, [
    ...(project === null ? [{ key: 'project', label: 'Project', value: projectFilter, show: (v: string) => codeOf.get(v) ?? v }] : []),
    { key: 'state', label: 'State', value: stateFilter, show: (v) => (v === 'issued' ? 'Issued' : 'Cancelled') },
    { key: 'q', label: 'Search', value: q },
  ]);

  const moduleTitle =
    isInflowsTab
      ? 'Client Inflows'
      : docTypeFilter === 'quote'
        ? 'Quotations'
        : docTypeFilter === 'proforma'
          ? 'Proforma Invoices'
          : docTypeFilter === 'tax_invoice'
            ? 'Sales Invoices'
            : 'All invoices';

  const summary = list.kind === 'ok' ? list.data.summary : null;
  const title =
    docTypeFilter !== '' || isInflowsTab
      ? moduleTitle
      : views.kind === 'ok'
        ? <ViewsMenu listKey={LIST} base={BASE} views={views.data.items} currentViewId={view?.id ?? null} defaultName="All invoices" criteria={criteria} columns={chosen} mayShare={mayShare} />
        : 'All invoices';
  const sub =
    summary === null
      ? undefined
      : docTypeFilter === 'quote'
        ? <>commercial quotations sent to clients · {list.kind === 'ok' ? list.data.items.length : 0} shown</>
        : docTypeFilter === 'proforma'
          ? <>proforma invoices for advance &amp; milestone collections · {list.kind === 'ok' ? list.data.items.length : 0} shown</>
          : isInflowsTab
            ? <>client receipts and advance inflows · {summary.openCount} open invoices</>
            : <>tax invoices, receipts, and what is still due · {summary.openCount} open</>;
  const more = <KebabMenu sortHrefs={[]} exportHref={(await mayExportLists()) ? exportHref('client-invoices', { project: projectFilter, state: stateFilter, q }, ['project', 'state', 'q']) : undefined} refreshHref={hrefFor({})} />;
  const raiseLabel =
    docTypeFilter === 'quote'
      ? 'Raise a quotation'
      : docTypeFilter === 'proforma'
        ? 'Raise a proforma invoice'
        : docTypeFilter === 'tax_invoice'
          ? 'Raise a sales invoice'
          : 'Raise an invoice';
  const primary = mayBill ? (
    <Link className="btn primary" href={`${hrefFor({ new: '1' })}#raise`}>
      <Icon name="plus" />
      {raiseLabel}
    </Link>
  ) : undefined;
  const HeaderTag = project === null ? PageHeader : ProjectPageHeader;
  const headerProps = project === null ? { crumbs: [{ href: '/crm', label: 'Sales' }] } : { project, section: 'Commercial' };
  const header = <HeaderTag {...(headerProps as { crumbs: Crumb[] } & { project: Project; section: string })} title={title} help={VALUE} sub={sub} more={more} primary={primary} />;

  if (list.kind === 'refused') {
    return (
      <>
        {header}
        <ListCard label="Invoices">
          <div className="card-b">
            <Refusal error={list.error} />
          </div>
        </ListCard>
      </>
    );
  }
  const s = list.data.summary;
  const links = pageLinks(paging, list.data, hrefFor, limit);
  const today = ageing.kind === 'ok' ? ageing.data.today : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const onPage = openId === null ? null : (list.data.items.find((x) => x.id === openId) ?? null);
  // the invoice the address names opens wherever the list's filter and pages put it, read by its id (CF-MNY-08): a back-dated one
  // past the first page, or a cancelled one under State = Issued; inside a project, another project's invoice is not this one's
  const sought =
    openId === null || onPage !== null
      ? null
      : await openedById(openId, () => load(client, API_ROUTES.getClientInvoice, { params: { invoiceId: openId } }), (i) => project === null || i.projectId === project.id);
  const open = onPage ?? (sought !== null && sought.kind === 'ok' ? sought.data : null);
  // what the open invoice bills, by name (J-15-INV): read from its project's billable read, the one the form offers from. A
  // milestone of a firm that no longer keeps milestones, or a read that fails, is said as such rather than not at all.
  const billsWhat =
    open === null || (open.milestoneId === null && open.changeOrderId === null)
      ? null
      : await (async (): Promise<string> => {
          const billable = await load(client, API_ROUTES.clientInvoiceBillables, { params: { projectId: open.projectId } });
          if (open.milestoneId !== null) {
            const m = billable.kind === 'ok' ? billable.data.milestones.find((x) => x.id === open.milestoneId) : undefined;
            return m === undefined ? 'A milestone of this project (its name cannot be read here)' : `The milestone ${m.name}`;
          }
          const v = billable.kind === 'ok' ? billable.data.variations.find((x) => x.id === open.changeOrderId) : undefined;
          return v === undefined ? 'A variation on this project (its name cannot be read here)' : `The variation ${v.number} · ${v.title}`;
        })();
  const unopened = <Unopened sought={sought} noun="invoice" notFound={<>It is not among the invoices{project === null ? ' you can see' : ` on ${project.code}`}: the link may be old.</>} />;

  const rows: Row[] = list.data.items.map((i) => ({
    key: i.id,
    href: hrefFor({ invoice: i.id }),
    open: i.id === openId,
    selectLabel: i.number,
    cells: [
      <DayDate key="d" iso={i.invoiceDate} />,
      <span key="n">{i.number}</span>,
      <Pill key="dt" tone={i.docType === 'quote' ? 'idle' : i.docType === 'proforma' ? 'active' : 'ok'}>{DOC_TYPE_LABEL[i.docType] ?? 'Tax Invoice'}</Pill>,
      <span key="c">{i.clientName}</span>,
      ...(project === null ? [<span key="p" className="nowrap">{i.projectCode}</span>] : []),
      <span key="s">{status(i, today)}</span>,
      <MoneyExact key="t" wire={i.total} />,
      i.state === 'cancelled' ? (
        <span key="r" className="muted">
          —
        </span>
      ) : i.received === '0' ? (
        <MoneyExact key="r" wire={i.received} />
      ) : (
        <MoneyIn key="r">
          <MoneyExact wire={i.received} />
        </MoneyIn>
      ),
      <AttachmentClip key="clip" what={i.state === 'cancelled' ? null : 'the tax invoice'} />,
    ],
    detail: (
      <>
        <DayDate iso={i.invoiceDate} /> · {i.clientName} · {i.projectCode}
      </>
    ),
  }));

  const toolbar = (
    <ListToolbar
      formAction={BASE}
      search={{ name: 'q', placeholder: 'Invoice, client or project', value: params['q'] ?? '', label: 'Invoice, client or project' }}
      hidden={viewId === null ? {} : { view: viewId }}
      compact={open !== null}
      filters={[
        ...(project === null
          ? [
              {
                key: 'project',
                label: 'Project',
                value: projectFilter === '' ? null : (codeOf.get(projectFilter) ?? projectFilter),
                control: (
                  <div className="field">
                    <label htmlFor="f-project">Project</label>
                    <select id="f-project" name="project" defaultValue={projectFilter}>
                      <option value="">All</option>
                      {projectItems.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.code}
                        </option>
                      ))}
                    </select>
                  </div>
                ),
              },
            ]
          : []),
        {
          key: 'state',
          label: 'State',
          value: stateFilter === '' ? null : stateFilter === 'issued' ? 'Issued' : 'Cancelled',
          control: (
            <div className="field">
              <label htmlFor="f-state">State</label>
              <select id="f-state" name="state" defaultValue={stateFilter}>
                <option value="">All</option>
                <option value="issued">Issued</option>
                <option value="cancelled">Cancelled</option>
              </select>
            </div>
          ),
        },
      ]}
      columns={<ColumnControl listKey={LIST} columns={COLUMNS.map((c) => ({ key: c.key, label: c.label === '' ? 'Attachment' : c.label, locked: c.p === 1 }))} chosen={chosen} action={chooseColumns.bind(null, BASE)} compact={open !== null} />}
      exportHref={(await mayExportLists()) ? exportHref('client-invoices', { project: projectFilter, state: stateFilter, q }, ['project', 'state', 'q']) : undefined}
    />
  );

  const emptyCopy =
    docTypeFilter === 'quote'
      ? {
          title: 'No quotations raised yet',
          body: 'Create a commercial quotation for a project, share it with the client, and convert it to a proforma or tax invoice when approved.',
          card: 'Quotations',
          unit: 'quotations',
        }
      : docTypeFilter === 'proforma'
        ? {
            title: 'No proforma invoices raised yet',
            body: 'Issue a proforma invoice for advance or milestone collections, or convert an approved quotation.',
            card: 'Proforma Invoices',
            unit: 'proforma invoices',
          }
        : docTypeFilter === 'tax_invoice'
          ? {
              title: 'No sales invoices raised yet',
              body: "A tax invoice is raised against a project's contract; its GST is computed from your configured tax rate.",
              card: 'Sales Invoices',
              unit: 'invoices',
            }
          : {
              title: 'No invoices raised yet',
              body: "A tax invoice is raised against a project's contract; its GST is computed at the provisional rate and marked so.",
              card: 'Invoices',
              unit: 'invoices',
            };

  const body =
    list.data.count === 0 && !anyFilter ? (
      <Empty illustration="money" title={emptyCopy.title} action={primary}>
        {emptyCopy.body}
      </Empty>
    ) : rows.length === 0 ? (
      <Empty
        illustration="search"
        variant="filtered"
        title={`No invoice matches ${chips.length === 1 ? 'this filter' : 'these filters'}`}
        action={
          <a className="btn primary" href={clearAll}>
            {chips.length === 1 ? 'Clear the filter' : 'Clear the filters'}
          </a>
        }
      >
        {chips.map((c) => `${c.label} ${c.value}`).join(' · ')}. Widen it, or drop one.
      </Empty>
    ) : (
      <ListTable label="Invoices" columns={columns} rows={rows} />
    );

  const pane =
    open === null ? undefined : <InvoicePane invoice={open} billsWhat={billsWhat} backHref={hrefFor({ invoice: undefined })} mayBill={mayBill} projectTab={project?.id ?? null} listBase={BASE} />;
  const a = ageing.kind === 'ok' ? ageing.data : null;
  // said on the page, not in the pane: an invoice the PDF was refused for may be one no pane opens for
  const pdfSaid = PDF_WORDS[raw['pdf'] ?? ''];

  return (
    <>
      {header}
      {pdfSaid === undefined ? null : <Notice tone="warn" title={pdfSaid}>Nothing else has changed.</Notice>}

      {params['new'] === '1' && mayBill ? (
        <Section bare title="Create Quote, Proforma or Tax Invoice">
          <div className="card-b" id="raise">
            {projectOptions.length === 0 ? <p className="muted">No project to bill against.</p> : <RaiseInvoiceForm projects={projectOptions} inProject={project !== null} projectId={project?.id ?? projectOptions.find(([id]) => id === params['projectId'])?.[0]} defaultDocType={docTypeFilter || 'tax_invoice'} {...(bills === undefined ? {} : { bills })} />}
          </div>
        </Section>
      ) : null}

      {docTypeFilter === '' && !isInflowsTab ? (
        <div className="pts-pills" style={{ marginBottom: 14, width: 'fit-content' }}>
          {[
            { val: undefined, label: 'All Documents' },
            { val: 'quote', label: 'Quotations' },
            { val: 'proforma', label: 'Proforma Invoices' },
            { val: 'tax_invoice', label: 'Tax Invoices' },
          ].map((t) => (
            <Link
              key={t.label}
              href={hrefFor({ docType: t.val, invoice: undefined })}
              className="pts-pill-link"
              aria-current={(docTypeFilter || undefined) === t.val ? 'page' : undefined}
            >
              {t.label}
            </Link>
          ))}
        </div>
      ) : null}

      {docTypeFilter === 'quote' || docTypeFilter === 'proforma' ? null : (
        <div className="two owe-row">
        {a === null ? (
          <Stat label="Total receivables" value={<Money wire={s.balance} />} note="the ageing could not be read" />
        ) : (
          <OweCard
            title="Total receivables"
            help="What clients still owe on tax invoices raised — current, then overdue by how long"
            span={6}
            disc={{ hue: 'green', icon: 'invoice-in' }}
            total={<Money wire={a.total} />}
            current={{ value: <Money wire={a.buckets.current.total} />, pct: a.buckets.current.pct }}
            buckets={[
              { label: '1–30 days', value: <Money wire={a.buckets.days1to30.total} />, pct: a.buckets.days1to30.pct },
              { label: '31–60 days', value: <Money wire={a.buckets.days31to60.total} />, pct: a.buckets.days31to60.pct },
              { label: '60+ days', value: <Money wire={a.buckets.over60.total} />, pct: a.buckets.over60.pct },
            ]}
            overduePct={String(a.overdue.pct)}
            note={a.openCount === 0 ? 'nothing is owed' : <>{a.openCount} {a.openCount === 1 ? 'invoice' : 'invoices'} unpaid · {a.overdue.count} past the expected date</>}
          />
        )}
        <div className="stats col">
          <Stat label="Invoiced" value={<Money wire={s.invoiced} />} note="issued, not cancelled" disc={{ hue: 'blue', icon: 'bill' }} />
          <Stat label="Received" value={<MoneyIn><Money wire={s.received} /></MoneyIn>} note="against those invoices" disc={{ hue: 'green', icon: 'invoice-in' }} />
          <Stat
            label="Next expected"
            {...(s.nextExpected === null ? { value: 'Nothing owed', text: true } : { value: <Money wire={s.nextExpected.balance} /> })}
            note={s.nextExpected === null ? 'every invoice is settled' : <><b>{s.nextExpected.number}</b> · by {s.nextExpected.expectedOn}{s.nextExpected.certifiedOn === null ? '' : ` · certified ${s.nextExpected.certifiedOn}`}</>}
            disc={{ hue: 'green', icon: 'due' }}
          />
        </div>
      </div>
      )}

      {unopened}
      <div data-hero>
        <ListCard
          label={emptyCopy.card}
          toolbar={list.data.count === 0 ? undefined : toolbar}
          applied={<AppliedFilters applied={chips} clearAllHref={clearAll} />}
          pager={
            list.data.count === 0 ? undefined : (
              <ListPager from={links.shown.from} to={links.shown.to} total={list.data.count} unit={emptyCopy.unit} perPage={limit} prevHref={links.prev} nextHref={links.next} perPageHrefs={perPageHrefs} />
            )
          }
          {...(pane === undefined ? {} : { pane })}
        >
          {body}
        </ListCard>
      </div>
    </>
  );
}

function InvoicePane({
  invoice,
  billsWhat,
  backHref,
  mayBill,
  projectTab,
  listBase,
}: {
  invoice: ClientInvoice;
  /** The milestone or the variation it bills, named; null when it bills neither (J-15-INV). */
  billsWhat: string | null;
  backHref: string;
  mayBill: boolean;
  /** The project whose tab the list is on, so the PDF's way back returns there; null on the firm's list. */
  projectTab: string | null;
  listBase: string;
}): ReactNode {
  const withinState = invoice.supplyType === 'intra_state';
  const docLabel = DOC_TYPE_LABEL[invoice.docType] ?? 'Tax Invoice';
  return (
    <>
    {/* the shell's Recent lists the invoice opened (CF-RG-10), back to this pane on its project's billing */}
    <NoteOpened kind="invoice" id={invoice.id} title={`${docLabel} ${invoice.number}`} subtitle={invoice.clientName} href={`/projects/${invoice.projectId}/client-billing?invoice=${invoice.id}`} projectId={invoice.projectId} />
    <RecordPane
      title={`${docLabel} ${invoice.number}`}
      status={invoice.state === 'cancelled' ? <Pill tone="idle">Cancelled</Pill> : invoice.provisional ? <Pill tone="warn">Draft</Pill> : invoice.sendCount > 0 ? <Pill tone="ok">Sent ({invoice.sendCount})</Pill> : undefined}
      sub={
        <>
          {invoice.clientName} · <Link href={`/projects/${invoice.projectId}`}>{invoice.projectCode}</Link>
        </>
      }
      backHref={backHref}
      closeHref={backHref}
      fullHref={`/projects/${invoice.projectId}/client-billing?invoice=${invoice.id}`}
    >
      {invoice.provisional ? (
        <Notice tone="warn" title="Draft: provisional rates">
          The GST on this invoice was worked out at a rate a chartered accountant has not yet verified. Unless drafts are switched on, it is refused.
        </Notice>
      ) : null}
      {invoice.state === 'cancelled' ? (
        <Notice tone="bad" title="Cancelled">
          {invoice.cancelReason ?? 'No reason recorded'}. The number stays with this invoice and is not issued again.
        </Notice>
      ) : null}
      {/* the tax invoice as issued, the document a client is given (O-03) */}
      <DownloadPdf href={`/money/client-billing/${invoice.id}/document${projectTab === null ? `?from=${encodeURIComponent(listBase)}` : `?project=${projectTab}`}`} />
      <div className="figbox">
        <div className="fig">
          <MoneyExact wire={invoice.total} />
        </div>
      </div>
      <dl className="kv">
        <dt>Billed to</dt>
        <dd>
          {invoice.clientName}
          {invoice.clientGstin === null ? '' : ` · ${invoice.clientGstin}`}
          {invoice.clientAddress === null ? null : <span className="sub">{invoice.clientAddress}</span>}
        </dd>
        <dt>For</dt>
        <dd>{invoice.description === '' ? <span className="muted">Not stated</span> : invoice.description}</dd>
        <dt>Bills</dt>
        <dd>{billsWhat ?? <span className="muted">No milestone or variation</span>}</dd>
        <dt>Dated</dt>
        <dd>
          <DayDate iso={invoice.invoiceDate} />
        </dd>
        <dt>Certified</dt>
        <dd>{invoice.certifiedOn === null ? <span className="muted">Not yet</span> : <DayDate iso={invoice.certifiedOn} />}</dd>
        <dt>Place of supply</dt>
        <dd>
          {invoice.placeOfSupply} · {withinState ? 'within the state' : 'across states'}
        </dd>
        <dt>Taxable value</dt>
        <dd>
          <Money wire={invoice.taxable} />
        </dd>
        <dt>GST at {formatBasisPoints(invoice.gstRateBp)}</dt>
        <dd>
          {withinState ? (
            <>
              <Money wire={invoice.cgst} /> + <Money wire={invoice.sgst} /> <Pill tone={invoice.provisional ? 'warn' : 'ok'}>{invoice.provisional ? 'Provisional' : 'Verified'}</Pill>
              <br />
              <span className="muted">
                CGST <Money wire={invoice.cgst} /> · SGST <Money wire={invoice.sgst} />
              </span>
            </>
          ) : (
            <>
              <Money wire={invoice.igst} /> <Pill tone={invoice.provisional ? 'warn' : 'ok'}>{invoice.provisional ? 'Provisional' : 'Verified'}</Pill>
              <br />
              <span className="muted">IGST — the site is in another state</span>
            </>
          )}
        </dd>
        <dt>Round off</dt>
        <dd>
          <Money wire={invoice.roundOff} />
        </dd>
        <dt>Invoice total</dt>
        <dd>
          <Money wire={invoice.total} />
        </dd>
        <dt>Received</dt>
        <dd>
          <Money wire={invoice.received} />
        </dd>
        {invoice.tdsDeducted === '0' ? null : (
          <>
            <dt>Tax deducted by the client</dt>
            <dd>
              <Money wire={invoice.tdsDeducted} />
            </dd>
          </>
        )}
        <dt>Due</dt>
        <dd>
          <Money wire={invoice.balance} /> · expected {invoice.expectedOn}
        </dd>
        {invoice.validUntil ? (
          <>
            <dt>Valid until</dt>
            <dd><DayDate iso={invoice.validUntil} /></dd>
          </>
        ) : null}
        {invoice.paymentTerms ? (
          <>
            <dt>Payment terms</dt>
            <dd>{invoice.paymentTerms}</dd>
          </>
        ) : null}
        <dt>Client delivery</dt>
        <dd>
          {invoice.sentAt ? (
            <>Sent to <strong>{invoice.sentToEmail}</strong> ({invoice.sendCount}x, last {invoice.sentAt.slice(0, 10)})</>
          ) : (
            <span className="muted">Not sent to client yet</span>
          )}
        </dd>
      </dl>
      {invoice.lineItems && invoice.lineItems.length > 0 ? (
        <div className="erp-table-wrap" style={{ marginBottom: 12 }}>
          <table className="erp-table">
            <thead>
              <tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr>
            </thead>
            <tbody>
              {invoice.lineItems.map((li, idx) => (
                <tr key={idx}>
                  <td>{li.description}</td>
                  <td>{li.qty} {li.unit}</td>
                  <td><Money wire={li.ratePaise} /></td>
                  <td><Money wire={li.amountPaise} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {invoice.state === 'issued' && mayBill ? (
        <>
          <SendClientDocForm invoiceId={invoice.id} defaultEmail={invoice.sentToEmail || invoice.clientEmail} docLabel={docLabel} />
          {invoice.docType === 'quote' ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
              <ConvertClientDocForm invoiceId={invoice.id} targetType="proforma" inProject={projectTab !== null} label="Convert to Proforma Invoice" />
              <ConvertClientDocForm invoiceId={invoice.id} targetType="tax_invoice" inProject={projectTab !== null} label="Convert to Tax Invoice" />
            </div>
          ) : invoice.docType === 'proforma' ? (
            <div style={{ marginTop: 8 }}>
              <ConvertClientDocForm invoiceId={invoice.id} targetType="tax_invoice" inProject={projectTab !== null} label="Convert to Tax Invoice" />
            </div>
          ) : null}
          {invoice.docType === 'tax_invoice' ? <ReceiptSection invoiceId={invoice.id} due={invoice.balance !== '0'} /> : null}
          {invoice.received === '0' && invoice.tdsDeducted === '0' ? <CancelInvoiceForm invoiceId={invoice.id} /> : null}
        </>
      ) : null}
    </RecordPane>
    </>
  );
}


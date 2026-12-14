import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES, type Project } from '@cog/contracts';
import {
  ActionButton,
  DayDate,
  Empty,
  Icon,
  load,
  Money,
  MoneyExact,
  Notice,
  PageHeader,
  Pill,
  Refusal,
  Section,
  Stat,
  StatRow,
  type Terms,
  UnreachableState,
} from '@cog/design-system';
import { apiAsCaller } from '../../../lib/api';
import { exportHref } from '../../../lib/export';
import { mayExportLists, myEntitlements } from '../../../lib/may-export';
import { terms } from '../../../lib/terms';
import { star } from '../../actions/preferences';
import { ProjectPageHeader } from '../projects/[projectId]/header';
import { REPORTS, REPORT_GROUPS, exportListOf, reportOf, type Period, type Report, type ReportGroup } from './catalogue';
import { RequestDecisionButtons, PostRequestButton, RemitRequestDrawer, EditRemitRequestDrawer } from '../money/payments/remit-button';

/**
 * The Reports Center — `docs/design/11-settings.html`, "Reports": categories
 * on the left with Favourites first, one table grouped by category on the
 * right, a count badge per group and a star per row. A row opens the report
 * (`?run=`), which runs its read with the read's own parameters — the period,
 * the project — and exports through the existing export path. A favourite is
 * the person's, kept in the preference store (`starredReports`).
 *
 * The same component is the project's twin: the nine narrowed to the
 * project, with the one that has no project view — leads are not a
 * project's — saying so and running firm-wide.
 */
/** The firm-level crumb: a page the sidebar pins sits under Today (N-16). */
const TODAY = { href: '/', label: 'Today' } as const;
const FAVOURITES = 'favourites';

export async function ReportsCenter({ params, project }: { params: Record<string, string | undefined>; project: Project | null }): Promise<ReactNode> {
  const client = await apiAsCaller();
  const [t, prefs, projects, me, prList, vendorsRes, posRes] = await Promise.all([
    terms(),
    load(client, API_ROUTES.preferences, {}),
    // a lookup, for the project picker on a firm-wide run: the widest window the endpoint allows
    project === null ? load(client, API_ROUTES.listProjects, { query: { limit: '200' } }) : null,
    // the grants the shell layout already read, shared through `cache`
    myEntitlements(),
    project === null ? load(client, API_ROUTES.listPaymentRequests, {}) : Promise.resolve(null),
    project === null ? load(client, API_ROUTES.listVendors, { query: { limit: '200' } }) : Promise.resolve(null),
    project === null ? load(client, API_ROUTES.listPurchaseOrders, { query: { limit: '200' } }) : Promise.resolve(null),
  ]);
  const projectNameOf = new Map((projects?.kind === 'ok' ? projects.data.items : []).map((p) => [p.id, p.name] as const));
  const editVendors = (vendorsRes?.kind === 'ok' ? vendorsRes.data.items : []).map((v) => ({ id: v.id, name: v.name }));
  const editOrders = (posRes?.kind === 'ok' ? posRes.data.items : []).map((po) => ({
    id: po.id,
    number: po.number,
    gross: po.gross,
    projectId: po.projectId,
    projectName: po.projectId ? (projectNameOf.get(po.projectId) ?? '') : '',
    vendorId: po.vendorId,
  }));
  // only the reports whose reads this role reaches (each report's `modules`): the rest would only be refused
  const held = new Set(me.kind === 'ok' ? me.data.modules : []);
  const available = REPORTS.filter((r) => r.modules.every((m) => held.has(m)));
  // grants that could not be read are said so, not drawn as "0 reports"
  if (prefs.kind === 'unreachable' || me.kind === 'unreachable') return <UnreachableState />;

  const base = project === null ? '/reports' : `/projects/${project.id}/reports`;
  if (prefs.kind === 'refused') {
    // a login of the wrong kind: the preference store refused it, and so would every report
    return (
      <>
        {project === null ? <PageHeader crumbs={[TODAY]} title="Reports" /> : <ProjectPageHeader project={project} section={null} title="Reports" />}
        <Section title="Reports">
          <Refusal error={prefs.error} />
        </Section>
      </>
    );
  }
  const starred = new Set(prefs.kind === 'ok' ? prefs.data.starredReports : []);
  const asked = reportOf(params['run']);
  const running = asked !== null && available.includes(asked) ? asked : null;
  if (asked !== null && running === null) {
    // a report outside the role, asked for by its address: refused in words rather than the catalogue in its place
    return (
      <>
        {project === null ? <PageHeader crumbs={[TODAY]} title="Reports" /> : <ProjectPageHeader project={project} section={null} title="Reports" />}
        <Section title={asked.name(t)}>
          <Notice tone="neutral" title="Not here">
            This report reads figures from a part of the product your role does not reach.{' '}
            <Link href={base}>See the reports you can run</Link>.
          </Notice>
        </Section>
      </>
    );
  }

  if (running !== null) return <RunPage report={running} params={params} project={project} base={base} t={t} starred={starred.has(running.key)} projects={projects !== null && projects.kind === 'ok' ? projects.data.items : []} />;

  const cat = params['cat'] ?? FAVOURITES;
  const favourites = available.filter((r) => starred.has(r.key));
  const groups = REPORT_GROUPS.map((g) => ({ name: g, reports: available.filter((r) => r.group === g) })).filter((g) => g.reports.length > 0);
  const shown = cat === FAVOURITES ? (favourites.length === 0 ? groups : [{ name: 'Favourites' as const, reports: favourites }]) : groups.filter((g) => g.name === cat);
  const catHref = (c: string): string => `${base}?cat=${encodeURIComponent(c)}`;

  const header =
    project === null ? (
      <PageHeader crumbs={[TODAY]} title="Reports" sub={`${String(available.length)} reports in ${String(groups.length)} groups · ${String(favourites.length)} favourited`} />
    ) : (
      <ProjectPageHeader project={project} section={null} title="Reports" sub={<>{`${String(available.length)} reports, narrowed to ${project.code}`} · {String(favourites.length)} favourited</>} />
    );

  const prFilter = params['pr'] ?? 'all';
  const prItems = prList !== null && prList.kind === 'ok' ? prList.data.items : [];
  const prSummary = prList !== null && prList.kind === 'ok' ? prList.data.summary : null;
  const shownPrs = prItems.filter((item) => {
    if (prFilter === 'all') return item.stage === 'approved' || item.stage === 'remitted' || item.stage === 'rejected';
    return item.stage === prFilter;
  });

  return (
    <>
      {header}
      {project === null && prSummary !== null ? (
        <Section
          title="Payment Registers & Remittances"
          sub="Approved payment requests ready to remit, UTR tracking, and posting"
          action={
            <nav className="subtabs" aria-label="Remittance registers">
              <Link href="/reports?pr=all" {...(prFilter === 'all' ? { 'aria-current': 'page' as const } : {})}>All Registers</Link>
              <Link href="/reports?pr=approved" {...(prFilter === 'approved' ? { 'aria-current': 'page' as const } : {})}>Ready to Remit ({prSummary.pendingRemittanceCount})</Link>
              <Link href="/reports?pr=remitted" {...(prFilter === 'remitted' ? { 'aria-current': 'page' as const } : {})}>Remitted ({prSummary.remittedCount})</Link>
              <Link href="/reports?pr=rejected" {...(prFilter === 'rejected' ? { 'aria-current': 'page' as const } : {})}>Rejected</Link>
            </nav>
          }
        >
          <StatRow n={4}>
            <Stat label="Total Approved" value={<Money wire={prSummary.totalApproved} />} note={`${prSummary.approvedCount} payments`} disc={{ hue: 'teal', icon: 'voucher' }} />
            <Stat label="Pending Remittance" value={<Money wire={prSummary.pendingRemittanceTotal} />} note={`${prSummary.pendingRemittanceCount} awaiting transfer`} disc={{ hue: 'yellow', icon: 'due' }} />
            <Stat label="Total Remitted" value={<Money wire={prSummary.totalRemitted} />} note="Payments settled" disc={{ hue: 'teal', icon: 'voucher' }} />
            <Stat label="TDS Deducted" value={<Money wire={prSummary.totalTds} />} note="Total tax at source" disc={{ hue: 'purple', icon: 'held' }} />
          </StatRow>
          {shownPrs.length === 0 ? (
            <Empty illustration="money" title="No approved payments waiting in this register">
              Approve payment requests under Money → Payments to remit and post them here.
            </Empty>
          ) : (
            <div className="tbl-wrap">
              <table className="tbl" data-stack="fields">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Date</th>
                    <th>Vendor</th>
                    <th>Project</th>
                    <th>PO Number</th>
                    <th>Mode</th>
                    <th className="num">Gross Amt</th>
                    <th className="num">TDS</th>
                    <th className="num">Net Payment</th>
                    <th>UTR / Ref</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {shownPrs.map((req) => (
                    <tr key={req.id}>
                      <td data-label="ID"><strong>{req.requestNo}</strong>{req.decisions?.length ? <RequestDecisionButtons request={req} /> : null}</td>
                      <td data-label="Date"><DayDate iso={req.paidOn ?? req.createdAt} /></td>
                      <td data-label="Vendor"><strong>{req.vendorName}</strong></td>
                      <td data-label="Project">{req.projectName || 'General'}</td>
                      <td data-label="PO Number">{req.poNumber || '—'}</td>
                      <td data-label="Mode"><Pill tone="idle">{req.paymentMode}</Pill></td>
                      <td data-label="Gross Amt" className="num"><MoneyExact wire={req.reviewedAmount ?? req.requestedAmount} /></td>
                      <td data-label="TDS" className="num"><MoneyExact wire={req.tdsAmount} /></td>
                      <td data-label="Net Payment" className="num"><strong><MoneyExact wire={req.netAmount} /></strong></td>
                      <td data-label="UTR / Ref">{req.utrReference || '—'}</td>
                      <td data-label="Actions">
                        <div className="row-action">
                          <EditRemitRequestDrawer request={req} vendors={editVendors} orders={editOrders} />
                          {req.stage === 'approved' ? (
                            <RemitRequestDrawer requestId={req.id} requestNo={req.requestNo} vendorName={req.vendorName} />
                          ) : null}
                          {req.stage === 'remitted' ? (
                            <PostRequestButton requestId={req.id} posted={req.posted} />
                          ) : null}
                          {req.stage === 'rejected' ? <Pill tone="bad">Rejected</Pill> : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      ) : null}
      <div className="settings-grid">
        <nav className="cat-list" aria-label="Categories">
          <ul>
            <li>
              <Link href={catHref(FAVOURITES)} {...(cat === FAVOURITES ? { 'aria-current': 'true' as const } : {})}>
                <Icon name="star" size="sm" />
                Favourites
                <span className="badge">{favourites.length}</span>
              </Link>
            </li>
            {groups.map((g) => (
              <li key={g.name}>
                <Link href={catHref(g.name)} {...(cat === g.name ? { 'aria-current': 'true' as const } : {})}>
                  {g.name}
                  <span className="badge">{g.reports.length}</span>
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div data-hero>
          {cat === FAVOURITES && favourites.length === 0 ? (
            <Notice tone="info" title="No favourites yet" icon={<Icon name="star" />}>
              Star a report and it sits here first. Until then, every group is listed.
            </Notice>
          ) : null}
          <section className="card settings-tbl" aria-label="All reports">
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Report</th>
                    <th className="star-c">
                      <span className="sr-only">Favourite</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((g) => (
                    <GroupRows key={g.name} name={g.name} reports={g.reports} base={base} t={t} starred={starred} project={project} />
                  ))}
                </tbody>
              </table>
            </div>
            <div className="pager">
              <p className="count">
                {shown.reduce((n, g) => n + g.reports.length, 0)} of {available.length} reports · {String(REPORT_GROUPS.length)} groups
              </p>
            </div>
          </section>
        </div>
      </div>
    </>
  );
}

function GroupRows({ name, reports, base, t, starred, project }: { name: ReportGroup | 'Favourites'; reports: readonly Report[]; base: string; t: Terms; starred: ReadonlySet<string>; project: Project | null }): ReactNode {
  return (
    <>
      <tr className="grp">
        <th colSpan={2} scope="rowgroup">
          {name}
          <span className="badge">{reports.length}</span>
        </th>
      </tr>
      {reports.map((r) => (
        <tr key={r.key}>
          <td>
            <Link href={`${base}?run=${r.key}`}>{r.name(t)}</Link>
            <span className="sub">
              {r.what(t)}
              {project !== null && !r.narrows ? ' · firm-wide: leads are not a project’s' : ''}
            </span>
          </td>
          <td className="star-c">
            <StarButton reportKey={r.key} name={r.name(t)} on={starred.has(r.key)} path={base} />
          </td>
        </tr>
      ))}
    </>
  );
}

/** The star: a form that posts the person's choice to the preference store and redraws the page. */
function StarButton({ reportKey, name, on, path }: { reportKey: string; name: string; on: boolean; path: string }): ReactNode {
  return (
    <ActionButton
      action={star.bind(null, 'report', reportKey, !on, path)}
      label={on ? `Unfavourite ${name}` : `Favourite ${name}`}
      pendingLabel="Saving…"
      className={on ? 'btn icon ghost sm star on' : 'btn icon ghost sm star'}
      icon={<Icon name="star" size="sm" />}
      pressed={on}
    />
  );
}

async function RunPage({
  report,
  params,
  project,
  base,
  t,
  starred,
  projects,
}: {
  report: Report;
  params: Record<string, string | undefined>;
  project: Project | null;
  base: string;
  t: Terms;
  starred: boolean;
  projects: ReadonlyArray<{ id: string; code: string; name: string }>;
}): Promise<ReactNode> {
  const period: Period = params['period'] === 'q' ? 'q' : 'fy';
  const picked = project?.id ?? (params['projectId'] === undefined || params['projectId'] === '' ? null : params['projectId']);
  const projectId = report.narrows ? picked : null;
  const result = await report.run(await apiAsCaller(), { period, projectId }, t);
  const name = report.name(t);
  const exportQuery = { period, ...(projectId === null ? {} : { projectId }) };
  const actions = (
    <>
      <StarButton reportKey={report.key} name={name} on={starred} path={`${base}?run=${report.key}`} />
      {/* exporting answers to `export_data` (RPT-C-27): drawn only for who holds it */}
      {(await mayExportLists()) ? (
        <a className="btn" href={exportHref(exportListOf(report.key), exportQuery, ['period', 'projectId'])}>
          <Icon name="download" />
          Export
        </a>
      ) : null}
    </>
  );
  const header =
    project === null ? (
      <PageHeader crumbs={[TODAY, { href: base, label: 'Reports' }]} title={name} sub={report.what(t)} actions={actions} />
    ) : (
      <ProjectPageHeader project={project} section={null} title={name} sub={<>{report.what(t)}{report.narrows ? '' : ' · firm-wide: leads are not a project’s'}</>} actions={actions} />
    );

  const takesPeriod = report.params.includes('period');
  const takesProject = report.params.includes('project') && project === null;
  const filters =
    !takesPeriod && !takesProject ? null : (
      <form className="toolbar lv-tb" method="get" action={base}>
        <input type="hidden" name="run" value={report.key} />
        {takesPeriod ? (
          <div className="field">
            <label htmlFor="r-period">Period</label>
            <select id="r-period" name="period" defaultValue={period}>
              <option value="fy">Financial year to date</option>
              <option value="q">Quarter to date</option>
            </select>
          </div>
        ) : null}
        {takesProject ? (
          <div className="field">
            <label htmlFor="r-project">Project</label>
            <select id="r-project" name="projectId" defaultValue={projectId ?? ''}>
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} · {p.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <button type="submit" className="btn">
          Run
        </button>
      </form>
    );

  if (result.kind === 'unreachable') return <UnreachableState />;

  return (
    <>
      {header}
      <div data-hero>
        {result.kind === 'refused' ? (
          <Section title={name}>
            <Refusal error={result.error} />
          </Section>
        ) : (
          <Section title={name} sub={result.run.summary} bare>
            {filters}
            {result.run.rows.length === 0 ? (
              <Empty illustration="documents" title="Nothing in this window" size="narrow">
                The report ran and found no rows for {project === null ? 'the firm' : project.code}
                {takesPeriod ? ' in this period' : ''}.
              </Empty>
            ) : (
              <div className="tbl-wrap">
                <table className="tbl">
                  <thead>
                    <tr>
                      {result.run.columns.map((c) => (
                        <th key={c.label} className={c.num ? 'num' : undefined}>
                          {c.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.run.rows.map((row, i) => (
                      <tr key={i}>
                        {row.map((cell, j) => (
                          <td key={j} className={result.run.columns[j]?.num ? 'num' : undefined}>
                            {cell.money === undefined ? cell.text : <MoneyExact wire={cell.money} />}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="pager">
              <p className="count">
                {result.run.rows.length} {result.run.rows.length === 1 ? 'row' : 'rows'}
              </p>
            </div>
          </Section>
        )}
      </div>
    </>
  );
}

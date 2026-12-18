import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES } from '@cog/contracts';
import {
  type ActionState,
  AppliedFilters,
  type Column,
  ColumnControl,
  Empty,
  Icon,
  KebabMenu,
  ListCard,
  ListPager,
  ListTable,
  ListToolbar,
  load,
  Money,
  MoneyExact,
  Notice,
  PageHeader,
  Pill,
  Progress,
  Refusal,
  type Row,
  Section,
  Stat,
  StatRow,
  UnreachableState,
} from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { terms } from '../../../../lib/terms';
import { exportHref } from '../../../../lib/export';
import { mayExportLists, myEntitlements } from '../../../../lib/may-export';
import { applied, listAddress, pageSizeOf, withView } from '../../../../lib/lists';
import { pageLinks, pageState } from '../../../../lib/paging';
import { rememberColumns } from '../../../actions/preferences';
import { ViewsMenu } from '../../../_components/views-menu';
import { NewProjectForm } from '../form';
import { VariationChooser } from '../variation-chooser';
import { isReadOnly } from '../[projectId]/header';
import { healthLabel, healthTone, projectStateLabel } from '../vocabulary';

export const metadata = { title: 'Projects · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

/**
 * Projects — `docs/design/06-projects.html`, "the list, ordered against
 * contract in one column". The chooser itself, so it is never drawn inside a
 * project.
 *
 * *See which project is over its contract before the next order makes it worse.*
 *
 * Every figure is the server's: the health and the ordered share come from
 * the rollup (`/rollups/projects`), computed over every project, never over
 * the page on screen — a screen must not compare `committed` against
 * `contractValue` itself, which is the mistake `ProjectsSidebar.js:10` makes
 * (PROJ-01). The state tabs and the search are the address (`?state=`,
 * `?q=`), answered by the server; the empty query is All, the design's own
 * default. **No Health filter and no sort control:** health and the ordered
 * share are the rollup's, computed over every project, and the list read
 * takes neither as a parameter — a screen that narrowed or reordered the
 * page it was sent would be doing the thing `13-decisions` names as the
 * defect that looks like a feature. Recorded, not faked.
 */
const LIST = 'projects';
const BASE = '/projects';
const FILTER_KEYS = ['state', 'q', 'health'] as const;
const VALUE = 'See which project is over its contract before the next order makes it worse.';

// The design's default sample is the "All" tab, so the empty query string means All.
const STATE_TABS = [
  { value: 'in_progress', label: 'In progress' },
  { value: 'won', label: 'Won' },
  { value: 'handed_over', label: 'Handed over' },
  // every state the server holds has a tab, so a lead, a lost bid and a closed job can each be listed (CF-PRJ-29)
  { value: 'lead', label: 'Lead' },
  { value: 'lost', label: 'Lost' },
  { value: 'closed', label: 'Closed' },
  { value: '', label: 'All' },
] as const;

// The list sits in a route group of its own, with its loading boundary beside it: a `loading.tsx` beside a page is a
// boundary around every page below it too, so `projects/loading.tsx` drew "All projects" while any project's page loaded
// (CF-RG-36). Here it wraps the list alone; `[projectId]/loading.tsx` is a project page's own.
/**
 * What the All tab says when a saved view has a state of its own. Silence in the address lets the view fill it in, so
 * clearing the view's state needs a word in the address (CF-RG-22).
 */
const ALL = 'all';

const COLUMNS: readonly Column[] = [
  { key: 'project', label: 'Project', p: 1 },
  { key: 'health', label: 'Health', p: 2 },
  { key: 'contract', label: 'Contract', p: 3, num: true },
  { key: 'ordered', label: 'Ordered so far', p: 2, num: true },
  { key: 'share', label: 'Ordered against contract', p: 2, num: true },
  { key: 'margin', label: 'Margin at risk', p: 3, num: true },
];

export default async function ProjectsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }): Promise<ReactNode> {
  const raw = await searchParams;
  const client = await apiAsCaller();

  const viewId = raw['view'] === 'table' ? null : raw['view'] ?? null;
  const viewsRead = load(client, API_ROUTES.savedViews, { query: { list: LIST } });
  const view = viewId === null ? null : await viewsRead.then((views) => views.kind !== 'ok' ? null : (views.data.items.find((v) => v.id === viewId) ?? null));
  const params = withView(raw, view?.criteria ?? null);

  const stateAsked = params['state'] ?? '';
  const activeTab = STATE_TABS.find((t) => t.value === (stateAsked === ALL ? '' : stateAsked)) ?? STATE_TABS[6];
  const q = (params['q'] ?? '').trim();
  const anyFilter = activeTab.value !== '' || q !== '';
  const limit = pageSizeOf(params);
  const paging = pageState(params, '', limit);

  // "New variation" from the firm level: the projects one can still be raised on (CF-CRM-13)
  const choosing = params['new'] === 'variation';
  const isCardsView = raw['view'] !== 'table';
  const projectsRead = load(client, API_ROUTES.listProjects, {
    query: {
      ...(isCardsView ? { limit: '200' } : paging.query),
      ...(activeTab.value === '' ? {} : { state: activeTab.value }),
      ...(q === '' ? {} : { q }),
    },
  });
  const rollupRead = load(client, API_ROUTES.projectRollup, {});
  const [t, views, projects, rollup, everyProject, inProgress, prefs, me, forVariation, clients] = await Promise.all([
    terms(),
    viewsRead,
    projectsRead,
    rollupRead,
    anyFilter ? load(client, API_ROUTES.listProjects, { query: { limit: '1' } }) : null,
    load(client, API_ROUTES.listProjects, { query: { state: 'in_progress', limit: '1' } }),
    load(client, API_ROUTES.preferences, {}),
    // the grants the shell layout already read, shared through `cache`
    myEntitlements(),
    choosing ? load(client, API_ROUTES.listProjects, { query: { limit: '200' } }) : null,
    params['new'] === '1' ? load(client, API_ROUTES.listClients, { query: { limit: '200' } }) : null,
  ]);
  const clientNames = clients !== null && clients.kind === 'ok' ? clients.data.items.map((c) => c.name) : [];
  // creating a project answers to the Projects module (`route-grants.ts`); a role that reaches this list through a
  // project section (N-03) is not offered it
  const mayCreate = me.kind === 'ok' && me.data.modules.includes('projects');
  const onlyOwnProjects = me.kind === 'ok' && !me.data.actions.includes('see_all_projects');
  const { hrefFor, perPageHrefs, clearAll, criteria } = listAddress(BASE, params, FILTER_KEYS);

  if (projects.kind === 'unreachable') return <UnreachableState />;

  // the projects a variation can still be raised on: a project no longer worked takes none (`isReadOnly`, the header's own rule)
  const variationProjects =
    forVariation?.kind === 'ok' ? forVariation.data.items.filter((p) => !isReadOnly(p)).map((p) => [p.id, `${p.code} — ${p.name}`] as const) : [];
  const mayShare = me.kind === 'ok' && me.data.actions.includes('manage_settings');
  // the view's own columns when it chose some (CF-CRM-10), else the person's
  const chosen = view?.columns ?? (prefs.kind === 'ok' ? (prefs.data.columns[LIST] ?? null) : null);
  const columns = COLUMNS.filter((c) => c.p === 1 || chosen === null || chosen.includes(c.key));
  const chips = applied(hrefFor, [{ key: 'q', label: 'Search', value: q }]);

  // a tab's address names the view first, then the tab's state: the view is what the page is, the state is its tab
  const tabHref = (state: string | undefined): string => {
    const at = new URL(hrefFor({ state }), 'http://cog.invalid');
    const view = at.searchParams.get('view');
    if (view === null) return `${at.pathname}${at.search}`;
    const rest = new URLSearchParams({ view });
    for (const [key, value] of at.searchParams) if (key !== 'view') rest.append(key, value);
    return `${at.pathname}?${rest.toString()}`;
  };
  const tabs = (
    <nav className="subtabs" aria-label="Views">
      {STATE_TABS.map((tab) => (
        <a key={tab.value} href={tabHref( tab.value === '' ? (view?.criteria['state'] === undefined ? undefined : ALL) : tab.value)} {...(tab.value === activeTab.value ? { 'aria-current': 'page' as const } : {})}>
          {tab.label}
        </a>
      ))}
    </nav>
  );

  // the rollup's figures for the projects on this page — health, ordered share, margin at risk
  const figuresOf = new Map(rollup !== null && rollup.kind === 'ok' ? rollup.data.items.map((p) => [p.id, p]) : []);
  const inProgressCount = inProgress.kind === 'ok' ? inProgress.data.count : 0;
  const totalCount = everyProject !== null && everyProject.kind === 'ok' ? everyProject.data.count : projects.kind === 'ok' ? projects.data.count : 0;

  const header = (
    <PageHeader
      crumbs={[{ href: '/projects', label: 'Projects' }]}
      title={
        views.kind === 'ok' ? (
          <ViewsMenu listKey={LIST} base={BASE} views={views.data.items} currentViewId={view?.id ?? null} defaultName="All projects" criteria={criteria} columns={chosen} mayShare={mayShare} />
        ) : (
          'All projects'
        )
      }
      help={VALUE}
      sub={
        projects.kind === 'ok' ? (
          <>
            {totalCount} {totalCount === 1 ? 'project' : 'projects'} · {inProgressCount} in progress
            {rollup !== null && rollup.kind === 'ok' ? (
              <>
                {' · '}
                <Money wire={rollup.data.orderedSoFar} /> ordered so far
              </>
            ) : null}
          </>
        ) : undefined
      }
      more={<KebabMenu sortHrefs={[]} exportHref={(await mayExportLists()) ? exportHref('projects', { ...params, state: activeTab.value }, ['state', 'q']) : undefined} refreshHref={hrefFor({})} />}
      actions={
        <>
          <Link className={raw['view'] !== 'table' ? 'btn primary sm' : 'btn sm'} href={hrefFor({ view: undefined })}>
            Cards
          </Link>
          <Link className={raw['view'] === 'table' ? 'btn primary sm' : 'btn sm'} href={hrefFor({ view: 'table', health: undefined })}>
            Table
          </Link>
        </>
      }
      primary={
        mayCreate ? (
          <Link className="btn primary" href={`${hrefFor({ new: '1' })}#new-project`}>
            <Icon name="plus" />
            New project
          </Link>
        ) : undefined
      }
      tabs={tabs}
    />
  );

  if (projects.kind === 'refused') {
    return (
      <>
        {header}
        <ListCard label="Projects">
          <div className="card-b">
            <Refusal error={projects.error} />
          </div>
        </ListCard>
      </>
    );
  }
  const links = pageLinks(paging, projects.data, hrefFor, limit);
  // one filter on: the tab alone, or the search alone
  const oneFilter = (activeTab.value === '') !== (q === '');
  const atRiskPct = rollup !== null && rollup.kind === 'ok' ? rollup.data.threshold.atRiskPct : null;

  // the server's order — newest first; the rollup's figures joined by id
  const rows: Row[] = projects.data.items.map((p) => {
    const figures = figuresOf.get(p.id);
    const pct = figures?.orderedPct ?? null;
    return {
      key: p.id,
      href: `/projects/${p.id}`,
      selectLabel: p.code,
      cells: [
        <span key="p">
          <Link href={`/projects/${p.id}`}>{p.code}</Link>
          <span className="sub">
            {p.name} ·{' '}
            {p.clientId ? (
              <Link href={`/clients/${p.clientId}`}>{p.clientName}</Link>
            ) : (
              p.clientName
            )}
          </span>
        </span>,
        figures === undefined ? (
          <span key="h" className="muted">
            Not read
          </span>
        ) : (
          <Pill key="h" tone={healthTone(figures.health)}>
            {healthLabel(figures.health)}
          </Pill>
        ),
        p.contractValue === null ? (
          <span key="c" className="muted" title="No contract value yet">
            —
          </span>
        ) : (
          <MoneyExact key="c" wire={p.contractValue} />
        ),
        <MoneyExact key="o" wire={figures?.committed ?? '0'} />,
        pct === null ? (
          <span key="s" className="muted" title="No contract value is recorded, so nothing to order against">
            —
          </span>
        ) : (
          <span key="s" className="prog-cell">
            <Progress pct={pct} low={atRiskPct !== null && pct > 100} />
            <small>{pct}%</small>
          </span>
        ),
        figures === undefined || figures.margin.status === 'no-boq' || figures.margin.atRisk === null ? (
          <span key="m" className="muted" title={`No ${t.boq}, so no cost budget to measure approved orders against`}>
            —
          </span>
        ) : (
          <span key="m">
            <MoneyExact wire={figures.margin.atRisk} />
            {figures.margin.status === 'partial' ? <span className="sub num">partial · {figures.margin.unpricedLines} unpriced</span> : null}
          </span>
        ),
      ],
      detail: (
        <>
          {projectStateLabel(p.state)}
          {figures === undefined ? '' : ` · ${healthLabel(figures.health)}`}
        </>
      ),
    };
  });

  const pager = (
    <ListPager
      from={links.shown.from}
      to={links.shown.to}
      total={projects.data.count}
      unit="projects"
      perPage={limit}
      prevHref={links.prev}
      nextHref={links.next}
      perPageHrefs={perPageHrefs}
      {...(anyFilter ? { filteredFrom: totalCount } : {})}
    />
  );
  const toolbar = (
    <ListToolbar
      formAction={BASE}
      search={{ name: 'q', placeholder: 'Code, project or client', value: params['q'] ?? '', label: 'Code, project or client' }}
      // All under a saved view that has a state of its own is `state=all`: without it the search comes back with the view's state (CF-RG-22)
      hidden={{ ...(activeTab.value === '' ? (stateAsked === ALL ? { state: ALL } : {}) : { state: activeTab.value }), ...(viewId === null ? {} : { view: viewId }) }}
      columns={<ColumnControl listKey={LIST} columns={COLUMNS.map((c) => ({ key: c.key, label: c.label, locked: c.p === 1 }))} chosen={chosen} action={chooseColumns} />}
      exportHref={(await mayExportLists()) ? exportHref('projects', { ...params, state: activeTab.value }, ['state', 'q']) : undefined}
    />
  );

  const body =
    totalCount === 0 ? (
      <Empty
        illustration="projects"
        title={onlyOwnProjects ? 'You are on no project yet' : 'No projects yet'}
        action={
          mayCreate ? (
            <Link className="btn primary" href={`${hrefFor({ new: '1' })}#new-project`}>
              <Icon name="plus" />
              New project
            </Link>
          ) : undefined
        }
      >
        {onlyOwnProjects
          ? 'Your role reaches only the projects you are on. An administrator puts you on one from its Team page.'
          : 'Create one to start recording a BOQ, orders and site activity against it — or hand a won lead over from Sales.'}
      </Empty>
    ) : rows.length === 0 ? (
      <Empty
        illustration="search"
        variant="filtered"
        title={`No project matches ${oneFilter ? 'this filter' : 'these filters'}`}
        action={
          <a className="btn primary" href={clearAll}>
            {oneFilter ? 'Clear the filter' : 'Clear the filters'}
          </a>
        }
      >
        {[...(activeTab.value === '' ? [] : [`State ${activeTab.label}`]), ...chips.map((c) => `${c.label} ${c.value}`)].join(' · ')}. Widen it, or drop one.
      </Empty>
    ) : (
      <ListTable label="Projects" columns={columns} rows={rows} />
    );

  return (
    <>
      {header}
      {rollup !== null && rollup.kind === 'ok' ? (() => {
        const ru = rollup.data;
        const pendingOut = (() => {
          try {
            const c = BigInt(ru.orderedSoFar || '0');
            const p = BigInt(ru.totalPaidOutflow || '0');
            return (c > p ? c - p : 0n).toString();
          } catch {
            return '0';
          }
        })();
        return (
          <div className="pts-kpi-row">
            <div className="pts-kpi-card">
              <div className="pts-kpi-top">
                <div>
                  <div className="pts-kpi-label">TOTAL PO COMMITTED</div>
                  <div className="pts-kpi-val"><Money wire={ru.orderedSoFar} /></div>
                </div>
                <span className="pts-kpi-icon" style={{ background: '#fef3c7', color: '#b45309' }}>PO</span>
              </div>
              <div className="pts-kpi-sub">{ru.items.length} active project budgets</div>
            </div>
            <div className="pts-kpi-card">
              <div className="pts-kpi-top">
                <div>
                  <div className="pts-kpi-label">TOTAL PAID OUTFLOW</div>
                  <div className="pts-kpi-val" style={{ color: '#047857' }}><Money wire={ru.totalPaidOutflow ?? '0'} /></div>
                </div>
                <span className="pts-kpi-icon" style={{ background: '#d1fae5', color: '#047857' }}>₹</span>
              </div>
              <div className="pts-kpi-sub">Disbursed against POs</div>
            </div>
            <div className="pts-kpi-card">
              <div className="pts-kpi-top">
                <div>
                  <div className="pts-kpi-label">PENDING OUTFLOW</div>
                  <div className="pts-kpi-val" style={{ color: '#b45309' }}><Money wire={pendingOut} /></div>
                </div>
                <span className="pts-kpi-icon" style={{ background: '#dbeafe', color: '#1d4ed8' }}>⏱</span>
              </div>
              <div className="pts-kpi-sub">Committed, not yet remitted</div>
            </div>
            <div className="pts-kpi-card">
              <div className="pts-kpi-top">
                <div>
                  <div className="pts-kpi-label">CONTRACT &amp; INFLOW</div>
                  <div className="pts-kpi-val"><Money wire={ru.totalContractValue ?? '0'} /></div>
                </div>
                <span className="pts-kpi-icon" style={{ background: '#ede9fe', color: '#6d28d9' }}>↗</span>
              </div>
              <div className="pts-kpi-sub">Inflow: <Money wire={ru.totalInflow ?? '0'} /> ({ru.collectionPct ?? 0}%)</div>
            </div>
            <div className="pts-kpi-card">
              <div className="pts-kpi-top">
                <div>
                  <div className="pts-kpi-label">PROJECTS AT RISK</div>
                  <div className="pts-kpi-val" style={{ color: (ru.atRiskCount ?? 0) > 0 ? '#b91c1c' : '#047857' }}>
                    {ru.atRiskCount ?? 0}
                  </div>
                </div>
                <span className="pts-kpi-icon" style={{ background: '#fee2e2', color: '#b91c1c' }}>!</span>
              </div>
              <div className="pts-kpi-sub">Overrun or high utilization</div>
            </div>
          </div>
        );
      })() : (
        <StatRow n={4}>
          <Stat label="Total Contract Value" value="—" />
          <Stat label="Inflow Realized" value="—" />
          <Stat label="PO Committed & Paid" value="—" />
          <Stat label="Actual GM" value="—" />
        </StatRow>
      )}
      {raw['view'] !== 'table' && projects.data.items.length > 0 ? (() => {
        const healthFilter = raw['health'] ?? 'all';
        const healthOf = (id: string) => figuresOf.get(id)?.health;
        const cards = projects.data.items.filter((p) => (healthFilter === 'all' ? true : healthOf(p.id) === healthFilter));
        const onTrackCount = projects.data.items.filter((p) => healthOf(p.id) === 'on-track').length;
        const atRiskCount = projects.data.items.filter((p) => healthOf(p.id) === 'at-risk').length;
        const overrunCount = projects.data.items.filter((p) => healthOf(p.id) === 'over-budget').length;
        const noBudgetCount = projects.data.items.filter((p) => healthOf(p.id) === 'no-budget').length;
        return (
          <>
            <div className="pts-pill-bar">
              <nav className="pts-pills" aria-label="Health filters">
                <Link className="pts-pill-link" href={hrefFor({ health: 'all', cursor: params['cursor'], dir: params['dir'] })} {...(healthFilter === 'all' ? { 'aria-current': 'page' as const } : {})}>All ({projects.data.items.length})</Link>
                <Link className="pts-pill-link" href={hrefFor({ health: 'on-track', cursor: params['cursor'], dir: params['dir'] })} {...(healthFilter === 'on-track' ? { 'aria-current': 'page' as const } : {})}>On Track ({onTrackCount})</Link>
                <Link className="pts-pill-link" href={hrefFor({ health: 'at-risk', cursor: params['cursor'], dir: params['dir'] })} {...(healthFilter === 'at-risk' ? { 'aria-current': 'page' as const } : {})}>At risk ({atRiskCount})</Link>
                <Link className="pts-pill-link" href={hrefFor({ health: 'over-budget', cursor: params['cursor'], dir: params['dir'] })} {...(healthFilter === 'over-budget' ? { 'aria-current': 'page' as const } : {})}>Overrun ({overrunCount})</Link>
                <Link className="pts-pill-link" href={hrefFor({ health: 'no-budget', cursor: params['cursor'], dir: params['dir'] })} {...(healthFilter === 'no-budget' ? { 'aria-current': 'page' as const } : {})}>No budget ({noBudgetCount})</Link>
              </nav>
              <form className="proj-search" method="get" action={BASE}>
                {activeTab.value !== '' ? <input type="hidden" name="state" value={activeTab.value} /> : null}
                {healthFilter !== 'all' ? <input type="hidden" name="health" value={healthFilter} /> : null}
                <input type="search" name="q" defaultValue={q} placeholder="Search project, code or client…" aria-label="Search projects" />
                <button type="submit" className="btn sm">Filter</button>
                {q !== '' ? <Link className="btn sm" href={clearAll}>Clear</Link> : null}
              </form>
            </div>
            {rollup?.kind !== 'ok' ? <p role="alert">Project health is unavailable. Refresh to retry.</p> : null}
            {cards.length === 0 ? (
              <Empty
                illustration="search"
                variant="filtered"
                title="No project matches this filter"
                action={<Link className="btn primary" href="/projects">Show all projects</Link>}
              >
                Try another health band or clear your search filter.
              </Empty>
            ) : (
              <div className="pts-proj-grid">
                {cards.map((p) => {
                  const figures = figuresOf.get(p.id);
                  const pct = figures?.orderedPct ?? null;
                  const orderCount = figures?.orderCount ?? 0;
                  const barColor = pct !== null && pct > 100 ? '#e11d48' : pct !== null && pct >= 80 ? '#d97706' : '#059669';
                  return (
                    <Link key={p.id} href={`/projects/${p.id}`} className="pts-proj-card">
                      <div className="proj-card-head">
                        <div style={{ minWidth: 0 }}>
                          <span className="proj-title" style={{ display: 'block', fontWeight: 700 }}>{p.name}</span>
                          <span className="proj-sub">{p.code} · {p.clientName}</span>
                        </div>
                        {figures === undefined ? (
                          <Pill tone="idle">{projectStateLabel(p.state)}</Pill>
                        ) : (
                          <Pill tone={healthTone(figures.health)}>{healthLabel(figures.health)}</Pill>
                        )}
                      </div>

                      <div className="pts-proj-3col">
                        <div>
                          <span className="pts-proj-m-lbl">PO Committed</span>
                          <span className="pts-proj-m-val"><Money wire={figures?.committed ?? '0'} /></span>
                        </div>
                        <div>
                          <span className="pts-proj-m-lbl">Paid Out</span>
                          <span className="pts-proj-m-val" style={{ color: '#059669' }}><Money wire={figures?.outflow ?? '0'} /></span>
                        </div>
                        <div>
                          <span className="pts-proj-m-lbl">Pending</span>
                          <span className="pts-proj-m-val" style={{ color: '#d97706' }}><Money wire={figures?.pendingOutflow ?? '0'} /></span>
                        </div>
                      </div>

                      {pct !== null ? (
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', marginBottom: '4px', color: 'var(--neutral-700)' }}>
                            <span>BUDGET UTILIZED</span>
                            <strong style={{ color: barColor }}>{pct}%</strong>
                          </div>
                          <div className="pts-bar-track">
                            <div className="pts-bar-fill" style={{ width: `${pct > 100 ? 100 : pct}%`, background: barColor }} />
                          </div>
                        </div>
                      ) : null}

                      <div className="proj-foot">
                        <span>{orderCount} {orderCount === 1 ? 'PO' : 'POs'} linked</span>
                        <span className="proj-foot-link">›</span>
                      </div>
                    </Link>
                  );
                })}
              </div>
            )}
          </>
        );
      })() : (
        <ListCard
          label="Projects"
          toolbar={totalCount === 0 ? undefined : toolbar}
          applied={<AppliedFilters applied={chips} clearAllHref={clearAll} />}
          pager={
            totalCount === 0 ? undefined : (
              pager
            )
          }
        >
          {body}
        </ListCard>
      )}

      {choosing ? (
        <Section bare title="New variation">
          <div className="card-b" id="raise">
            <p className="muted">A variation is raised on a project. Which one?</p>
            {forVariation === null || forVariation.kind !== 'ok' ? (
              <Notice tone="bad" title="The projects could not be read">
                Which projects can take a variation is not known, so none is offered. Reload to try again.
              </Notice>
            ) : variationProjects.length === 0 ? (
              <Notice tone="info" title="No project can take a variation">
                Every project here is handed over, closed or lost, and nothing more can be raised on one of those.
              </Notice>
            ) : (
              <>
                <VariationChooser projects={variationProjects} />
                {forVariation.data.nextCursor === null ? null : (
                  <p className="muted">Only the first {forVariation.data.items.length} projects are offered here. Open the project from the list to raise a variation on another.</p>
                )}
              </>
            )}
          </div>
        </Section>
      ) : null}

      {params['new'] === '1' && mayCreate ? (
        <Section bare title="New project">
          <div className="card-b" id="new-project">
            <NewProjectForm clientNames={clientNames} />
          </div>
        </Section>
      ) : null}
    </>
  );
}

async function chooseColumns(_previous: ActionState, form: FormData): Promise<ActionState> {
  'use server';
  const reset = form.get('reset') === '1';
  const columns = form.getAll('column').map(String);
  return rememberColumns(LIST, reset ? null : columns, BASE);
}

import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES, type Project } from '@cog/contracts';
import { AppliedFilters, Empty, Icon, KebabMenu, ListCard, ListPager, ListToolbar, Notice, PageHeader, Refusal, Section, Stat, StatRow, UnreachableState, load } from '@cog/design-system';
import { relabel, type Terms } from '@cog/design-system';
import { apiAsCaller } from '../../../lib/api';
import { terms } from '../../../lib/terms';
import { exportHref } from '../../../lib/export';
import { mayExportLists } from '../../../lib/may-export';
import { applied, listAddress, pageSizeOf, withView } from '../../../lib/lists';
import { pageLinks, pageState } from '../../../lib/paging';
import { ViewsMenu } from '../../_components/views-menu';
import { ForgetParam } from '../../_components/forget-param';
import { ProjectPageHeader } from '../projects/[projectId]/header';
import { DocsList } from './docs-list';
import { NewDocumentDrawer } from './new-document-drawer';
import { RegisterDocumentForm, type RecordChoices } from './forms';

const VALUE = 'Find the signed drawing or the vendor’s bill in one search, instead of asking who has the latest copy.';

/**
 * The vault — `docs/design/06-projects.html`, "Project › Documents — the
 * vault": folders as the stats, the list under them, one search that reaches
 * every file. At the firm level (`/documents`) it is every file with a
 * Project column and filter; inside a project it is the same list narrowed to
 * that project's files (`workflow.documents.project_id`, 0105), the Project
 * column dropped.
 *
 * **A download per click, no preview, no versions.** An object is fetched
 * through a signed URL minted when the file name is clicked
 * (`documents/[documentId]/download`) — a permanent URL in a list is VAULT-01,
 * `public/uploads/` served with no session, no tenant check and no expiry,
 * holding signed contracts. The vault records one object per registration and
 * no revision chain, and there is no preview. Bulk actions offer what exists:
 * Delete.
 */
export async function DocumentsVault({
  params,
  project,
}: {
  params: Record<string, string | undefined>;
  /** Inside a project, the project — the list is its own and the Project column goes. */
  project: Project | null;
}): Promise<ReactNode> {
  const client = await apiAsCaller();

  const listKey = project === null ? 'documents' : 'project-documents';
  const base = project === null ? '/documents' : `/projects/${project.id}/documents`;
  const keys = project === null ? (['folder', 'project', 'q'] as const) : (['folder', 'q'] as const);

  const viewId = params['view'] ?? null;
  const viewsRead = load(client, API_ROUTES.savedViews, { query: { list: listKey } });
  const view = viewId === null ? null : await viewsRead.then((views) => views.kind !== 'ok' ? null : (views.data.items.find((v) => v.id === viewId) ?? null));
  const p = withView(params, view?.criteria ?? null);

  const q = (p['q'] ?? '').trim();
  const folderFilter = p['folder'] ?? '';
  const projectFilter = project === null ? (p['project'] ?? '') : project.id;
  const anyFilter = q !== '' || folderFilter !== '' || (project === null && projectFilter !== '');
  const limit = pageSizeOf(p);
  const paging = pageState(p, '', limit);

  const [t, views, documents, everyDocument, projects, me] = await Promise.all([
    terms(),
    viewsRead,
    load(client, API_ROUTES.listDocuments, {
      query: { ...paging.query, ...(folderFilter === '' ? {} : { folder: folderFilter }), ...(q === '' ? {} : { q }), ...(projectFilter === '' ? {} : { projectId: projectFilter }) },
    }),
    // the whole vault's (or the whole project's) folder stats and total, one row's worth
    anyFilter || project !== null ? load(client, API_ROUTES.listDocuments, { query: { limit: '1', ...(project === null ? {} : { projectId: project.id }) } }) : null,
    project === null ? load(client, API_ROUTES.listProjects, { query: { limit: '200' } }) : null,
    load(client, API_ROUTES.myEntitlements, {}),
  ]);
  const { hrefFor, perPageHrefs, clearAll, criteria } = listAddress(base, p, keys);

  if (documents.kind === 'unreachable') return <UnreachableState />;

  const mayShare = me.kind === 'ok' && me.data.actions.includes('manage_settings');
  // a login that reaches only its own projects files inside one of them: the firm's vault offers it no Upload, and the
  // server refuses a file on no project from it (ADR-0018)
  const onlyOwnProjects = project === null && me.kind === 'ok' && !me.data.actions.includes('see_all_projects');
  const mayUpload =
    me.kind === 'ok' && me.data.actions.includes('upload_document') && (project !== null || me.data.actions.includes('see_all_projects'));
  // what the firm-level Upload can attach a file to, read only when it is drawn (CF-MNY-09)
  const choices = mayUpload && project === null ? await recordChoices(client, t) : null;
  const codeOf = new Map(projects !== null && projects.kind === 'ok' ? projects.data.items.map((pr) => [pr.id, pr.code]) : []);
  const whole = everyDocument !== null && everyDocument.kind === 'ok' ? everyDocument.data.summary : documents.kind === 'ok' ? documents.data.summary : null;
  const totalCount = whole?.total ?? 0;
  const folderStats = (whole?.byFolder ?? []).slice(0, 4);

  const chips = applied(hrefFor, [
    { key: 'folder', label: 'Folder', value: folderFilter, show: folderWord },
    ...(project === null ? [{ key: 'project', label: 'Project', value: projectFilter, show: (v: string) => codeOf.get(v) ?? v }] : []),
    { key: 'q', label: 'Search', value: q },
  ]);

  const title =
    views.kind === 'ok' ? (
      <ViewsMenu listKey={listKey} base={base} views={views.data.items} currentViewId={view?.id ?? null} defaultName="All documents" criteria={criteria} columns={null} mayShare={mayShare} />
    ) : (
      'All documents'
    );
  const sub = documents.kind === 'ok' ? <>{totalCount} {totalCount === 1 ? 'file' : 'files'} in the vault · searchable from every screen</> : undefined;
  const more = <KebabMenu sortHrefs={[]} exportHref={(await mayExportLists()) ? exportHref('documents', { q, folder: folderFilter, project: projectFilter }, ['q', 'folder', 'project']) : undefined} refreshHref={hrefFor({})} />;
  const primary = mayUpload ? (
    <NewDocumentDrawer
      {...(project === null ? {} : { project: { id: project.id, code: project.code } })}
      choices={choices}
    />
  ) : undefined;
  const header =
    project === null ? (
      <PageHeader crumbs={[{ href: '/projects', label: 'Projects' }]} title={title} help={VALUE} sub={sub} more={more} {...(primary === undefined ? {} : { primary })} />
    ) : (
      <ProjectPageHeader project={project} section="Design" title={title} help={VALUE} sub={sub} more={more} {...(primary === undefined ? {} : { primary })} />
    );

  // a download that could not be fetched comes back here (`documents/[documentId]/download`): said in words, the list kept,
  // and taken out of the address once drawn, so a reload shows the vault and not the failure again
  const fetchFailed = params['download'] === undefined ? null : (
    <>
      <Notice tone="bad" title="The file could not be fetched">
        {downloadWhy(params['download'])}
      </Notice>
      <ForgetParam name="download" />
    </>
  );

  if (documents.kind === 'refused') {
    return (
      <>
        {header}
        {fetchFailed}
        <ListCard label="Documents">
          <div className="card-b">
            <Refusal error={documents.error} />
          </div>
        </ListCard>
      </>
    );
  }
  const links = pageLinks(paging, documents.data, hrefFor, limit);

  const toolbar = (
    <ListToolbar
      formAction={base}
      search={{ name: 'q', placeholder: 'Name, folder or who uploaded', value: p['q'] ?? '', label: 'Search documents' }}
      hidden={viewId === null ? {} : { view: viewId }}
      filters={[
        {
          key: 'folder',
          label: 'Folder',
          value: folderFilter === '' ? null : folderWord(folderFilter, t),
          control: (
            <div className="field">
              <label htmlFor="f-folder">Folder</label>
              <select id="f-folder" name="folder" defaultValue={folderFilter}>
                <option value="">All</option>
                {(whole?.byFolder ?? []).map((f) => (
                  <option key={f.folder} value={f.folder}>
                    {folderWord(f.folder, t)}
                  </option>
                ))}
              </select>
            </div>
          ),
        },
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
                      {[...codeOf].map(([id, code]) => (
                        <option key={id} value={id}>
                          {code}
                        </option>
                      ))}
                    </select>
                  </div>
                ),
              },
            ]
          : []),
      ]}
      exportHref={(await mayExportLists()) ? exportHref('documents', { q, folder: folderFilter, project: projectFilter }, ['q', 'folder', 'project']) : undefined}
    />
  );

  const body =
    totalCount === 0 ? (
      <Empty
        illustration="documents"
        title={onlyOwnProjects ? 'Nothing on your projects yet' : 'Nothing in the vault yet'}
        {...(primary === undefined ? {} : { action: primary })}
      >
        {onlyOwnProjects
          ? 'Your role reaches only the projects you are on: a file on one of them lands here. Upload one from the project’s Documents.'
          : project === null ? 'Every file registered against a project, an order or a vendor lands here.' : 'Every file registered against this project, or one of its orders, lands here.'}
      </Empty>
    ) : documents.data.count === 0 ? (
      <Empty
        illustration="search"
        variant="filtered"
        title={`No document matches ${chips.length === 1 ? 'this filter' : 'these filters'}`}
        action={
          <a className="btn primary" href={clearAll}>
            {chips.length === 1 ? 'Clear the filter' : 'Clear the filters'}
          </a>
        }
      >
        {chips.map((c) => `${c.label} ${c.value}`).join(' · ')}. Widen it, or drop one.
      </Empty>
    ) : (
      <DocsList
        mayDelete={me.kind === 'ok' && me.data.actions.includes('delete_document')}
        rows={documents.data.items.map((doc) => ({
          id: doc.id,
          fileName: doc.fileName,
          contentType: doc.contentType,
          sizeBytes: doc.sizeBytes,
          entityType: doc.entityType,
          entityId: doc.entityId,
          createdAt: doc.createdAt,
          projectCode: project !== null || doc.projectId === null ? null : (codeOf.get(doc.projectId) ?? null),
          entityCode: doc.entityType !== 'project' ? null : project !== null && doc.entityId === project.id ? project.code : (codeOf.get(doc.entityId) ?? null),
        }))}
      />
    );

  return (
    <>
      {header}
      {fetchFailed}
      {folderStats.length < 2 ? null : (
        <StatRow n={folderStats.length >= 4 ? 4 : folderStats.length === 3 ? 3 : 2}>
          {folderStats.map((f) => (
            <Stat key={f.folder} label={folderWord(f.folder, t)} value={f.count} lift />
          ))}
        </StatRow>
      )}
      <div data-hero>
        <ListCard
          label="Documents"
          toolbar={totalCount === 0 ? undefined : toolbar}
          applied={<AppliedFilters applied={chips} clearAllHref={clearAll} />}
          pager={
            totalCount === 0 ? undefined : (
              <ListPager
                from={links.shown.from}
                to={links.shown.to}
                total={documents.data.count}
                unit="documents"
                perPage={limit}
                prevHref={links.prev}
                nextHref={links.next}
                perPageHrefs={perPageHrefs}
                {...(anyFilter ? { filteredFrom: totalCount } : {})}
              />
            )
          }
        >
          {body}
        </ListCard>
      </div>

      {p['new'] === '1' && mayUpload ? (
        <Section bare title="Upload a file" sub="stored under this firm’s own prefix, then registered from what was stored">
          <div className="card-b" id="register">
            {project !== null ? (
              <RegisterDocumentForm project={{ id: project.id, code: project.code }} />
            ) : choices === null || choices.kinds.length === 0 ? (
              <p className="muted">There is no project, order or vendor to attach a file to yet.</p>
            ) : (
              <RegisterDocumentForm choices={choices} />
            )}
          </div>
        </Section>
      ) : null}
    </>
  );
}

/** Why a download came back unfetched, in words, from the code the route put in the address. */
function downloadWhy(code: string): string {
  switch (code) {
    case 'unreachable':
      return 'The service that holds the files did not answer. Nothing was lost; try the download again in a moment.';
    case 'DEPENDENCY_UNAVAILABLE':
      return 'The file store did not answer. Nothing was lost; try the download again in a moment.';
    case 'RATE_LIMITED':
      return 'Too many downloads were asked for in a short time. Wait a minute and try again.';
    default:
      // the code is named only when it is one (`A_CODE`): the address is anybody's to write, and words from it are not drawn
      // as the app's own
      return `The service refused the download${/^[A-Z][A-Z_]{1,39}$/.test(code) ? ` (${code})` : ''}. The file is still in the list; try again, and tell your administrator if it keeps happening.`;
  }
}

/**
 * What the firm-level Upload attaches a file to (CF-MNY-09): a project, an order or a vendor, each a list of the records
 * there are (the newest 200), labelled as the screens name them. The server refuses anything else.
 */
async function recordChoices(client: Awaited<ReturnType<typeof apiAsCaller>>, t: Terms): Promise<RecordChoices> {
  const [projects, orders, vendors] = await Promise.all([
    load(client, API_ROUTES.listProjects, { query: { limit: '200' } }),
    load(client, API_ROUTES.listPurchaseOrders, { query: { limit: '200' } }),
    load(client, API_ROUTES.listVendors, { query: { limit: '200' } }),
  ]);
  const records: Record<string, ReadonlyArray<readonly [string, string]>> = {
    project: projects.kind === 'ok' ? projects.data.items.map((pr) => [pr.id, pr.code] as const) : [],
    purchase_order: orders.kind === 'ok' ? orders.data.items.map((o) => [o.id, o.number] as const) : [],
    vendor: vendors.kind === 'ok' ? vendors.data.items.map((v) => [v.id, v.name] as const) : [],
  };
  const more = {
    project: projects.kind === 'ok' && projects.data.nextCursor !== null,
    purchase_order: orders.kind === 'ok' && orders.data.nextCursor !== null,
    vendor: vendors.kind === 'ok' && vendors.data.nextCursor !== null,
  };
  // a kind is offered only with records of it to pick: one this person cannot list, or that has none, would be a choice
  // that leads to an empty list
  const offered = (['project', 'purchase_order', 'vendor'] as const).filter((k) => (records[k] ?? []).length > 0);
  return { kinds: offered.map((k) => [k, folderWord(k, t)] as const), records, cutShort: offered.filter((k) => more[k]) };
}

/** A folder is the record kind a file hangs off, in the customer's word — the firm's, when it chose one. */
export function folderWord(entityType: string, t?: Terms): string {
  const word = FOLDER[entityType] ?? entityType;
  return t === undefined ? word : relabel(word, t);
}
const FOLDER: Readonly<Record<string, string>> = {
  project: 'Projects',
  purchase_order: 'Orders',
  vendor: 'Vendors',
  change_order: 'Variations',
  boq_item: 'BOQ lines',
  lead: 'Leads',
  site_report: 'Daily reports',
};

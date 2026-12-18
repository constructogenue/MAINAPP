import { relabel, type IconName, type Terms } from '@cog/design-system';
import { ROUTES, outOfReach, toRegExp, type Entitled, type RouteEntry } from './routes';

export type { Entitled } from './routes';

/**
 * Two navigations, one shell — generated, never listed.
 *
 * `docs/design/03-navigation.html` and `docs/design/build/nav.mjs`: picking a
 * project in the top bar CHANGES the sidebar, it does not filter it. At the
 * firm level the tree is the firm's functions; inside a project it is that
 * project's lifecycle. Both are built here at request time from what the
 * tenant has switched on and what this role may do — `myEntitlements` gives
 * the modules a role reaches and the actions it holds, `modules` the eleven
 * optional workflows the tenant has turned on — over the one route manifest in
 * `routes.ts`, which names for every route the module that gates it and the
 * action the role must hold.
 *
 * The rule that sorts every entry (the design's, verbatim): a module that is
 * off is not drawn, and a link to one of its pages draws NOT FOUND — never
 * refused, because a firm that has not turned on Stock has no stock to be
 * refused (the server already answers 404 for it: `moduleGate` in the host).
 * An entry whose action this role lacks is not drawn, and a link to it draws
 * REFUSED, because the thing exists and somebody else can open it. A section
 * with nothing left in it is not drawn. Four routes have no module: sign-in,
 * export, the operator's pages and a person's own preferences.
 *
 * Nothing here is a permission. The server refuses what it refuses; the tree
 * only stops drawing doors that would not open.
 */

/** The counts the sidebar draws, one read per request (`shellCounts`). */
export interface NavCounts {
  readonly approvals: number;
  readonly unchecked: number;
  readonly expiring: number;
  readonly low: number;
  readonly noReport: number;
  readonly overdue: number;
}
export type CountKey = keyof NavCounts;

export interface NavLink {
  readonly kind: 'link';
  readonly href: string;
  readonly label: string;
  readonly icon?: IconName;
  /** Pinned entries never fold and sit above the sections. */
  readonly pinned?: true;
  readonly count?: CountKey;
  /** What the count counts — the tooltip and the screen reader's sentence. */
  readonly say?: string;
  /** What `say` reads as for a count of one (CF-RG-31): "1 site that has never filed a report". */
  readonly sayOne?: string;
  /** What the pill's `+` raises on this page, in the firm's words; set by `navFor`. */
  readonly create?: string;
  /**
   * A second module this entry needs beside the one its page's route names. The project's "Measurements & imprest" shares
   * `site_controls` with Recce, which every baseline role holds, but it is the site's page: only a role that holds `operations`
   * (site, engineer, project manager, admin) is shown it in the project's Build, so a finance login's Build stays as it was (N-18).
   */
  readonly alsoModule?: string;
}
export interface NavSection {
  readonly kind: 'section';
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly pages: readonly NavLink[];
}
export interface NavSep {
  readonly kind: 'sep';
}
export type NavNode = NavLink | NavSection | NavSep;

const link = (href: string, label: string, extra: Partial<Omit<NavLink, 'kind' | 'href' | 'label'>> = {}): NavLink => ({
  kind: 'link',
  href,
  label,
  ...extra,
});
const section = (id: string, label: string, icon: IconName, pages: readonly NavLink[]): NavSection => ({
  kind: 'section',
  id,
  label,
  icon,
  pages,
});

/** The firm's functions. */
export const NAV_FIRM: readonly NavNode[] = [
  link('/', 'Today', { icon: 'home', pinned: true }),
  link('/approvals', 'Approvals', { icon: 'check-sq', pinned: true, count: 'approvals', say: 'waiting on you' }),
  { kind: 'sep' },
  section('sales', 'Sales', 'sales', [
    link('/crm/board', 'Pipeline'),
    link('/crm', 'Leads'),
    link('/money/client-billing?docType=quote', 'Quotations'),
    link('/money/client-billing?docType=proforma', 'Proforma Invoices'),
    link('/money/client-billing?docType=tax_invoice', 'Sales Invoices'),
    link('/money/client-billing?tab=inflows', 'Client Inflows'),
    // the rate library (/estimation) is not drawn under Sales: it stays reachable by its address (CF-TST-01, N-15)
  ]),
  section('projects', 'Projects', 'projects', [link('/projects', 'All projects'), link('/command-centre', 'Command Centre'), link('/boq', 'BOQ'), link('/clients', 'Clients'), link('/documents', 'Documents')]),
  // what the firm buys and holds, under one head in both menus: the project's Procurement holds the same pages (CF-TST-05)
  section('procurement', 'Procurement', 'cart', [
    link('/purchase-orders', 'Purchase Orders', { count: 'unchecked', say: 'received and not checked' }),
    link('/inventory', 'Stock', { count: 'low', say: 'below their reorder level' }),
    link('/vendors', 'Vendors'),
    link('/vendors/rate-contracts', 'Agreed rates', { count: 'expiring', say: 'ending within 30 days' }),
  ]),
  section('site', 'Site', 'site', [
    link('/my-tasks', 'My Tasks'),
    link('/dpr', 'Schedule DPR'),
    link('/site-reports', 'Daily reports', { count: 'noReport', say: 'sites that have never filed a report', sayOne: 'site that has never filed a report' }),
    link('/site-controls', 'Measurements & imprest'),
  ]),
  section('money', 'Money', 'rupee', [
    link('/money/bills', 'Bills', { count: 'overdue', say: 'past their due date' }),
    link('/money/bills/ocr', 'Invoice OCR'),
    link('/money/payments', 'Payments'),
    link('/money/tds', 'Tax deducted'),
  ]),
  link('/reports', 'Reports', { icon: 'chart' }),
  { kind: 'sep' },
  link('/hrms', 'HRMS & Workforce', { icon: 'users' }),
];

/** A project's lifecycle. `[projectId]` is filled in by `navFor`. */
export const NAV_PROJECT: readonly NavNode[] = [
  link('/projects/[projectId]', 'Overview', { icon: 'home', pinned: true }),
  section('design', 'Design', 'pen', [
    link('/projects/[projectId]/brief', 'Brief'),
    link('/projects/[projectId]/design', 'Design'),
    link('/projects/[projectId]/drawings', 'Drawings'),
    // the project's documents are a page of their own: it lights its own entry, not Drawings (N-16)
    link('/projects/[projectId]/documents', 'Documents'),
    link('/projects/[projectId]/selections', 'Selections'),
    link('/projects/[projectId]/joinery', 'Joinery'),
  ]),
  section('build', 'Build', 'hammer', [
    link('/projects/[projectId]/boq', 'BOQ'),
    link('/projects/[projectId]/takeoff', 'Takeoff'),
    link('/projects/[projectId]/site', 'Site'),
    link('/projects/[projectId]/recce', 'Recce'),
    // per-project data on a firm page that takes the project as `?projectId=` (N-18)
    link('/site-controls?projectId=[projectId]', 'Measurements & imprest', { alsoModule: 'operations' }),
    link('/projects/[projectId]/milestones', 'Milestones'),
    link('/projects/[projectId]/schedule', 'Schedule'),
  ]),
  // the project's buying under the head the firm's has, with its procurement plan (CF-TST-05)
  section('procurement', 'Procurement', 'cart', [
    link('/projects/[projectId]/orders', 'Purchase Orders'),
    link('/projects/[projectId]/procurement', 'Plan'),
    link('/projects/[projectId]/stock', 'Stock'),
  ]),
  section('commercial', 'Commercial', 'rupee', [
    link('/projects/[projectId]/commercials', 'Commercials'),
    link('/projects/[projectId]/change-orders', 'Variations'),
    link('/projects/[projectId]/client-actions', 'Client actions'),
    link('/projects/[projectId]/bills', 'Bills'),
    link('/projects/[projectId]/client-billing', 'Client billing'),
  ]),
  section('people', 'People', 'users', [
    link('/projects/[projectId]/team', 'Team'),
    link('/projects/[projectId]/timesheets', 'Timesheets'),
  ]),
  section('close', 'Close', 'flag', [
    link('/projects/[projectId]/handover', 'Handover'),
    link('/projects/[projectId]/warranty', 'Warranty'),
  ]),
  link('/projects/[projectId]/reports', 'Reports', { icon: 'chart' }),
];

/** What a person may hold, as the server said it. */

/** The manifest entry a nav href stands for. */
function ruleFor(href: string): RouteEntry | undefined {
  // an entry may carry a query (`/site-controls?projectId=…`); the manifest names the page
  const page = href.split('?')[0];
  return ROUTES.find((r) => r.pattern === page);
}

/**
 * Whether an entry is drawn: its module on for this role, its optional
 * workflow on for the tenant, its action held. An href with no manifest entry
 * is a fault in this file, not a hidden door, so it throws.
 */
export function drawn(href: string, who: Entitled): boolean {
  const rule = ruleFor(href);
  // a page the manifest does not know is a page not built yet: not drawn, and
  // `tests/nav.test.ts` names each one so the gap is a list, not a surprise
  if (rule === undefined) return false;
  return outOfReach(rule, who) === null;
}

function drawnLink(p: NavLink, who: Entitled): boolean {
  return drawn(p.href, who) && (p.alsoModule === undefined || who.modules.includes(p.alsoModule));
}

/**
 * The tree this person sees at this level, hrefs filled in, empty sections
 * gone, every label in the firm's words (`terms`, Settings › Terminology):
 * the trees above stay constants in the canonical word and `relabel` is what
 * turns *Vendors* into *Suppliers* — the same map the quick-create uses.
 */
export function navFor(level: 'firm' | 'project', who: Entitled, projectId?: string, terms?: Terms): readonly NavNode[] {
  const fill = (href: string): string => (projectId === undefined ? href : href.replace('[projectId]', projectId));
  const word = (label: string): string => (terms === undefined ? label : relabel(label, terms));
  const draw = (p: NavLink): NavLink => {
    const create = NEW_OF[p.href];
    const { alsoModule: _also, ...shown } = p;
    return { ...shown, href: fill(p.href), label: word(p.label), ...(create === undefined ? {} : { create: word(create) }) };
  };
  const tree = level === 'project' ? NAV_PROJECT : NAV_FIRM;
  const out: NavNode[] = [];
  for (const node of tree) {
    if (node.kind === 'sep') {
      out.push(node);
      continue;
    }
    if (node.kind === 'link') {
      if (drawnLink(node, who)) out.push(draw(node));
      continue;
    }
    const pages = node.pages.filter((p) => drawnLink(p, who)).map(draw);
    if (pages.length > 0) out.push({ ...node, label: word(node.label), pages });
  }
  // a separator with nothing after it, or two in a row, is a line to nowhere
  return out.filter((n, i, all) => n.kind !== 'sep' || (i > 0 && i < all.length - 1 && all[i + 1]?.kind !== 'sep'));
}

/** An address's query, as `URLSearchParams` and Next's `useSearchParams` both read one. */
export interface QueryLike {
  get(name: string): string | null;
}

/**
 * Which nav entry a pathname lights up: the entry itself, or the list a record was opened from. An entry that carries a
 * query (`/site-controls?projectId=…`) is the page only with what it carries: the project's Measurements & imprest is lit
 * for that project, whatever else the address holds (a page of its lists), and not for another.
 */
export function currentEntry(
  pathname: string,
  tree: readonly NavNode[],
  search: QueryLike | null = null,
): { readonly href: string; readonly sectionId: string | null; readonly exact: boolean } | null {
  const links: Array<{ href: string; sectionId: string | null }> = [];
  for (const node of tree) {
    if (node.kind === 'link') links.push({ href: node.href, sectionId: null });
    if (node.kind === 'section') for (const p of node.pages) links.push({ href: p.href, sectionId: node.id });
  }
  const isHere = (href: string): boolean => {
    const at = href.indexOf('?');
    const path = at === -1 ? href : href.slice(0, at);
    if (path !== pathname && `${path}/` !== pathname) return false;
    if (at === -1) return true;
    return [...new URLSearchParams(href.slice(at + 1))].every(([key, value]) => search?.get(key) === value);
  };
  const exact = links.find((l) => isHere(l.href));
  if (exact !== undefined) return { ...exact, exact: true };
  // a record page lights the list it was opened from (`via` in the manifest)
  const route = ROUTES.filter((r) => toRegExp(r.pattern).test(pathname)).sort((a, b) => b.pattern.length - a.pattern.length)[0];
  if (route?.via !== undefined) {
    const viaHref = route.via.replace('[projectId]', projectIdOf(pathname) ?? '');
    const via = links.find((l) => l.href === viaHref);
    if (via !== undefined) return { ...via, exact: false };
  }
  // a page with no entry of its own lights the nearest ancestor it sits under
  const ancestor = links
    .filter((l) => l.href !== '/' && pathname.startsWith(`${l.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0];
  return ancestor === undefined ? null : { ...ancestor, exact: false };
}

/** The project a pathname is inside, or null at the firm level. */
export function projectIdOf(pathname: string): string | null {
  const m = /^\/projects\/([^/]+)/.exec(pathname);
  return m === null ? null : (m[1] ?? null);
}

/**
 * The project the shell is inside: the one in the path, or on Measurements & imprest — a firm page that takes the project
 * from its address (`/site-controls?projectId=`, N-18) — the one named there, and only when it is one of the shell's
 * projects (`projects`, the ones the layout read for this person). The path's id is returned as it is, known or not: the
 * frame holds an unknown one in the switcher with the server's words ("Project not found"). An address's `projectId` that
 * names no project of the shell's is a filter the page answers for, and the shell stays the firm's. The sidebar, the top
 * bar, the frame, the scope switcher and the search's scope all read it here, so none of them flips to the firm's tree
 * while another shows the project.
 */
export function shellProjectIdOf(pathname: string, search: QueryLike | null, projects: ReadonlyArray<{ readonly id: string }>): string | null {
  const inPath = projectIdOf(pathname);
  if (inPath !== null) return inPath;
  const named = pathname === '/site-controls' ? (search?.get('projectId') ?? '') : '';
  return named !== '' && projects.some((p) => p.id === named) ? named : null;
}

/**
 * The quick-create for the current page: what the pill's `+` raises, keyed by
 * the entry's href pattern — never by its label, which is the firm's word and
 * changes under Settings › Terminology. The server's one-call read
 * (`quickCreate`) says whether this person may; this only names which item of
 * that menu the page is about, in the canonical word `navFor` relabels.
 */
export const NEW_OF: Readonly<Record<string, string>> = {
  '/purchase-orders': 'New order',
  '/money/bills': 'New bill',
  '/crm': 'New lead',
  '/crm/board': 'New lead',
  '/projects': 'New project',
  '/documents': 'Upload a document',
  '/vendors': 'New vendor',
  '/vendors/rate-contracts': 'New agreed rate',
  '/inventory': 'Stock receipt',
  '/site-reports': 'File today’s report',
  '/money/payments': 'New payment',
  '/money/client-billing': 'New invoice',
  '/projects/[projectId]/drawings': 'Upload a drawing',
  '/projects/[projectId]/documents': 'Upload a document',
  '/projects/[projectId]/orders': 'New order',
  '/projects/[projectId]/site': 'File today’s report',
  '/projects/[projectId]/bills': 'New bill',
  '/projects/[projectId]/client-billing': 'New invoice',
  '/projects/[projectId]/change-orders': 'New variation',
  '/projects/[projectId]/boq': 'New BOQ line',
  '/projects/[projectId]/takeoff': 'New takeoff',
  '/projects/[projectId]/milestones': 'New milestone',
  '/projects/[projectId]/team': 'Add a person',
  '/projects/[projectId]/timesheets': 'New timesheet',
  '/projects/[projectId]/selections': 'New selection',
  '/projects/[projectId]/joinery': 'New joinery item',
  '/projects/[projectId]/client-actions': 'New client action',
  '/projects/[projectId]/recce': 'New recce',
  '/projects/[projectId]/stock': 'Stock receipt',
};

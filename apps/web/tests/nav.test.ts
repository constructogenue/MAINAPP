import { describe, expect, it } from 'vitest';
import { MODULE_KEYS, ACTION_KEYS } from '@cog/contracts';
import { termsFor } from '@cog/design-system';
import { NAV_FIRM, NAV_PROJECT, NEW_OF, currentEntry, drawn, navFor, projectIdOf, shellProjectIdOf, type Entitled, type NavNode } from '../lib/nav.js';
import { ROUTES } from '../lib/routes.js';

/**
 * Two navigations, one shell — generated from modules × roles, never listed.
 *
 * `docs/design/03-navigation.html`: an entry whose module is off is not
 * drawn; an entry whose action the role lacks is not drawn; a section with
 * nothing left in it is not drawn; inside a project the tree is the project's
 * lifecycle with its id in every href. These are the rules the sidebar is
 * built from, so they are proved on the pure function, not on a screenshot.
 */

const EVERYTHING: Entitled = { modules: [...MODULE_KEYS], actions: [...ACTION_KEYS], optional: null };

const hrefsOf = (tree: readonly NavNode[]): string[] =>
  tree.flatMap((n) => (n.kind === 'link' ? [n.href] : n.kind === 'section' ? n.pages.map((p) => p.href) : []));
const sectionsOf = (tree: readonly NavNode[]): string[] => tree.flatMap((n) => (n.kind === 'section' ? [n.id] : []));

describe('the firm’s tree', () => {
  it('draws every section for a role that reaches everything, in the design’s order', () => {
    const tree = navFor('firm', EVERYTHING);
    // Orders, Stock, Vendors and Agreed rates under Procurement, the head the project's menu has too (CF-TST-05)
    expect(sectionsOf(tree)).toEqual(['sales', 'projects', 'procurement', 'site', 'money']);
    expect(hrefsOf(tree).slice(0, 2)).toEqual(['/', '/approvals']);
  });

  it('does not draw the pipeline or the leads when crm and client_billing are off, and Sales goes with them — the rate library is not under Sales (CF-TST-01)', () => {
    const who: Entitled = { ...EVERYTHING, modules: MODULE_KEYS.filter((m) => !['crm', 'client_billing'].includes(m)) };
    const tree = navFor('firm', who);
    expect(sectionsOf(tree)).not.toContain('sales');
    const hrefs = hrefsOf(tree);
    expect(hrefs).not.toContain('/crm/board');
    expect(hrefs).not.toContain('/crm');
    expect(hrefs).not.toContain('/estimation');
  });

  it('drops a section with nothing left in it', () => {
    const who: Entitled = { ...EVERYTHING, modules: MODULE_KEYS.filter((m) => !['crm', 'client_billing', 'estimation'].includes(m)) };
    expect(sectionsOf(navFor('firm', who))).not.toContain('sales');
  });

  it('draws a list by its module, never by the power to write into it — Orders, Approvals and Payments stay for a director', () => {
    const who: Entitled = { ...EVERYTHING, actions: [] };
    const hrefs = hrefsOf(navFor('firm', who));
    for (const href of ['/purchase-orders', '/approvals', '/money/payments', '/documents']) expect(hrefs).toContain(href);
  });

  it('does not draw an entry whose action the server refuses the read without — the door would be refused', () => {
    const none: Entitled = { ...EVERYTHING, actions: [] };
    expect(drawn('/settings/people', none)).toBe(false);
    expect(drawn('/settings/people', { ...EVERYTHING, actions: ['manage_users'] })).toBe(true);
  });

  it('a person who reaches nothing sees Today and My HRMS alone', () => {
    const who: Entitled = { modules: ['dashboard'], actions: [], optional: null };
    const tree = navFor('firm', who);
    expect(hrefsOf(tree)).toEqual(['/', '/my-hrms']);
    expect(tree.some((n) => n.kind === 'sep')).toBe(false);
  });
});

describe('a project’s tree', () => {
  it('fills the project’s id into every href and keeps the lifecycle’s order', () => {
    const tree = navFor('project', EVERYTHING, 'p-1');
    expect(sectionsOf(tree)).toEqual(['design', 'build', 'procurement', 'commercial', 'people', 'close']);
    // every entry is the project's own page, bar the firm page that takes the project as a query (N-18)
    for (const href of hrefsOf(tree)) expect(href.startsWith('/projects/p-1') || href === '/site-controls?projectId=p-1', href).toBe(true);
    // the project's buying under Procurement, with its plan; Build keeps what is built (CF-TST-05)
    const procurement = tree.find((n) => n.kind === 'section' && n.id === 'procurement');
    expect(procurement?.kind === 'section' ? procurement.pages.map((p) => p.label) : []).toEqual(['Purchase Orders', 'Plan', 'Stock']);
    const build = tree.find((n) => n.kind === 'section' && n.id === 'build');
    expect(build?.kind === 'section' ? build.pages.map((p) => p.label) : []).not.toContain('Orders');
  });

  it('does not draw a page whose optional workflow the tenant switched off', () => {
    const tree = navFor('project', { ...EVERYTHING, optional: ['delivery_milestones'] }, 'p-1');
    const hrefs = hrefsOf(tree);
    expect(hrefs).toContain('/projects/p-1/milestones');
    expect(hrefs).not.toContain('/projects/p-1/brief');
    expect(hrefs).not.toContain('/projects/p-1/warranty');
  });

  it('draws every optional page when the switches could not be read', () => {
    const hrefs = hrefsOf(navFor('project', EVERYTHING, 'p-1'));
    expect(hrefs).toContain('/projects/p-1/brief');
    expect(hrefs).toContain('/projects/p-1/handover');
  });

  it('every page the tree wants has a route — nothing in the sidebar is a door to nowhere', () => {
    const wanted = hrefsOf(NAV_PROJECT).concat(hrefsOf(NAV_FIRM));
    const missing = wanted.filter((h) => !ROUTES.some((r) => r.pattern === h.split('?')[0]));
    expect(missing).toEqual([]);
  });
});

describe('which entry the page lights', () => {
  const firm = navFor('firm', EVERYTHING);
  it('the page itself, exactly', () => {
    expect(currentEntry('/money/bills', firm)).toEqual({ href: '/money/bills', sectionId: 'money', exact: true });
    expect(currentEntry('/', firm)).toEqual({ href: '/', sectionId: null, exact: true });
  });
  it('a record lights the list it was opened from, not exactly', () => {
    expect(currentEntry('/purchase-orders/abc', firm)).toEqual({ href: '/purchase-orders', sectionId: 'procurement', exact: false });
    expect(currentEntry('/vendors/v-1', firm)).toEqual({ href: '/vendors', sectionId: 'procurement', exact: false });
  });
  it('a page with no entry lights nothing rather than Today', () => {
    expect(currentEntry('/settings/tax', firm)).toBeNull();
  });
  it('inside a project, the project’s own entries', () => {
    const project = navFor('project', EVERYTHING, 'p-1');
    expect(currentEntry('/projects/p-1/boq/item-9', project)).toEqual({ href: '/projects/p-1/boq', sectionId: 'build', exact: false });
    expect(currentEntry('/projects/p-1', project)?.href).toBe('/projects/p-1');
  });
  it('reads the project out of a pathname', () => {
    expect(projectIdOf('/projects/p-1/boq')).toBe('p-1');
    expect(projectIdOf('/projects')).toBeNull();
    expect(projectIdOf('/purchase-orders/x')).toBeNull();
  });
});

describe('the firm’s words', () => {
  const linksOf = (tree: readonly NavNode[]) => tree.flatMap((n) => (n.kind === 'link' ? [n] : n.kind === 'section' ? n.pages : []));

  it('every entry is drawn in the firm’s word, and the quick-create follows', () => {
    const t = termsFor({ vendor: 'Supplier', variation: 'Change order', dailyReport: 'Site diary', boq: 'Estimate' });
    const firm = linksOf(navFor('firm', EVERYTHING, undefined, t));
    expect(firm.find((l) => l.href === '/vendors')?.label).toBe('Suppliers');
    expect(firm.find((l) => l.href === '/vendors')?.create).toBe('New supplier');
    expect(firm.find((l) => l.href === '/site-reports')?.label).toBe('Site diaries');
    expect(firm.find((l) => l.href === '/site-reports')?.create).toBe('File today’s site diary');
    const project = linksOf(navFor('project', EVERYTHING, 'p-1', t));
    expect(project.find((l) => l.href === '/projects/p-1/change-orders')?.label).toBe('Change orders');
    expect(project.find((l) => l.href === '/projects/p-1/boq')?.create).toBe('New Estimate line');
  });

  it('the quick-create is keyed by href, so a relabelled entry keeps its +', () => {
    for (const href of Object.keys(NEW_OF)) expect(ROUTES.some((r) => r.pattern === href), href).toBe(true);
    const plain = linksOf(navFor('firm', EVERYTHING));
    expect(plain.find((l) => l.href === '/vendors')?.create).toBe('New vendor');
  });
});

describe('the project’s Measurements & imprest (N-18)', () => {
  const href = '/site-controls?projectId=p-1';
  const build = (who: Entitled): string[] => hrefsOf(navFor('project', who, 'p-1'));

  it('is drawn for a role that holds the site modules, with the project in its address', () => {
    expect(build(EVERYTHING)).toContain(href);
  });

  it('is not drawn for a role that holds site_controls but not operations: its Build stays BOQ, Takeoff, Recce', () => {
    const finance: Entitled = { modules: ['site_controls', 'boq', 'estimation', 'payments'], actions: [], optional: null };
    const links = build(finance);
    expect(links).not.toContain(href);
    const buildSection = navFor('project', finance, 'p-1').find((n) => n.kind === 'section' && n.id === 'build');
    expect(buildSection?.kind === 'section' ? buildSection.pages.map((p) => p.href) : null).toEqual([
      '/projects/p-1/boq',
      '/projects/p-1/takeoff',
      '/projects/p-1/recce',
    ]);
  });

  it('does not carry its extra requirement into what the sidebar draws', () => {
    const link = navFor('project', EVERYTHING, 'p-1').flatMap((n) => (n.kind === 'section' ? n.pages : n.kind === 'link' ? [n] : [])).find((l) => l.href === href);
    expect(link?.href).toBe('/site-controls?projectId=p-1');
    expect(Object.keys(link ?? {})).not.toContain('alsoModule');
  });
});

describe('the shell inside a project on Measurements & imprest (N-18)', () => {
  const P = '6c17cbe0-ff49-422d-93d2-6fa1403ffc00';
  const query = (q: string): URLSearchParams => new URLSearchParams(q);

  // the projects the layout read for this person
  const MINE = [{ id: P }, { id: '0b4f3c1e-2a6d-4e8f-9c1b-7d5e3a2f1c00' }];

  it('reads the project from the path, or on /site-controls from the address, and nowhere else from the address', () => {
    expect(shellProjectIdOf(`/projects/${P}/boq`, query(''), MINE)).toBe(P);
    expect(shellProjectIdOf('/site-controls', query(`projectId=${P}`), MINE)).toBe(P);
    expect(shellProjectIdOf('/site-controls', query(`projectId=${P}&imprestCursor=abc`), MINE)).toBe(P);
    // the firm's own Measurements & imprest, and an empty one, are the firm
    expect(shellProjectIdOf('/site-controls', query(''), MINE)).toBeNull();
    expect(shellProjectIdOf('/site-controls', query('projectId='), MINE)).toBeNull();
    expect(shellProjectIdOf('/site-controls', null, MINE)).toBeNull();
    // another page's `projectId` is a filter, not the shell's project
    expect(shellProjectIdOf('/tasks', query(`projectId=${P}`), MINE)).toBeNull();
    // the path wins over the address
    expect(shellProjectIdOf(`/projects/${P}`, query('projectId=other'), MINE)).toBe(P);
  });

  it('takes the address’s project only when it is one of the shell’s, and the path’s whether it is or not', () => {
    const UNKNOWN = '9d2c4b1a-0000-4e8f-9c1b-7d5e3a2f1c00';
    // a project this person was not given, or none at all: the shell stays the firm's, and the page answers for its filter
    expect(shellProjectIdOf('/site-controls', query(`projectId=${UNKNOWN}`), MINE)).toBeNull();
    expect(shellProjectIdOf('/site-controls', query('projectId=not-a-project'), MINE)).toBeNull();
    // the layout could not read the projects: no address names one of them
    expect(shellProjectIdOf('/site-controls', query(`projectId=${P}`), [])).toBeNull();
    // the path's project is returned as it is, so the frame can hold an unknown one with the server's words
    expect(shellProjectIdOf(`/projects/${UNKNOWN}/boq`, query(''), MINE)).toBe(UNKNOWN);
    expect(shellProjectIdOf(`/projects/${UNKNOWN}`, query(''), [])).toBe(UNKNOWN);
  });

  it('lights the project’s Measurements & imprest entry as the current page, whatever else the address holds', () => {
    const tree = navFor('project', EVERYTHING, P);
    const entry = `/site-controls?projectId=${P}`;
    expect(currentEntry('/site-controls', tree, query(`projectId=${P}`))).toEqual({ href: entry, sectionId: 'build', exact: true });
    expect(currentEntry('/site-controls', tree, query(`projectId=${P}&measurementsCursor=abc`))).toEqual({ href: entry, sectionId: 'build', exact: true });
    // another project's address is not this project's entry
    expect(currentEntry('/site-controls', tree, query('projectId=someone-else'))).toBeNull();
    expect(currentEntry('/site-controls', tree, null)).toBeNull();
  });

  it('leaves the firm’s tree as it was: its entry is lit by the path alone', () => {
    const firm = navFor('firm', EVERYTHING);
    expect(currentEntry('/site-controls', firm)).toEqual({ href: '/site-controls', sectionId: 'site', exact: true });
    expect(currentEntry('/site-controls', firm, query('imprestCursor=abc'))).toEqual({ href: '/site-controls', sectionId: 'site', exact: true });
  });
});

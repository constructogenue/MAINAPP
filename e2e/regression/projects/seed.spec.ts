import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { DEMO_TENANTS } from '../../../scripts/demo-principals.mjs';
import {
  card,
  cellOf,
  columnHeads,
  crumbs,
  h1,
  listTitle,
  listRow,
  listTable,
  navLink,
  open,
  openSection,
  rupees,
  stageButtons,
  sub,
  tab,
  tabs,
  type ProjectList,
  type ProjectWire,
} from './_helpers';

/**
 * T-PROJ rows that read the seeded demo tenant, Bhitarang Interiors
 * (read-only: nothing here writes).
 */

const [BHITARANG] = DEMO_TENANTS as unknown as [{ readonly slug: string; readonly admin: { readonly email: string } }];
const ADMIN = BHITARANG.slug === 'bhitarang-interiors' ? BHITARANG.admin.email : '';

/** `projectHealthBand` as the list prints it (`projects/vocabulary.ts`). */
const HEALTH: Readonly<Record<string, string>> = {
  'on-track': 'On track',
  'at-risk': 'Watch closely',
  'over-budget': 'Over contract',
  'no-budget': 'Add contract value',
};

interface Rollup {
  readonly items: Array<{ id: string; code: string; health: string; orderedPct: number | null; margin: { atRisk: string | null } }>;
  readonly orderedSoFar: string;
}

test('T-PROJ-001 · Projects list renders the seeded projects', async ({ asUser }) => {
  expect(ADMIN, 'the seeded Bhitarang administrator').not.toBe('');
  const admin = api(ADMIN);
  const list = expectStatus(await admin.get<ProjectList>('/api/v1/projects?limit=50'), 200, 'list projects');
  expect(list.count).toBe(6);
  const rollup = expectStatus(await admin.get<Rollup>(`/api/v1/rollups/projects?ids=${list.items.map((p) => p.id).join(',')}`), 200, 'rollup');

  const page = await asUser(ADMIN);
  await open(page, '/');
  await openSection(page, 'Projects');
  await navLink(page, 'All projects').click();
  await expect(page).toHaveURL(/\/projects$/);

  await expect(listTitle(page)).toHaveText('All projects');
  await expect(sub(page)).toHaveText(`6 projects · 4 in progress · ${rupees(rollup.orderedSoFar)} ordered so far`);
  // every state the server holds has its tab (CF-PRJ-29)
  await expect(tabs(page).getByRole('link')).toHaveText(['In progress', 'Won', 'Handed over', 'Lead', 'Lost', 'Closed', 'All']);
  await expect(tab(page, 'All')).toHaveAttribute('aria-current', 'page');
  for (const label of ['In progress', 'Won', 'Handed over', 'Lead', 'Lost', 'Closed']) await expect(tab(page, label)).not.toHaveAttribute('aria-current', 'page');
  expect(await columnHeads(page)).toEqual(['Project', 'Health', 'Contract', 'Ordered so far', 'Ordered against contract', 'Margin at risk']);
  await expect(listTable(page).locator('tbody tr')).toHaveCount(6);

  // NCB-02 was created without a contract value
  await expect(listRow(page, 'NCB-02')).toHaveCount(1);
  await expect(await cellOf(page, 'NCB-02', 'Contract')).toHaveText('—');
  await expect(await cellOf(page, 'NCB-02', 'Health')).toHaveText('Add contract value');

  // each Health pill is the rollup's band for that id
  for (const p of list.items) {
    const band = rollup.items.find((r) => r.id === p.id)?.health;
    expect(band, `rollup band of ${p.code}`).toBeDefined();
    await expect(await cellOf(page, p.code, 'Health'), p.code).toHaveText(HEALTH[band ?? ''] ?? '');
  }
});

interface Unsigned {
  readonly total: string;
}
interface Cash {
  readonly payables: { dueThisWeek: { total: string } };
}

test('T-PROJ-040 · Overview renders a seeded in-progress project', async ({ asUser }) => {
  const admin = api(ADMIN);
  const list = expectStatus(await admin.get<ProjectList>('/api/v1/projects?q=ANU-01'), 200, 'find ANU-01');
  const anu = list.items.find((p) => p.code === 'ANU-01');
  expect(anu, 'seeded ANU-01').toBeDefined();
  const id = anu?.id ?? '';
  const project = expectStatus(await admin.get<ProjectWire>(`/api/v1/projects/${id}`), 200, 'get ANU-01');
  expect(project.moves).toEqual(['handed_over', 'closed']);
  const rollup = expectStatus(await admin.get<Rollup>(`/api/v1/rollups/projects?ids=${id}`), 200, 'rollup');
  const unsigned = expectStatus(await admin.get<Unsigned>(`/api/v1/projects/change-orders/unsigned?projectId=${id}`), 200, 'unsigned');
  const cash = expectStatus(await admin.get<Cash>(`/api/v1/today/cash-against-payables?projectId=${id}`), 200, 'payables');
  const terms = expectStatus(await admin.get<{ variation: string }>('/api/v1/settings/terminology'), 200, 'terminology');
  const item = rollup.items.find((r) => r.id === id);
  expect(item?.orderedPct, 'ANU-01 has a contract value, so an ordered share').not.toBeNull();

  const page = await asUser(ADMIN);
  await open(page, '/projects');
  await listRow(page, 'ANU-01').getByRole('link', { name: 'ANU-01', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${id}$`));

  await expect(crumbs(page)).toHaveText(['ANU-01']);
  await expect(h1(page)).toHaveText('Overview');
  await expect(sub(page)).toHaveText(`${project.name} — what on it needs you, then the rest. On site since ${String(project.startedOn)}.`);
  await expect(stageButtons(page)).toHaveText(['Mark handed over', 'Close project']);
  await expect(page.locator('main header.pgh .pgh-a a.btn.primary')).toHaveText('Raise an order');
  // the hero: the project's own, its date line led by the code
  await expect(page.locator('main section.hero .eyebrow')).toHaveText(new RegExp(`^ANU-01 · `));

  // the plan's "Variations awaiting signature (the tenant's word)": the tile is titled by `terms().unsignedVariations`,
  // "Unsigned <variations>" in the firm's word (`packages/design-system/src/words.ts`)
  const unsignedTitle = `Unsigned ${terms.variation.toLowerCase()}s`;
  await expect(page.locator('main section.card.tile h2.ct')).toHaveText(['Ordered and billed', 'Margin at risk', unsignedTitle, 'Payables this week']);
  await expect(card(page, 'Ordered and billed').locator('b.fig')).toHaveText(`${String(item?.orderedPct)}%`);
  await expect(card(page, 'Margin at risk').locator('b.fig')).toHaveText(item?.margin.atRisk === null || item === undefined ? '—' : rupees(item.margin.atRisk));
  await expect(card(page, unsignedTitle).locator('b.fig')).toHaveText(rupees(unsigned.total));
  await expect(card(page, 'Payables this week').locator('b.fig')).toHaveText(rupees(cash.payables.dueThisWeek.total));
  await expect(page.locator('main section.card:not(.tile) h2.ct')).toHaveText(['Milestones this week', 'Site this week', 'Money in and out', 'Team']);
});

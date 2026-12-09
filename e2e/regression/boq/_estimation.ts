import { expect, type Dialog, type Locator, type Page } from '@playwright/test';
import type { Tenant } from '../support/tenants';
import { formHydrated } from '../support/hydration';
import { analyse, clearEstimation, clearRateViews, estTenant, field, open, resetRateColumns, type EstimationInput, type EstimationItem } from './_helpers';

/**
 * T-BOQ rows 122-149: the rate analysis library (`/estimation`), from the screen.
 *
 * **The tenant.** The library is tenant-wide, so a row that counts rows owns a tenant:
 * `estTenant` (no trade packages, and no vendor but T-BOQ-059's inactive V3), provisioned once per worker. A
 * worker runs its tests one at a time, so `freshLibrary` empties the library and puts
 * the admin's column choice and saved views back first, and the test then owns all three.
 */

export const GYPSUM = 'Gypsum false ceiling, 12 mm';

/** The own tenant, with an empty library, default columns and no saved views. */
export async function freshLibrary(): Promise<Tenant> {
  const tenant = await estTenant();
  await clearEstimation(tenant);
  await resetRateColumns(tenant);
  await clearRateViews(tenant);
  return tenant;
}

/** Items through the API, in the order given. */
export async function seedItems(tenant: Tenant, items: ReadonlyArray<Partial<EstimationInput> & { itemName: string }>): Promise<EstimationItem[]> {
  const made: EstimationItem[] = [];
  for (const item of items) made.push(await analyse(tenant, item));
  return made;
}

/** The list's title: the current view's name. */
export function listTitle(page: Page): Locator {
  return page.locator('main header.pgh h1.pt');
}

/** The views menu's opener, beside the title (CF-RG-96). */
export function viewsOpener(page: Page): Locator {
  return page.locator('main header.pgh details.views-wrap > summary.view-switch');
}

/** The page header's sub line. */
export function sub(page: Page): Locator {
  return page.locator('main header.pgh p.ps');
}

export function library(page: Page): Locator {
  return page.getByRole('table', { name: 'Rate library' });
}

/** The data rows, in screen order. */
export function libRows(page: Page): Locator {
  return library(page).locator('tbody tr.row-link');
}

/** The row of an item, by the name that starts its item cell (the cell's text runs on into its sub line, so no word boundary). */
export function libRow(page: Page, name: string): Locator {
  return libRows(page).filter({ has: page.locator('td[data-p="1"]').filter({ hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }) });
}

/** The names of the rows, in screen order (the first text node of the item cell). */
export async function libNames(page: Page): Promise<string[]> {
  return libRows(page).locator('td[data-p="1"] > span:first-child').evaluateAll((els) =>
    els.map((e) => (e.firstChild?.textContent ?? '').trim()).filter((t) => t !== ''),
  );
}

export function headers(page: Page): Locator {
  return library(page).locator('thead th:not(.check)');
}

/** The header of the "Analyse a rate" section's form. */
export function newForm(page: Page): Locator {
  return page.locator('#analyse form');
}

/** Open `/estimation?new=1` and wait for its form to be React's. */
export async function openForm(page: Page, query = ''): Promise<Locator> {
  await open(page, `/estimation?new=1${query}`);
  const form = newForm(page);
  await formHydrated(form);
  return form;
}

export interface TypedRate {
  readonly itemName: string;
  readonly trade: string;
  readonly uom: string;
  readonly materialCost: string;
  readonly labourCost: string;
  readonly equipmentCost: string;
  readonly overheadPct: string;
  readonly marginPct: string;
}

/** The plan's T-BOQ-124 entry. */
export const GYPSUM_TYPED: TypedRate = {
  itemName: GYPSUM,
  trade: 'Ceilings',
  uom: 'sqft',
  materialCost: '62.40',
  labourCost: '28.75',
  equipmentCost: '4.10',
  overheadPct: '6',
  marginPct: '15',
};

/** Fill the form with what a person types. The Trade control is a select when the tenant has a trade list. */
export async function fillRate(form: Locator, rate: Partial<TypedRate>): Promise<void> {
  for (const [name, value] of Object.entries(rate)) {
    const control = field(form, name);
    if ((await control.evaluate((e) => e.tagName)) === 'SELECT') await control.selectOption(value);
    else await control.fill(value);
  }
}

/** Every field of the form as it reads now. */
export async function rateValues(form: Locator): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of ['itemName', 'trade', 'uom', 'benchmark', 'materialCost', 'labourCost', 'equipmentCost', 'overheadPct', 'marginPct']) {
    out[name] = await field(form, name).inputValue();
  }
  return out;
}

export function submit(form: Locator): Locator {
  return form.getByRole('button', { name: /^(Analyse rate|Analysing…)$/ });
}

/** The refusal's title line (a Notice's `strong.t`), joined. */
export async function refusalTitle(form: Locator): Promise<string> {
  const alert = form.getByRole('alert');
  await expect(alert).toBeVisible();
  return (await alert.locator('strong.t').allTextContents()).join('');
}

/** A row's cells, by the column the library draws (all columns shown). */
export function rowCells(row: Locator): { item: Locator; base: Locator; material: Locator; labour: Locator; equipment: Locator; direct: Locator; overhead: Locator; margin: Locator; remove: Locator } {
  const td = row.locator(':scope > td');
  return {
    item: td.nth(1),
    base: td.nth(2),
    material: td.nth(3),
    labour: td.nth(4),
    equipment: td.nth(5),
    direct: td.nth(6),
    overhead: td.nth(7),
    margin: td.nth(8),
    remove: td.nth(9),
  };
}

/** The row's visible Delete button (the stacked-row copy sits in a closed menu). */
export function deleteButton(row: Locator): Locator {
  return row.locator('td.row-act').getByRole('button', { name: 'Delete' });
}

/**
 * Click a row's Delete and answer whatever asks first: a native `confirm()` (the handler is registered BEFORE the click)
 * or an in-page dialog. Returns whether a confirmation was asked, captured the moment it was first seen. Today nothing
 * asks (CF-RG-34); a fix that adds a confirmation must not break the rows that delete through the UI.
 */
export async function deleteRow(page: Page, row: Locator): Promise<boolean> {
  let asked = false;
  const onDialog = (d: Dialog): void => {
    asked = true;
    void d.accept();
  };
  page.on('dialog', onDialog);
  const inPage = page.getByRole('alertdialog').or(page.getByRole('dialog').filter({ hasText: /delete/i }));
  try {
    await deleteButton(row).click();
    await expect
      .poll(async () => {
        if (asked) return true;
        if ((await inPage.count()) > 0) {
          asked = true;
          return true;
        }
        return (await row.count()) === 0;
      })
      .toBe(true);
    if ((await inPage.count()) > 0) await inPage.getByRole('button', { name: /^(Delete|Confirm|Yes)/ }).click();
  } finally {
    page.off('dialog', onDialog);
  }
  return asked;
}

/** The pager's count line. */
export function pagerCount(page: Page): Locator {
  return page.locator('main .pager .count');
}

export function pagerLink(page: Page, which: 'Previous page' | 'Next page'): Locator {
  // a disabled arrow has no href, so it is not a link by role
  return page.locator(`main .pager nav.pages a[aria-label="${which}"]`);
}

export function chips(page: Page): Locator {
  return page.locator('main .chips');
}

/**
 * Wide enough for the whole table. The list's own width, not the window's, picks the columns: under 1100px
 * of content the priority-3 columns (Material, Labour, Equipment, Overhead and the Remove column) are not drawn
 * (`styles.css` `table.lv-t .p3`), which a 1280px window already is. The plan's steps are written for the full table.
 */
export async function wide(page: Page): Promise<Page> {
  await page.setViewportSize({ width: 1700, height: 1000 });
  return page;
}

/** The pager's count line, exactly: the per-page menu's own entries sit inside it, so they are matched, not spelled. */
export async function expectPager(page: Page, total: number, perPage: number, range: string, message?: string, filteredFrom?: number): Promise<void> {
  const of = filteredFrom === undefined ? '' : ` filtered from ${String(filteredFrom)}`;
  await expect(pagerCount(page), message).toHaveText(new RegExp(`^Total ${String(total)} items${of} · ${String(perPage)} per page(?:[0-9]+ per page)* · ${range}$`));
}

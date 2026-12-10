import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { elementHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import {
  LA,
  LB,
  LC,
  actionAnswered,
  addLines,
  boqPath,
  bugOnPage,
  cells,
  countActions,
  expectUnreachable,
  handedOverOn,
  lineExists,
  lineRow,
  linesTable,
  makeProject,
  open,
  raiseFromBoq,
  statValue,
  userOf,
  vendor,
} from './_helpers';

/** T-BOQ: the lines table's rows, selection, Edit, Delete and the phone kebab (`lines-table.tsx`, `delete.tsx`). */

async function openTable(page: Page, projectId: string): Promise<void> {
  await open(page, boqPath(projectId));
  // the table is a client island: rows answer clicks and keys only once React owns them
  await elementHydrated(linesTable(page).locator('tbody tr.row-link').first());
}

function bar(page: Page): Locator {
  return page.locator('.bulkbar[role="region"]');
}

function deleteIn(row: Locator): Locator {
  return cells(row).actions.getByRole('button', { name: 'Delete' });
}

/** Press a line's Delete, and say yes in the dialog that names it (CF-PRJ-08). */
async function confirmDelete(page: Page, row: Locator): Promise<void> {
  await deleteIn(row).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
}

test('T-BOQ-041 · A row click opens the line; the checkbox and action cells do not', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA, LB]);
  const page = await as('admin');
  await openTable(page, p.id);
  const row = lineRow(page, LA.description);
  // the description cell, off the link (its bottom-right corner, in the cell's padding): the row's own click
  const itemBox = await cells(row).item.boundingBox();
  if (itemBox === null) throw new Error('the description cell has no box');
  await page.mouse.click(itemBox.x + itemBox.width - 3, itemBox.y + itemBox.height - 2);
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq/${String(la?.id)}$`));
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
  await elementHydrated(linesTable(page).locator('tbody tr.row-link').first());

  await cells(row).check.click();
  await expect(cells(row).check).toBeChecked();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));

  // the empty part of the Edit/Delete cell: its right edge, past both controls
  const box = await cells(row).actions.boundingBox();
  if (box === null) throw new Error('the action cell has no box');
  await page.mouse.click(box.x + box.width - 3, box.y + box.height / 2);
  // an absence: the row's click would navigate within a round trip; nothing must happen
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
});

test('T-BOQ-042 · Keyboard on the lines table', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const items = await addLines(tenant, p.id, [LA, LB, LC]);
  const lb = items.find((i) => i.description === LB.description);
  const page = await as('admin');
  await openTable(page, p.id);
  const rows = linesTable(page).locator('tbody tr.row-link');
  // the roving tab stop: the first row is the one Tab reaches
  await expect(rows.nth(0)).toHaveAttribute('tabindex', '0');
  await expect(rows.nth(1)).toHaveAttribute('tabindex', '-1');
  await rows.nth(0).focus();
  await page.keyboard.press('ArrowDown');
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press('Space');
  await expect(bar(page)).toHaveAttribute('aria-label', '1 selected');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(bar(page)).toHaveAttribute('aria-label', '2 selected');
  await page.keyboard.press('Escape');
  await expect(bar(page)).toHaveCount(0);
  await page.keyboard.press('Control+A');
  await expect(bar(page)).toHaveAttribute('aria-label', '3 selected');
  await expect(rows.nth(2)).toBeFocused();
  await page.keyboard.press('Enter');
  // rows run Ceilings, Electrical, Glazing: the focused third row is LB
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq/${String(lb?.id)}$`));
});

test('BOQ filters clear hidden selections and keep a keyboard entry point', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LB]);
  const page = await as('admin');
  await openTable(page, p.id);

  const first = lineRow(page, LA.description);
  await first.focus();
  await page.keyboard.press('Space');
  await expect(bar(page)).toHaveAttribute('aria-label', '1 selected');

  await page.getByRole('searchbox', { name: 'Find a line' }).fill(LB.description);
  await expect(first).toHaveCount(0);
  await expect(bar(page)).toHaveCount(0);
  await expect(lineRow(page, LB.description)).toHaveAttribute('tabindex', '0');

  await page.getByLabel('Order coverage').selectOption('full');
  await expect(linesTable(page)).toContainText('No BOQ lines match these filters.');
});

test('T-BOQ-043 · Row checkboxes, the bulk bar and "Clear selection"', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LB, LC]);
  // the bar's "Raise an order" needs the Orders module and `create_po` (procurement's; the administrator holds it too since N-05)
  const page = await as('proc');
  await openTable(page, p.id);
  const la = lineRow(page, LA.description);
  const lb = lineRow(page, LB.description);
  await cells(la).check.check();
  await cells(lb).check.check();
  await expect(bar(page)).toHaveAttribute('aria-label', '2 selected');
  await expect(bar(page).locator('.n')).toHaveText('2 selected');
  await expect(bar(page).getByRole('button', { name: 'Raise an order' })).toBeVisible();
  await expect(bar(page).getByRole('button', { name: 'Clear selection' })).toBeVisible();
  await expect(la).toHaveAttribute('aria-selected', 'true');
  await expect(lb).toHaveAttribute('aria-selected', 'true');
  // a count, never a sum (by design: no endpoint totals an arbitrary selection)
  await expect(bar(page)).not.toContainText('₹');
  await bar(page).getByRole('button', { name: 'Clear selection' }).click();
  await expect(bar(page)).toHaveCount(0);
  await expect(cells(la).check).not.toBeChecked();
  await expect(cells(lb).check).not.toBeChecked();
});

test('T-BOQ-044 · The row\'s Edit link', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  await openTable(page, p.id);
  await cells(lineRow(page, LA.description)).actions.getByRole('link', { name: 'Edit' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq/${String(la?.id)}$`));
  await expect(page.getByRole('heading', { name: 'Edit Ceilings · 1' })).toBeVisible();
});

test('T-BOQ-045 · Deleting an unreferenced line recomputes the totals', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const items = await addLines(tenant, p.id, [LA, LB, LC]);
  const lc = items.find((i) => i.description === LC.description);
  const page = await as('admin');
  await openTable(page, p.id);
  await actionAnswered(page, () => confirmDelete(page, lineRow(page, LC.description)));
  const check = async (): Promise<void> => {
    await expect(lineRow(page, LC.description)).toHaveCount(0);
    await expect(statValue(page, 'Cost')).toHaveText('₹4,48,543.63');
    await expect(statValue(page, 'Margin')).toHaveText('₹1,00,604.12');
    await expect(statValue(page, 'Client value')).toHaveText('₹5,49,147.75');
  };
  await check();
  expect(await lineExists(String(lc?.id))).toBe(false);
  // The DELETE the action sent is server to server; its 204 is read back as: the
  // line is gone, and a second DELETE of it is the 404 of a line that is not there.
  expect((await apiAs('admin').del(`/api/v1/projects/${p.id}/boq/${String(lc?.id)}`)).status).toBe(404);
  await page.reload();
  await check();
});

test('T-BOQ-046 · Delete asks for no confirmation', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  await openTable(page, p.id);
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await deleteIn(lineRow(page, LA.description)).click();
  await bugOnPage(page, 'CF-PRJ-08', {
    symptom: async () => {
      await expect(lineRow(page, LA.description)).toHaveCount(0);
      expect(dialogs).toEqual([]);
      await expect.poll(() => lineExists(String(la?.id))).toBe(false);
    },
    fixed: async () => {
      // a confirmation naming the line; cancelling keeps it
      if (dialogs.length === 0) {
        const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog'));
        await expect(confirm).toContainText('Ceilings 1');
        await confirm.getByRole('button', { name: /cancel/i }).click();
      } else expect(dialogs[0]).toContain('Ceilings 1');
      await expect(lineRow(page, LA.description)).toHaveCount(1);
      expect(await lineExists(String(la?.id))).toBe(true);
    },
  });
});

test('T-BOQ-047 · Deleting a line an order references is refused silently', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const v1 = await vendor(tenant, 'V1');
  await raiseFromBoq(apiAs('proc'), { projectId: p.id, vendorId: v1.id, boqItemIds: [String(la?.id)], gstRate: 1800 });
  const page = await as('admin');
  await openTable(page, p.id);
  await actionAnswered(page, () => confirmDelete(page, lineRow(page, LA.description)));
  const message = 'this BOQ line has been ordered against and cannot be deleted while that purchase order exists';
  const res = await apiAs('admin').del<{ code: string; message: string }>(`/api/v1/projects/${p.id}/boq/${String(la?.id)}`);
  expect(res.status).toBe(409);
  expect(res.body.message).toBe(message);
  expect(await lineExists(String(la?.id))).toBe(true);
  await bugOnPage(page, 'CF-PRJ-08', {
    symptom: async () => {
      await expect(lineRow(page, LA.description)).toHaveCount(1);
      await expect(page.getByText(message)).toHaveCount(0);
      await expect(page.locator('main [role="alert"]')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.getByText(message)).toBeVisible();
      await expect(lineRow(page, LA.description)).toHaveCount(1);
    },
  });
});

test('T-BOQ-048 · Deleting on a handed-over project: no Delete is drawn, and the API refuses', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [line] = await addLines(tenant, p.id, [LA]);
  expect((await apiAs('admin').post(`/api/v1/projects/${p.id}/state`, { state: 'handed_over' })).status).toBe(200);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  const readOnly = `${p.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`;
  const row = lineRow(page, LA.description);
  await bugOnPage(page, 'CF-PRJ-08', {
    symptom: async () => {
      await elementHydrated(linesTable(page).locator('tbody tr.row-link').first());
      await actionAnswered(page, () => confirmDelete(page, row));
      await expect(row).toHaveCount(1);
      await expect(page.getByText(readOnly)).toHaveCount(0);
      await expect(page.locator('main [role="alert"]')).toHaveCount(0);
    },
    fixed: async () => {
      // CF-PRJ-09 (this batch): a project no longer worked draws no Delete (nor Edit), so nothing is pressed
      // T14: the banner's exact date, not its shape
      await expect(page.locator('header.pgh + .notice strong.t')).toHaveText(`Read-only · handed over on ${String(await handedOverOn(p.id))}`);
      await expect(row).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Delete' })).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Edit' })).toHaveCount(0);
    },
  });
  const res = await apiAs('admin').del<{ message: string }>(`/api/v1/projects/${p.id}/boq/${String(line?.id)}`);
  expect(res.status).toBe(409);
  expect(res.body.message).toBe(readOnly);
  expect(await lineExists(String(line?.id))).toBe(true);
});

test('T-BOQ-049 · E4 Delete: a zero-role login can delete', { tag: ['@bug'] }, async ({ tenant, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [lc] = await addLines(tenant, p.id, [LC]);
  const res = await apiAs('zero').del(`/api/v1/projects/${p.id}/boq/${String(lc?.id)}`);

  await bug('N-01', {
    symptom: async () => {
      expect(res.status).toBe(204);
      expect(await lineExists(String(lc?.id))).toBe(false);
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      expect(await lineExists(String(lc?.id))).toBe(true);
    },
  });
});

test('T-BOQ-050 · E5 Delete: the API is unreachable', async ({ tenant, asUser, testId }) => {
  // The plan's E5 is the page on the dead-API copy: no table is drawn, so no Delete is
  // offered for brief rule 9's action reroute to carry.
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(boqPath(p.id));
  await expectUnreachable(page);
  await expect(page.getByRole('button', { name: 'Delete' })).toHaveCount(0);
});

test('T-BOQ-051 · E6 Delete from a stale page', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [lc] = await addLines(tenant, p.id, [LC]);
  const a = await as('admin');
  const b = await as('admin');
  await openTable(a, p.id);
  await openTable(b, p.id);
  await actionAnswered(a, () => confirmDelete(a, lineRow(a, LC.description)));
  await expect(lineRow(a, LC.description)).toHaveCount(0);
  expect(await lineExists(String(lc?.id))).toBe(false);
  await actionAnswered(b, () => confirmDelete(b, lineRow(b, LC.description)));
  // B's DELETE is server to server; the answer it got is the API's for a line that is gone
  expect((await apiAs('admin').del(`/api/v1/projects/${p.id}/boq/${String(lc?.id)}`)).status).toBe(404);
  await bugOnPage(b, 'CF-PRJ-08', {
    symptom: async () => {
      await expect(lineRow(b, LC.description)).toHaveCount(0);
      await expect(b.getByText('That line was already removed')).toHaveCount(0);
      await expect(b.locator('main [role="alert"]')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(b.getByText('That line was already removed')).toBeVisible();
    },
  });
});

test('T-BOQ-052 · E7 Delete: a double click posts twice', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [lc] = await addLines(tenant, p.id, [LA, LC]).then((items) => items.filter((i) => i.description === LC.description));
  const page = await as('admin');
  await openTable(page, p.id);
  const actions = countActions(page);
  // a double click on Delete only asks; the double click that can post twice is on the dialog's own Delete
  await deleteIn(lineRow(page, LC.description)).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).dblclick();
  await expect(lineRow(page, LC.description)).toHaveCount(0);
  // an absence: a second POST would leave within a round trip of the first
  await page.waitForTimeout(1_500);
  expect(await lineExists(String(lc?.id))).toBe(false);
  // whichever POST came second met a line already gone: the API's answer to that is 404
  expect((await apiAs('admin').del(`/api/v1/projects/${p.id}/boq/${String(lc?.id)}`)).status).toBe(404);
  await bugOnPage(page, 'CF-PRJ-08', {
    symptom: async () => {
      expect(actions.posts).toHaveLength(2);
    },
    fixed: async () => {
      expect(actions.posts).toHaveLength(1);
    },
  });
});

test.describe('at phone width', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('T-BOQ-053 · At phone width, the row kebab opens the edit page instead of its menu', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
    const p = await makeProject(tenant, testId);
    const [la] = await addLines(tenant, p.id, [LA]);
    const page = await as('admin');
    await page.setViewportSize({ width: 390, height: 844 });
    await openTable(page, p.id);
    const kebab = page.locator('td.row-kebab summary[aria-label="Actions for Ceilings 1"]');
    await kebab.click();
    await bugOnPage(page, 'CF-PRJ-10', {
      symptom: async () => {
        await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq/${String(la?.id)}$`));
      },
      fixed: async () => {
        const menu = page.locator('td.row-kebab details[open] .row-acts');
        await expect(menu.getByRole('link', { name: 'Edit' })).toBeVisible();
        await expect(menu.getByRole('button', { name: 'Delete' })).toBeVisible();
        await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
      },
    });
  });

  test('T-BOQ-054 · At phone width, the kebab\'s Edit and Delete work', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
    const p = await makeProject(tenant, testId);
    const items = await addLines(tenant, p.id, [LA, LC]);
    const la = items.find((i) => i.description === LA.description);
    const lc = items.find((i) => i.description === LC.description);
    const page = await as('admin');
    await page.setViewportSize({ width: 390, height: 844 });
    await openTable(page, p.id);
    await page.locator('td.row-kebab summary[aria-label="Actions for Ceilings 1"]').click();
    const navigatedAway = new RegExp(`/projects/${p.id}/boq/${String(la?.id)}$`).test(page.url()) || (await page.waitForURL(/\/boq\/[0-9a-f-]{36}$/, { timeout: 3_000 }).then(() => true, () => false));
    await bugOnPage(page, 'CF-PRJ-10', {
      symptom: async () => {
        // tapping the kebab navigates before its menu can be used
        expect(navigatedAway).toBe(true);
        await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq/${String(la?.id)}$`));
        expect(await lineExists(String(lc?.id))).toBe(true);
      },
      fixed: async () => {
        expect(navigatedAway).toBe(false);
        await page.locator('td.row-kebab details[open] .row-acts').getByRole('link', { name: 'Edit' }).click();
        await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq/${String(la?.id)}$`));
        await page.goBack();
        await elementHydrated(linesTable(page).locator('tbody tr.row-link').first());
        await page.locator('td.row-kebab summary[aria-label="Actions for Electrical 1"]').click();
        // a delete asks first, as every delete in this file confirms it (fix-plan, "Fixed branches changed with their fix, phase D")
        await actionAnswered(page, async () => {
          await page.locator('td.row-kebab details[open] .row-acts').getByRole('button', { name: 'Delete' }).click();
          await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
        });
        await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
        await expect(lineRow(page, LC.description)).toHaveCount(0);
        expect(await lineExists(String(lc?.id))).toBe(false);
      },
    });
  });
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test('T-BOQ-055 · On a phone, item names are squeezed and broken mid-word', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
    const p = await makeProject(tenant, testId);
    await addLines(tenant, p.id, [LA, LB, { section: 'Glazing', itemNo: 2, description: 'Manifestation film, frosted', uom: 'rmt', quantityWhole: 42, quantityMillionths: 0, rate: '65000', costRate: '48000' }]);
    const page = await as('admin');
    await page.setViewportSize({ width: 375, height: 812 });
    await openTable(page, p.id);
    const link = cells(lineRow(page, LB.description)).item.locator('a.row-id');
    const measured = await link.evaluate((el) => {
      const text = el.firstChild;
      const table = el.closest('table');
      const range = document.createRange();
      let brokenWord = false;
      if (text !== null && text.nodeType === Node.TEXT_NODE) {
        const s = text.textContent ?? '';
        const at = s.indexOf('Partition');
        range.setStart(text, at);
        range.setEnd(text, at + 'Partition'.length);
        // one word on two lines draws two boxes
        brokenWord = new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top))).size > 1;
      }
      const words: Array<[string, number]> = [];
      if (text !== null && text.nodeType === Node.TEXT_NODE) {
        const s = text.textContent ?? '';
        for (const m of s.matchAll(/\S+/g)) {
          const r = document.createRange();
          r.setStart(text, m.index);
          r.setEnd(text, m.index + m[0].length);
          words.push([m[0], new Set(Array.from(r.getClientRects()).map((x) => Math.round(x.top))).size]);
        }
      }
      return { width: el.getBoundingClientRect().width, table: table?.getBoundingClientRect().width ?? 0, brokenWord, words, cell: el.parentElement?.getBoundingClientRect().width ?? 0 };
    });
    const broken = measured.words.filter(([, lines]) => lines > 1).map(([w]) => w);
    await bugOnPage(page, 'N-08', {
      symptom: async () => {
        // The log measured about 60 px (measured here: 63.5 px of a 301 px table). Plan deviation: at
        // that width "Partition" itself fits on one line; the words broken inside are the next two.
        expect(measured.width).toBeLessThan(80);
        expect(broken).toEqual(['toughened', 'frameless']);
      },
      fixed: async () => {
        expect(measured.width).toBeGreaterThanOrEqual(measured.table / 2);
        expect(broken).toEqual([]);
        expect(measured.brokenWord).toBe(false);
      },
    });
  });
});

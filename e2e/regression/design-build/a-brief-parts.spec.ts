import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { API_ROUTES } from '../../../packages/contracts/src/api/routes';
import { briefRead, db } from '../support/db';
import type { Tenant } from '../support/tenants';
import { bug } from '../support/known-bugs';
import {
  acknowledgeBrief,
  actionPosts,
  addRoomApi,
  addStatementApi,
  answered,
  asApi,
  bareButton,
  briefAt,
  briefPath,
  DBP,
  briefRows,
  expectAckStamp,
  expectCrashPage,
  expectNotThrottled,
  expectStateRefusal,
  expectUnreachableState,
  field,
  formIn,
  handOver,
  istDayOf,
  listBriefs,
  makeProject,
  open,
  padTo,
  pagerOf,
  pathOf,
  press,
  roomRows,
  rowsOf,
  sectionOf,
  setBriefStatus,
  statementRows,
  successOf,
  userOf,
  doubleClickOrdered,
} from './_helpers-a';

/**
 * T-DB-029 to 052: the Brief tab's rooms and statements, and its lists (`brief/page.tsx`, `forms.tsx`, `actions.ts`).
 * The two zero-role rows (T-DB-033, 041) are in `a-design-build.api.spec.ts`.
 *
 * Plan deviations: T-DB-029 fills People and the other fields again on the second save, because the room form is an upsert
 * by name that writes every field it posts (an empty People would clear it); T-DB-036 triggers its refusal with a brief
 * acknowledged in another tab, because the `1e3` the plan names still crashes (CF-PRJ-12) and so hides the reset;
 * T-DB-049 seeds the two groups the plan's order names beside the Assumed one; T-DB-052 hands over a project that already
 * holds a brief, so the confirmation of an in-place save is drawn (the first save's is never drawn, CF-RG-23).
 */

const NOT_SAVED = 'Nothing was saved.';
const ACKNOWLEDGED_ROOM = 'The client has acknowledged this version. Save a change to the brief to create the next one, and edit that.';

async function roomForm(page: Page): Promise<Locator> {
  return formIn(sectionOf(page, 'Rooms'), 'Save this room');
}

async function statementForm(page: Page): Promise<Locator> {
  return formIn(sectionOf(page, 'What was agreed around the edges'), 'Add it');
}

interface RoomFields {
  roomName: string;
  areaSqft: string;
  headcount: string;
  purpose: string;
  requirements: string;
}

async function fillRoom(form: Locator, v: Partial<RoomFields>): Promise<void> {
  for (const [name, value] of Object.entries(v)) await field(form, name).fill(value);
}

const saveRoomButton = (form: Locator): Locator => form.getByRole('button', { name: 'Save this room', exact: true });
const addButton = (form: Locator): Locator => form.getByRole('button', { name: 'Add it', exact: true });

/**
 * The room table's rows as cell text: the four data cells; the fifth is the room's own controls (CF-PRJ-25). Read in one pass,
 * and waited for by the caller (`expect.poll`): counted and then read row by row, a row the redraw took away between the two
 * waited out the whole timeout for its cells, and the poll with it (T-DB-037, found failing so 2026-11-24).
 */
async function roomLines(page: Page): Promise<string[][]> {
  return rowsOf(sectionOf(page, 'Rooms')).evaluateAll((rows) =>
    rows.map((row) => Array.from(row.querySelectorAll('td')).slice(0, 4).map((td) => (td as HTMLElement).innerText.replace(/\s+/g, ' ').trim())),
  );
}

/** The statement groups: `[label, lines]` in page order. */
async function statementGroups(page: Page): Promise<Array<[string, string[]]>> {
  return sectionOf(page, 'What was agreed around the edges').locator('dl.kv').evaluate((dl) =>
    Array.from(dl.querySelectorAll(':scope > div')).map((g): [string, string[]] => [
      (g.querySelector('dt')?.textContent ?? '').trim(),
      Array.from(g.querySelectorAll('li')).map((li) => (li.textContent ?? '').trim()),
    ]),
  );
}

/**
 * A draft brief, with B's page open and hydrated on its room and statement forms, and the brief then issued and acknowledged by
 * A. B's forms are drawn on a DRAFT: an issued brief may be frozen by RPT-D-27's other half (versions on issue), which hides them.
 */
async function acknowledgedBehindB(
  as: (role: 'admin') => Promise<Page>,
  tenant: Tenant,
  admin: ReturnType<typeof asApi>,
  projectId: string,
): Promise<{ b: Page; briefId: string }> {
  const v1 = await briefAt(admin, projectId, 'draft');
  const b = await as('admin');
  await open(b, pathOf(projectId, 'brief'));
  await roomForm(b);
  await statementForm(b);
  await setBriefStatus(admin, v1.id, 'issued');
  // acknowledged by the client while B's tab is open: RPT-D-27 decides how, see `acknowledgeBrief`
  await acknowledgeBrief(tenant, projectId, v1.id);
  return { b, briefId: v1.id };
}

test('T-DB-029 · Save a room, and saving it again updates it', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await roomForm(page);
  const boardroom = { roomName: 'Boardroom', areaSqft: '450', headcount: '12', purpose: 'Board meetings, 12-seat', requirements: 'VC-ready, acoustic panelling' };
  await fillRoom(form, boardroom);
  await press(page, saveRoomButton(form));
  await expect(successOf(form)).toHaveText('Boardroom saved.');
  await expect(rowsOf(sectionOf(page, 'Rooms'))).toHaveCount(1);
  await expect.poll(() => roomLines(page)).toEqual([['Boardroom', '450 sq ft', '12', 'Board meetings, 12-seat VC-ready, acoustic panelling']]);
  expect(await roomRows(tenant, v1.id)).toMatchObject([{ room_name: 'Boardroom', area_sqft: 450, headcount: 12, purpose: 'Board meetings, 12-seat', requirements: 'VC-ready, acoustic panelling' }]);

  // the same room again, with a larger area: an update of the one row, not a second row
  await fillRoom(form, { ...boardroom, areaSqft: '480' });
  await press(page, saveRoomButton(form));
  await expect(successOf(form)).toHaveText('Boardroom saved.');
  await expect(rowsOf(sectionOf(page, 'Rooms')).first().locator('td').nth(1)).toHaveText('480 sq ft');
  // `roomLines` is one read of the rows; the save's revalidation re-renders the list, and a read that lands in that
  // re-render saw no rows at all (an empty list, once, under a loaded run). The same expectation, polled until the
  // list has settled, as a web-first assertion would wait.
  const check = async (): Promise<void> => {
    await expect.poll(() => roomLines(page)).toEqual([['Boardroom', '480 sq ft', '12', 'Board meetings, 12-seat VC-ready, acoustic panelling']]);
  };
  await check();
  expect(await roomRows(tenant, v1.id)).toMatchObject([{ room_name: 'Boardroom', area_sqft: 480, headcount: 12 }]);
  await page.reload();
  await check();
});

test('T-DB-030 · E1 Save this room: no room name', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await roomForm(page);
  const posts = actionPosts(page);
  await fillRoom(form, { areaSqft: '450' });
  await saveRoomButton(form).click();
  expect(await field(form, 'roomName').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  await expect(form.locator('.notice')).toHaveCount(0);
  expect(posts.count(), 'no request was sent').toBe(0);
  expect(await roomRows(tenant, v1.id)).toEqual([]);
});

test('T-DB-031 · E2 Save this room: 1e3 as an area crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await roomForm(page);
  await fillRoom(form, { roomName: 'Boardroom', areaSqft: '1e3' });
  await press(page, saveRoomButton(form));
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    // `parseWholeNumber('1e3')` throws `MoneyInputError` out of the action: the `=== null` check after it is dead code
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
      await expect(form.locator('.notice.bad strong.t')).toHaveText('An area is a whole number of square feet.');
      await expect(form.locator('.notice.bad p')).toHaveText(NOT_SAVED);
    },
  });
  expect(await roomRows(tenant, v1.id)).toEqual([]);
});

test('T-DB-032 · E3 Save this room: area 0 or headcount -1 crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  for (const typed of [{ areaSqft: '0' }, { headcount: '-1' }, { areaSqft: '10000001' }]) {
    await open(page, pathOf(p1.id, 'brief'));
    const form = await roomForm(page);
    await fillRoom(form, { roomName: 'Boardroom', ...typed });
    await press(page, saveRoomButton(form));
    await expectNotThrottled(page);
    await bug('CF-PRJ-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
        await expect(form.getByRole('alert')).toBeVisible();
        await expect(form.locator('.notice.bad p')).toContainText(NOT_SAVED);
      },
    });
    expect(await roomRows(tenant, v1.id), JSON.stringify(typed)).toEqual([]);
  }
});

test('T-DB-034 · E6 Save this room on a brief acknowledged in another tab', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { b, briefId } = await acknowledgedBehindB(as, tenant, admin, p1.id);
  const form = await roomForm(b);
  await fillRoom(form, { roomName: 'Pantry', areaSqft: '120' });
  await press(b, saveRoomButton(form));
  await expectStateRefusal(form, ACKNOWLEDGED_ROOM);
  await expect(form.locator('.notice.bad p')).toHaveText(NOT_SAVED);
  expect(await roomRows(tenant, briefId)).toEqual([]);
});

test('T-DB-035 · E7 Save this room: a double click makes one row', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await roomForm(page);
  await fillRoom(form, { roomName: 'Pantry', areaSqft: '120' });
  // a second POST, if the browser sends one, is held until the first answer is drawn and the first write is read
  const { sent } = await doubleClickOrdered(page, saveRoomButton(form), async () => {
    await expect(rowsOf(sectionOf(page, 'Rooms'))).toHaveCount(1);
    expect(await roomRows(tenant, v1.id)).toHaveLength(1);
  });
  // a room is an upsert by name: a second POST, if the browser sent one, rewrites the one row
  expect([1, 2]).toContain(sent);
  expect(await roomRows(tenant, v1.id), 'one room row').toMatchObject([{ room_name: 'Pantry', area_sqft: 120 }]);
  // the exact settled outcome of the second POST: it rewrote the row (its stamp moved); with one POST nothing did
  expect(await db.value(`SELECT updated_at > created_at FROM projects.brief_rooms WHERE tenant_id = $1 AND brief_id = $2 AND room_name = 'Pantry'`, [tenant.id, v1.id])).toBe(sent === 2);
  // and the one notice
  await expect(form.locator('.notice')).toHaveCount(1);
  await expect(successOf(form)).toHaveText('Pantry saved.');
  await expect.poll(async () => (await roomLines(page)).length).toBe(1);
  await page.reload();
  // polled: read straight after a reload, the list can still be unrendered, which read as "no rooms" (closing run, 2026-11-06)
  await expect.poll(() => roomLines(page)).toEqual([['Pantry', '120 sq ft', '—', '']]);
});

test('T-DB-036 · E8 Save this room: a refusal wipes the room', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { b } = await acknowledgedBehindB(as, tenant, admin, p1.id);
  const form = await roomForm(b);
  const typed = { roomName: 'Boardroom', areaSqft: '450', headcount: '12', purpose: 'Board meetings, 12-seat', requirements: 'VC-ready, acoustic panelling' };
  await fillRoom(form, typed);
  await press(b, saveRoomButton(form));
  await expectStateRefusal(form, ACKNOWLEDGED_ROOM);
  await expectNotThrottled(b);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      for (const name of Object.keys(typed)) await expect(field(form, name), name).toHaveValue('');
    },
    fixed: async () => {
      for (const [name, value] of Object.entries(typed)) await expect(field(form, name), name).toHaveValue(value);
    },
  });
});

test('T-DB-037 · A mistyped room or statement cannot be removed or renamed', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  await addRoomApi(admin, v1.id, { roomName: 'Recepion' });
  await addRoomApi(admin, v1.id, { roomName: 'Reception' });
  await addStatementApi(admin, v1.id, 'exclusion', 'Lose furniture excluded');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  await expect(rowsOf(sectionOf(page, 'Rooms'))).toHaveCount(2);
  await expect(sectionOf(page, 'What was agreed around the edges').locator('li')).toHaveText(['Lose furniture excluded']);
  const control = /remove|delete|rename|edit/i;
  const removers = (scope: Locator): Locator => scope.getByRole('button', { name: control });
  const deletes = Object.values(API_ROUTES).filter((r) => r.path.startsWith('/api/v1/design-build/brief/') && r.method === 'DELETE').map((r) => r.path);
  await expectNotThrottled(page);
  await bug('CF-PRJ-25', {
    symptom: async () => {
      await expect(removers(sectionOf(page, 'Rooms'))).toHaveCount(0);
      await expect(removers(sectionOf(page, 'What was agreed around the edges'))).toHaveCount(0);
      await expect(sectionOf(page, 'Rooms').getByRole('link', { name: control })).toHaveCount(0);
      expect(deletes).toEqual([]);
      expect((await roomRows(tenant, v1.id)).map((r) => r['room_name'])).toEqual(['Recepion', 'Reception']);
    },
    fixed: async () => {
      const rooms = sectionOf(page, 'Rooms');
      const edges = sectionOf(page, 'What was agreed around the edges');
      const remove = /remove|delete/i;
      const roomNames = async (): Promise<string[]> => (await roomLines(page)).map((cells) => cells[0] ?? '').sort();
      const storedNames = async (): Promise<string[]> => (await roomRows(tenant, v1.id)).map((row) => String(row['room_name'])).sort();
      // one remove control for each seeded room (2) and statement (1), and one rename control for each room (2)
      await expect(rooms.getByRole('button', { name: remove })).toHaveCount(2);
      await expect(edges.getByRole('button', { name: remove })).toHaveCount(1);
      await expect(rooms.getByRole('button', { name: 'Rename', exact: true })).toHaveCount(2);

      // renaming the mistyped room corrects that room: the row's name is the new one, and there are still two rooms
      const mistyped = rowsOf(rooms).filter({ hasText: 'Recepion' });
      await (await bareButton(mistyped, 'Rename')).click();
      // a room row holds two forms now (Remove, and the rename once opened): pick the rename by its button (CF-PRJ-25)
      const rename = mistyped.locator('form').filter({ has: page.getByRole('button', { name: 'Save the name', exact: true }) });
      await expect(rename).toHaveCount(1);
      await expect(field(rename, 'roomName')).toHaveValue('Recepion');
      await field(rename, 'roomName').fill('Reception 2');
      await press(page, rename.getByRole('button', { name: 'Save the name', exact: true }));
      await expect.poll(roomNames).toEqual(['Reception', 'Reception 2']);
      expect(await storedNames()).toEqual(['Reception', 'Reception 2']);
      await page.reload();
      // waited for, as above: after a reload the project's page streams in under its loading state, and a read made before
      // the rooms are drawn reads none (found failing so, 2026-11-24)
      await expect.poll(roomNames).toEqual(['Reception', 'Reception 2']);
      expect(await storedNames()).toEqual(['Reception', 'Reception 2']);

      // a name the brief already has is refused in words, and what was typed stays
      const second = rowsOf(rooms).filter({ hasText: 'Reception 2' });
      await (await bareButton(second, 'Rename')).click();
      const clash = second.locator('form').filter({ has: page.getByRole('button', { name: 'Save the name', exact: true }) });
      await expect(clash).toHaveCount(1);
      await field(clash, 'roomName').fill('Reception');
      await press(page, clash.getByRole('button', { name: 'Save the name', exact: true }));
      await expectStateRefusal(clash, 'This brief already has a room called Reception.');
      await expect(field(clash, 'roomName')).toHaveValue('Reception');
      expect(await storedNames()).toEqual(['Reception', 'Reception 2']);

      // Remove on a room takes that room away, and only that one
      await page.reload();
      await press(page, rowsOf(rooms).filter({ hasText: 'Reception 2' }).getByRole('button', { name: remove }));
      await expect.poll(roomNames).toEqual(['Reception']);
      expect(await storedNames()).toEqual(['Reception']);

      // the statement's Remove (an icon button named "Remove") takes the statement away
      await press(page, await bareButton(edges, 'Remove'));
      await expect(edges.locator('li')).toHaveCount(0);
      expect(await statementRows(tenant, v1.id)).toEqual([]);
      await page.reload();
      await expect(rowsOf(rooms).locator('td:first-child')).toHaveText(['Reception']);
      await expect(edges.locator('li')).toHaveCount(0);
      expect(deletes.some((p) => /\/rooms\/:\w+$/.test(p))).toBe(true);
      expect(deletes.some((p) => /\/statements\/:\w+$/.test(p))).toBe(true);
    },
  });
});

test('T-DB-038 · Add a statement', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await statementForm(page);
  await field(form, 'kind').selectOption('exclusion');
  await field(form, 'body').fill('Loose furniture is outside scope');
  await press(page, addButton(form));
  await expect(successOf(form)).toHaveText('Added.');
  await field(form, 'kind').selectOption('decision_maker');
  await field(form, 'body').fill('Mr. Anand Rao signs off design');
  await press(page, addButton(form));
  await expect(sectionOf(page, 'What was agreed around the edges').locator('dl.kv > div')).toHaveCount(2);

  const check = async (): Promise<void> => {
    expect(await statementGroups(page)).toEqual([
      ['Who decides', ['Mr. Anand Rao signs off design']],
      ['Excluded', ['Loose furniture is outside scope']],
    ]);
  };
  await check();
  expect(await statementRows(tenant, v1.id)).toMatchObject([
    { kind: 'decision_maker', body: 'Mr. Anand Rao signs off design' },
    { kind: 'exclusion', body: 'Loose furniture is outside scope' },
  ]);
  await page.reload();
  await check();
});

test('T-DB-039 · E1 Add a statement: an empty line', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await statementForm(page);
  const posts = actionPosts(page);
  await addButton(form).click();
  expect(await field(form, 'body').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  await expect(form.locator('.notice')).toHaveCount(0);
  expect(posts.count(), 'no request was sent').toBe(0);
  expect(await statementRows(tenant, v1.id)).toEqual([]);
});

test('T-DB-040 · E3 Add a statement: a line over 1,000 characters crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await statementForm(page);
  const long = padTo('Loose furniture is outside scope: ', 1001);
  await field(form, 'body').fill(long);
  await press(page, addButton(form));
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
      await expect(form.getByRole('alert')).toBeVisible();
      await expect(form.locator('.notice.bad p')).toContainText(NOT_SAVED);
    },
  });
  expect(await statementRows(tenant, v1.id)).toEqual([]);
});

test('T-DB-042 · E7 Add a statement: a double click adds one', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await statementForm(page);
  await field(form, 'kind').selectOption('exclusion');
  await field(form, 'body').fill('Loose furniture is outside scope');
  const { sent } = await doubleClickOrdered(page, addButton(form), async () => {
    await expect(sectionOf(page, 'What was agreed around the edges').locator('li').first()).toBeVisible();
  });
  const rows = await statementRows(tenant, v1.id);
  // a second POST would be a second row: a statement is an insert with no key, so a double submit that writes twice fails here
  expect(rows, `${String(sent)} POST(s) were sent; a double click must write one statement, not ${String(rows.length)} copies of "Loose furniture is outside scope"`).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: 'exclusion', body: 'Loose furniture is outside scope' });
  await expect(form.locator('.notice')).toHaveCount(1);
  await expect(successOf(form)).toHaveText('Added.');
  await page.reload();
  expect(await statementGroups(page)).toEqual([['Excluded', ['Loose furniture is outside scope']]]);
});

test('T-DB-043 · E6 Add a statement to a brief acknowledged in another tab', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { b, briefId } = await acknowledgedBehindB(as, tenant, admin, p1.id);
  const form = await statementForm(b);
  await field(form, 'kind').selectOption('exclusion');
  await field(form, 'body').fill('Loose furniture is outside scope');
  await press(b, addButton(form));
  await expectStateRefusal(form, ACKNOWLEDGED_ROOM);
  await expect(form.locator('.notice.bad p')).toHaveText(NOT_SAVED);
  expect(await statementRows(tenant, briefId)).toEqual([]);
});

test('T-DB-044 · E8 Add a statement: a refusal wipes the typed line', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { b } = await acknowledgedBehindB(as, tenant, admin, p1.id);
  const form = await statementForm(b);
  await field(form, 'kind').selectOption('exclusion');
  await field(form, 'body').fill('Loose furniture is outside scope');
  await press(b, addButton(form));
  await expectStateRefusal(form, ACKNOWLEDGED_ROOM);
  await expectNotThrottled(b);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(field(form, 'body')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(form, 'body')).toHaveValue('Loose furniture is outside scope');
    },
  });
});

test('T-DB-045 · L1 Brief rooms: empty', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const rooms = sectionOf(page, 'Rooms');
  await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
  await expect(rooms.locator('.empty b.es-h')).toHaveText('No rooms yet');
  await expect(rooms.locator('table')).toHaveCount(0);
  await expect(rooms.getByRole('button', { name: 'Save this room', exact: true })).toHaveCount(1);
});

test('T-DB-046 · L1 Brief statements: empty', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const edges = sectionOf(page, 'What was agreed around the edges');
  await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
  await expect(edges.locator('.empty b.es-h')).toHaveText('Nothing recorded');
  await expect(edges.locator('dl.kv')).toHaveCount(0);
  await expect(edges.getByRole('button', { name: 'Add it', exact: true })).toHaveCount(1);
});

test('T-DB-047 · L1 Earlier versions: no section while there is one version', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
  await expect(page.locator('main section.card h2.ct')).toHaveText(['Version 1', 'Rooms', 'What was agreed around the edges', 'Change the brief']);
  await expect(page.locator('main h2.ct', { hasText: /Earlier versions/ })).toHaveCount(0);
});

test('T-DB-048 · L6 Brief rooms: a new room is ordered by position, then name', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  await addRoomApi(admin, v1.id, { roomName: 'Pantry' });
  await addRoomApi(admin, v1.id, { roomName: 'Boardroom' });
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  await expect(rowsOf(sectionOf(page, 'Rooms'))).toHaveCount(2);
  const form = await roomForm(page);
  await fillRoom(form, { roomName: 'Cabin 1' });
  await press(page, saveRoomButton(form));
  await expect(rowsOf(sectionOf(page, 'Rooms'))).toHaveCount(3);
  const check = async (): Promise<void> => {
    await expect(rowsOf(sectionOf(page, 'Rooms')).locator('td:first-child')).toHaveText(['Boardroom', 'Cabin 1', 'Pantry']);
    await expect(pagerOf(sectionOf(page, 'Rooms'))).toHaveText('All 3 rooms');
  };
  await check();
  await page.reload();
  await check();
});

test('T-DB-049 · L6 Brief statements: a new statement joins its kind\'s group', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  await addStatementApi(admin, v1.id, 'assumption', 'Power shutdowns are the client\'s');
  await addStatementApi(admin, v1.id, 'client_supplied', 'Ceiling fans are supplied by the client');
  await addStatementApi(admin, v1.id, 'decision_maker', 'Mr. Anand Rao signs off design');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  await expect(sectionOf(page, 'What was agreed around the edges').locator('dl.kv > div')).toHaveCount(3);
  const form = await statementForm(page);
  await field(form, 'kind').selectOption('exclusion');
  await field(form, 'body').fill('Loose furniture is outside scope');
  await press(page, addButton(form));
  await expect(sectionOf(page, 'What was agreed around the edges').locator('dl.kv > div')).toHaveCount(4);
  const check = async (): Promise<void> => {
    expect(await statementGroups(page)).toEqual([
      ['Who decides', ['Mr. Anand Rao signs off design']],
      ['The client supplies', ['Ceiling fans are supplied by the client']],
      ['Assumed', ['Power shutdowns are the client\'s']],
      ['Excluded', ['Loose furniture is outside scope']],
    ]);
  };
  await check();
  await page.reload();
  await check();
});

test('T-DB-050 · L6 Earlier versions: a new version pushes the old one into the table', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  await addRoomApi(admin, v1.id, { roomName: 'Boardroom', areaSqft: 450 });
  await setBriefStatus(admin, v1.id, 'issued');
  await acknowledgeBrief(tenant, p1.id, v1.id);
  const wire = (await listBriefs(admin, p1.id))[0]?.acknowledgedAt;
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
  await expect(page.locator('main h2.ct', { hasText: /Earlier versions/ })).toHaveCount(0);
  const form = await formIn(page.locator('main'), 'Save as the next version');
  await field(form, 'budgetMax').fill('35,00,000');
  await press(page, form.getByRole('button', { name: 'Save as the next version', exact: true }));

  const earlier = sectionOf(page, 'Earlier versions — 1');
  await expect(earlier).toHaveCount(1);
  const check = async (): Promise<void> => {
    const cells = earlier.locator('tbody tr td');
    await expect(cells.nth(0)).toHaveText('1');
    await expect(cells.nth(1)).toHaveText('superseded');
    await expect(cells.nth(3)).toHaveText('1');
    await expectAckStamp(cells.nth(2), String(wire), await istDayOf('client_briefs', v1.id, tenant));
    await expect(pagerOf(earlier)).toHaveText('All 1 version');
  };
  await check();
  const rows = await briefRows(tenant, p1.id);
  expect(rows.map((r) => [r['version'], r['status']])).toEqual([[1, 'superseded'], [2, 'draft']]);
  await page.reload();
  await check();
});

test('T-DB-051 · L7 Brief: an unreachable API is not "No brief yet"', async ({ tenant, asUser, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(pathOf(p1.id, 'brief'));
  await expectUnreachableState(page);
  await expect(page.getByText('Nothing has been written down')).toHaveCount(0);
  await expect(page.getByText('No brief yet')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save the brief', exact: true })).toHaveCount(0);
});

test('T-DB-052 · Saving a brief on a handed-over project is accepted', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const created = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, created.id, 'draft');
  const ph = await handOver(tenant, created);
  const page = await as('admin');
  await open(page, pathOf(ph.id, 'brief'));
  await expect(page.locator('main .notice.info .t')).toHaveText(`Read-only · handed over on ${String(ph.handedOverOn)}`);
  await expect(page.locator('main .notice.info p')).toContainText(`Nothing else on ${ph.code} can be raised or changed`);
  const before = await briefRows(tenant, ph.id);
  const scope = 'Ground-floor reception only';

  await bug('CF-PRJ-09', {
    symptom: async () => {
      // the presses live here: they only run while the defect is open, because once it is closed no form is drawn to press
      const brief = await formIn(sectionOf(page, 'Change the brief'), 'Save the brief');
      await field(brief, 'scopeSummary').fill(scope);
      await press(page, brief.getByRole('button', { name: 'Save the brief', exact: true }));
      await answered(page, brief);
      const room = await roomForm(page);
      await fillRoom(room, { roomName: 'Boardroom', areaSqft: '450' });
      await press(page, saveRoomButton(room));
      await answered(page, room);
      await expectNotThrottled(page);
      await expect(successOf(brief)).toHaveText('Saved as version 1.');
      await expect(successOf(room)).toHaveText('Boardroom saved.');
      expect((await briefRows(tenant, ph.id))[0]).toMatchObject({ scope_summary: scope });
      expect(await roomRows(tenant, v1.id)).toMatchObject([{ room_name: 'Boardroom' }]);
      await page.reload();
      await expect(sectionOf(page, 'Version 1').locator('p')).toHaveText(scope);
    },
    fixed: async () => {
      // CF-PRJ-09 (this batch): the screen draws no write form on a project no longer worked; the server still refuses
      await expect(sectionOf(page, 'Change the brief')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Save the brief', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Save this room', exact: true })).toHaveCount(0);
      const readOnly = `${ph.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`;
      const saved = await admin.put<{ message: string }>(briefPath(ph.id), { ...(await briefRead(ph.id)), scopeSummary: scope });
      expect(saved.status).toBe(409);
      expect(saved.body.message).toBe(readOnly);
      const roomed = await admin.put<{ message: string }>(`${DBP}/brief/${v1.id}/rooms`, { roomName: 'Boardroom', areaSqft: 450 });
      expect(roomed.status).toBe(409);
      expect(roomed.body.message).toBe(readOnly);
      expect(await briefRows(tenant, ph.id)).toEqual(before);
      expect(await roomRows(tenant, v1.id)).toEqual([]);
    },
  });
});

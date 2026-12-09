import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { freshTenant } from '../support/tenants';
import { expectStatus } from '../support/api';
import { expectApiNotThrottled, principalId } from '../orders/_helpers';
import { expectUnreachable } from '../stock/_helpers';
import {
  JOIN,
  JOIN_DONE,
  NINE_STAGES,
  asApi,
  countPosts,
  crumbLabels,
  doubleClick,
  expectApiRefusal,
  expectOutOfReach,
  expectStateRefusal,
  expectCrash,
  expectNoCrash,
  annotateRole,
  expectRoleAnswer,
  expectRoleRead,
  formWith,
  h1,
  handOverProject,
  hydrated,
  input,
  joineryStageRows,
  makePackage,
  makeProject,
  openTab,
  packageRows,
  padTo,
  press,
  readJoinery,
  refusalOf,
  sectionOf,
  signOffFirst,
  successOf,
  tabPath,
  userOf,
} from './_helpers-b';

/** T-DB-179 to T-DB-200: Joinery (`joinery/forms.tsx`, `actions.ts`, `services/projects/src/application/joinery.ts`). */

const START = 'Start it';

const startForm = (page: Page): Locator => formWith(page.locator('main'), START);

/** The package sections: every card except "Start a package" and "No packages yet". */
const packageCards = (page: Page): Locator =>
  page.locator('main section.card').filter({ has: page.locator('h2.ct').filter({ hasNotText: /^(Start a package|No packages yet)$/ }) });

function pkgCard(page: Page, name: string): Locator {
  return page.locator('main section.card').filter({ has: page.locator('h2.ct').filter({ hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} — `) }) });
}

/** A package card's value beside a label (`Where`, `Workshop`, `Install by`, `Progress`). */
function kv(card: Locator, label: string): Locator {
  return card.locator('dl.kv dt').filter({ hasText: new RegExp(`^${label}$`) }).locator('xpath=following-sibling::dd[1]');
}

/** One stage's row in a card, by its stage name. */
function stageRow(card: Locator, name: string): Locator {
  return card.locator('table.tbl tbody tr').filter({ has: card.page().locator('td').filter({ hasText: new RegExp(`^${name}`) }) });
}

const signOffForm = (card: Locator, stage: string): Locator => formWith(card, `Sign off ${stage}`);

async function open(page: Page, projectId: string): Promise<void> {
  await openTab(page, projectId, 'joinery', 'Joinery');
}

/** The "not drawn" CF-RG-23 check: a stage's form leaves with the stage, and takes its message. */
async function expectMessage(page: Page, text: string): Promise<void> {
  await expectNotThrottled(page);
  const shown = page.locator('main').getByText(text, { exact: true });
  await bug('CF-RG-23', {
    symptom: async () => {
      await expect(shown).toHaveCount(0);
    },
    fixed: async () => {
      await expect(shown).toHaveCount(1);
    },
  });
}

const RECEPTION = 'Reception desk – Corian top';

test('T-DB-179 · Joinery with no packages', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  expect(await crumbLabels(page)).toEqual([p.code, 'Design']);
  await expect(page.locator('main section.card h2.ct')).toHaveText(['No packages yet', 'Start a package']);
  await expect(page.locator('main .empty .es-h')).toHaveText('Nothing in the workshop');
  await expect(startForm(page).locator('p.hint')).toHaveText('All nine stages are created with it, so the shape of the process is visible from day one.');
  await expect(page.locator('main .notice.warn strong.t')).toHaveText('The stages cannot be skipped or reordered');
  const res = await asApi(userOf(tenant, 'admin')).get(JOIN(p.id));
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [] });
});

test('T-DB-180 · Joinery for roles holding `design_build`, and for zero-role', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makePackage(asApi(userOf(tenant, 'admin')), p.id, RECEPTION);
  for (const role of ['designer', 'site'] as const) {
    const page = await as(role);
    await open(page, p.id);
    await expect(pkgCard(page, RECEPTION)).toHaveCount(1);
    await expect(signOffForm(pkgCard(page, RECEPTION), 'Site measurement')).toHaveCount(1);
  }
  const read = await asApi(userOf(tenant, 'zero')).get(JOIN(p.id));
  const shown = expectRoleRead(read);
  const zero = await as('zero');
  await zero.setViewportSize({ width: 1700, height: 1000 });
  await zero.goto(tabPath(p.id, 'joinery'));
  await expectNotThrottled(zero);
  if (shown) {
    await expect(h1(zero)).toHaveText('Joinery');
    await expect(signOffForm(pkgCard(zero, RECEPTION), 'Site measurement')).toHaveCount(1);
  } else {
    await expectOutOfReach(zero);
    await expect(packageCards(zero)).toHaveCount(0);
  }
});

test('T-DB-181 · Start a package creates all nine stages', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(startForm(page), START);
  await input(form, 'name').fill(RECEPTION);
  await input(form, 'roomLabel').fill('Reception');
  await input(form, 'workshop').fill('Sai Woodcraft, Peenya');
  await input(form, 'targetInstallDate').fill('2026-12-10');
  await input(form, 'notes').fill('Corian Glacier White, 12 mm');
  await press(page, form, START);
  await expect(successOf(form)).toHaveText(`${RECEPTION} started, at site measurement.`);

  const card = pkgCard(page, RECEPTION);
  const check = async (): Promise<void> => {
    await expect(card.locator('h2.ct')).toHaveText(`${RECEPTION} — Site measurement`);
    await expect(kv(card, 'Where')).toHaveText('Reception');
    await expect(kv(card, 'Workshop')).toHaveText('Sai Woodcraft, Peenya');
    await expect(kv(card, 'Install by')).toHaveText('2026-12-10');
    await expect(kv(card, 'Progress')).toHaveText('0 of 9 signed off');
    const rows = card.locator('table.tbl tbody tr');
    await expect(rows).toHaveCount(9);
    for (const [i, name] of NINE_STAGES.entries()) {
      const cellsOf = await rows.nth(i).locator('td').allTextContents();
      expect([cellsOf[0], cellsOf[1], cellsOf[2], cellsOf[3]].map((s) => s?.trim())).toEqual([String(i + 1), name, 'Outstanding', '—']);
    }
  };
  await check();
  const pkgs = await packageRows(tenant, p.id);
  expect(pkgs).toHaveLength(1);
  expect(pkgs[0]).toMatchObject({
    name: RECEPTION,
    room_label: 'Reception',
    workshop: 'Sai Woodcraft, Peenya',
    current_stage: 'Site measurement',
    target_install_date: '2026-12-10',
    notes: 'Corian Glacier White, 12 mm',
    created_by: await principalId(tenant, userOf(tenant, 'admin')),
  });
  const stages = await joineryStageRows(tenant, String(pkgs[0]?.['id']));
  expect(stages.map((s) => [s['position'], s['name'], s['status']])).toEqual(NINE_STAGES.map((n, i) => [i, n, 'pending']));
  await page.reload();
  await check();
});

test('T-DB-182 · E1 Start a package: no name', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(startForm(page), START);
  const posts = countPosts(page);
  await form.getByRole('button', { name: START, exact: true }).click();
  // the browser blocks the submit: the field is invalid and nothing is sent
  expect(await input(form, 'name').evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  expect(await input(form, 'name').evaluate((el) => (el as HTMLInputElement).required)).toBe(true);
  // absence window: a submit the browser let through would POST within a second
  await page.waitForTimeout(1_000);
  expect(posts()).toBe(0);
  expect(await packageRows(tenant, p.id)).toEqual([]);
});

test('T-DB-183 · E2 Start a package: an impossible install date', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const res = await asApi(userOf(tenant, 'admin')).post<{ code?: string; message?: string; details?: Array<{ path: string }> }>(JOIN(p.id), {
    name: RECEPTION,
    targetInstallDate: '2026-13-01',
  });
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  await expectApiNotThrottled();
  await bug('CF-RG-80', {
    symptom: async () => {
      // the route answers the first schema issue's own words and names no field
      expect(res.body.message).toBe('Invalid ISO date');
      expect(res.body.details).toBeUndefined();
    },
    fixed: async () => {
      expect(res.body.details?.map((d) => d.path)).toEqual(['targetInstallDate']);
    },
  });
  expect(await packageRows(tenant, p.id)).toEqual([]);
});

test('T-DB-184 · E3 Start a package: a name over 200 characters crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(startForm(page), START);
  await input(form, 'name').fill(padTo('Reception desk – Corian top ', 201));
  await press(page, form, START);
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(form)).toBeVisible();
    },
  });
  expect(await packageRows(tenant, p.id)).toEqual([]);
});

test('T-DB-185 · E4 Start a package: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const res = await asApi(userOf(tenant, 'zero')).post(JOIN(p.id), { name: 'Zero-role package' });
  const landed = expectRoleAnswer(res, 201);
  const pkgs = await packageRows(tenant, p.id);
  annotateRole(landed);
  if (landed) {
    expect(pkgs.map((r) => r['name'])).toEqual(['Zero-role package']);
    expect((await joineryStageRows(tenant, String(pkgs[0]?.['id']))).length).toBe(9);
  } else {
    expect(pkgs).toEqual([]);
  }
});

test('T-DB-186 · E7 Start a package: a double click makes one package, not eighteen stages', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(startForm(page), START);
  await input(form, 'name').fill(RECEPTION);
  const { sent } = await doubleClick(page, form, START);
  await expect(successOf(form)).toHaveText(`${RECEPTION} started, at site measurement.`);
  const pkgs = await packageRows(tenant, p.id);
  // a second package, with its own nine stages, would be a double submit that wrote twice
  expect(pkgs, `${String(sent)} POSTs wrote ${String(pkgs.length)} packages`).toHaveLength(1);
  await page.reload();
  await expect(packageCards(page)).toHaveCount(1);
  await expect(packageCards(page).locator('h2.ct')).toHaveText(`${RECEPTION} — Site measurement`);
  expect((await joineryStageRows(tenant, String(pkgs[0]?.['id']))).length).toBe(9);
});

test('T-DB-187 · E8 Start a package: a refusal wipes the note', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  // `joinery_packages` is a tenant-wide switch, so the test takes a tenant of its own (the plan's rg-db-join-e8)
  const t = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(t, 'admin'));
  const p = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'admin'));
  await open(page, p.id);
  const form = await hydrated(startForm(page), START);
  // switched off after the page loaded: the submit reaches a route that is no longer there
  expectStatus(await admin.put('/api/v1/settings/modules/joinery_packages', { enabled: false }), 200, 'switch joinery_packages off');
  const typed = { name: RECEPTION, roomLabel: 'Reception', workshop: 'Sai Woodcraft, Peenya', targetInstallDate: '2026-12-10', notes: 'Corian Glacier White, 12 mm' };
  for (const [name, value] of Object.entries(typed)) await input(form, name).fill(value);
  await press(page, form, START);
  await expectApiRefusal(form, 'no such route', 'NOT_FOUND');
  await expect(form.getByRole('button', { name: START, exact: true })).toBeEnabled();
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      for (const name of Object.keys(typed)) await expect(input(form, name)).toHaveValue('');
    },
    fixed: async () => {
      for (const [name, value] of Object.entries(typed)) await expect(input(form, name)).toHaveValue(value);
    },
  });
  expect(await packageRows(t, p.id)).toEqual([]);
});

test('T-DB-188 · Starting a package on a handed-over project is accepted', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const ph = await handOverProject(tenant, await makeProject(tenant, testId));
  const page = await as('admin');
  await open(page, ph.id);
  await expect(page.locator('main .notice.info[role="note"]')).toHaveCount(1);
  await expectNotThrottled(page);
  await bug('CF-PRJ-09', {
    symptom: async () => {
      // the presses live here: once the defect is closed no form is drawn to press
      const form = await hydrated(startForm(page), START);
      await input(form, 'name').fill('Wardrobe – cabin 2');
      await press(page, form, START);
      await expect(form.getByRole('button', { name: START, exact: true })).toBeEnabled();
      await expect(successOf(form)).toHaveText('Wardrobe – cabin 2 started, at site measurement.');
      expect((await packageRows(tenant, ph.id)).map((r) => r['name'])).toEqual(['Wardrobe – cabin 2']);
    },
    fixed: async () => {
      // CF-PRJ-09 (this batch): no start form is drawn on a project no longer worked; the server still refuses
      await expect(startForm(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: START, exact: true })).toHaveCount(0);
      const res = await asApi(userOf(tenant, 'admin')).post<{ message: string }>(JOIN(ph.id), { name: 'Wardrobe – cabin 2' });
      expect(res.status).toBe(409);
      expect(res.body.message).toBe(
        `${ph.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`,
      );
      expect(await packageRows(tenant, ph.id)).toEqual([]);
    },
  });
});

test('T-DB-189 · Sign off the first stage', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const id = await makePackage(admin, p.id, RECEPTION);
  const page = await as('admin');
  await open(page, p.id);
  const card = pkgCard(page, RECEPTION);
  const form = await hydrated(signOffForm(card, 'Site measurement'), 'Sign off Site measurement');
  await input(form, 'evidenceUrl').fill('https://files.example/rgb01/site-measure.jpg');
  await input(form, 'notes').fill("Measured with client's facility manager");
  await press(page, form, 'Sign off Site measurement');
  const check = async (): Promise<void> => {
    await expect(card.locator('h2.ct')).toHaveText(`${RECEPTION} — Shop drawing approval`);
    await expect(kv(card, 'Progress')).toHaveText('1 of 9 signed off');
    const first = stageRow(card, 'Site measurement');
    await expect(first.locator('td').nth(2)).toHaveText('Signed off');
    await expect(first.locator('td').nth(1)).toContainText("Measured with client's facility manager");
  };
  await check();
  await expectMessage(page, 'Site measurement signed off. Next: Shop drawing approval.');
  const stages = await joineryStageRows(tenant, id);
  expect(stages[0]).toMatchObject({
    status: 'completed',
    evidence_url: 'https://files.example/rgb01/site-measure.jpg',
    notes: "Measured with client's facility manager",
    completed_by: await principalId(tenant, userOf(tenant, 'admin')),
  });
  expect(stages[0]?.['completed_at']).not.toBeNull();
  // the "Signed off" cell: the plan says "a date"; the screen prints the API's raw timestamp text
  // (`joinery/page.tsx:111` `{stage.completedAt ?? '—'}`, `joinery.ts` `completed_at::text`), UTC and to the microsecond
  // (CF-RG-83). Its own bug() call: the lost confirmation above is CF-RG-23's, and each closes on its own.
  await bug('CF-RG-83', {
    symptom: async () => {
      await expect(stageRow(card, 'Site measurement').locator('td').nth(3)).toHaveText(String(stages[0]?.['completed_at']));
      expect(String(stages[0]?.['completed_at'])).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+\+00$/);
    },
    fixed: async () => {
      // the India day it was signed off, as a date
      await expect(stageRow(card, 'Site measurement').locator('td').nth(3)).toHaveText(String(stages[0]?.['completed_ist']));
    },
  });
  expect(stages.slice(1).every((s) => s['status'] === 'pending')).toBe(true);
  expect((await packageRows(tenant, p.id))[0]?.['current_stage']).toBe('Shop drawing approval');
  await page.reload();
  await check();
});

test('T-DB-190 · Signing off all nine completes the package', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const id = await makePackage(admin, p.id, RECEPTION);
  await signOffFirst(admin, p.id, id, 8);
  const page = await as('admin');
  await open(page, p.id);
  const card = pkgCard(page, RECEPTION);
  const form = await hydrated(signOffForm(card, 'Final client acceptance'), 'Sign off Final client acceptance');
  await press(page, form, 'Sign off Final client acceptance');
  const check = async (): Promise<void> => {
    await expect(card.locator('h2.ct')).toHaveText(`${RECEPTION} — Completed`);
    await expect(kv(card, 'Progress')).toHaveText('9 of 9 signed off');
    await expect(card.locator('form')).toHaveCount(0);
  };
  await check();
  await expectMessage(page, 'Final client acceptance signed off. The package is complete.');
  expect((await packageRows(tenant, p.id))[0]?.['current_stage']).toBe('Completed');
  expect((await joineryStageRows(tenant, id)).every((s) => s['status'] === 'completed')).toBe(true);
  await page.reload();
  await check();
});

test('T-DB-191 · Every outstanding stage offers a sign-off that is always refused', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const id = await makePackage(asApi(userOf(tenant, 'admin')), p.id, RECEPTION);
  const page = await as('admin');
  await open(page, p.id);
  const card = pkgCard(page, RECEPTION);
  const buttons = card.getByRole('button', { name: /^Sign off / });
  await expect(signOffForm(card, 'Site measurement')).toHaveCount(1);
  const formCount = await buttons.count();
  await expectNotThrottled(page);
  await bug('CF-PRJ-21', {
    symptom: async () => {
      expect(formCount).toBe(9);
      const third = await hydrated(signOffForm(card, 'Finish and sample approval'), 'Sign off Finish and sample approval');
      await press(page, third, 'Sign off Finish and sample approval');
      await expect(third.getByRole('button', { name: 'Sign off Finish and sample approval', exact: true })).toBeEnabled();
      // the plan quotes only "Shop drawing approval"; on a package with nothing signed off the first stage is outstanding too
      await expectStateRefusal(third, 'Finish and sample approval cannot be signed off yet. Outstanding first: Site measurement, Shop drawing approval.');
      expect((await joineryStageRows(tenant, id))[2]?.['status']).toBe('pending');
    },
    fixed: async () => {
      // only the next eligible stage has a form, and the later ones say they are not reachable yet
      // the decisive assertion; the plan words the later stages "not yet reachable", which the entry does not require
      expect(formCount).toBe(1);
      await expect(buttons).toHaveText(['Sign off Site measurement']);
    },
  });
});

test('T-DB-192 · E3 Sign off: evidence over 2,000 characters crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const id = await makePackage(asApi(userOf(tenant, 'admin')), p.id, RECEPTION);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(signOffForm(pkgCard(page, RECEPTION), 'Site measurement'), 'Sign off Site measurement');
  await input(form, 'evidenceUrl').fill(padTo('https://files.example/rgb01/', 2001));
  await press(page, form, 'Sign off Site measurement');
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(form)).toBeVisible();
    },
  });
  expect((await joineryStageRows(tenant, id))[0]?.['status']).toBe('pending');
});

test('T-DB-193 · E4 Sign off: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const id = await makePackage(admin, p.id, RECEPTION);
  const stage0 = (await readJoinery(admin, p.id)).items[0]?.stages[0]?.id;
  expect(stage0).toBeDefined();
  const res = await asApi(userOf(tenant, 'zero')).post(JOIN_DONE(String(stage0)), {});
  const landed = expectRoleAnswer(res, 200);
  const first = (await joineryStageRows(tenant, id))[0];
  annotateRole(landed);
  if (landed) {
    expect(first?.['status']).toBe('completed');
    expect(first?.['completed_by']).toBe(await principalId(tenant, userOf(tenant, 'zero')));
  } else {
    expect(first?.['status']).toBe('pending');
  }
});

test('T-DB-194 · E6 Sign off from a stale tab', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const id = await makePackage(asApi(userOf(tenant, 'admin')), p.id, RECEPTION);
  const a = await as('admin');
  const b = await as('admin');
  await open(a, p.id);
  await open(b, p.id);
  const formA = await hydrated(signOffForm(pkgCard(a, RECEPTION), 'Site measurement'), 'Sign off Site measurement');
  const formB = await hydrated(signOffForm(pkgCard(b, RECEPTION), 'Site measurement'), 'Sign off Site measurement');
  await press(a, formA, 'Sign off Site measurement');
  await expect(pkgCard(a, RECEPTION).locator('h2.ct')).toHaveText(`${RECEPTION} — Shop drawing approval`);
  const first = (await joineryStageRows(tenant, id))[0];
  await press(b, formB, 'Sign off Site measurement');
  await expectNotThrottled(b);
  await expectStateRefusal(formB, 'Site measurement has already been signed off.');
  const after = (await joineryStageRows(tenant, id))[0];
  // one completion, A's
  expect(after?.['completed_at']).toBe(first?.['completed_at']);
  expect(after?.['completed_by']).toBe(await principalId(tenant, userOf(tenant, 'admin')));
});

test('T-DB-195 · E7 Sign off: a double click signs once', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const id = await makePackage(asApi(userOf(tenant, 'admin')), p.id, RECEPTION);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(signOffForm(pkgCard(page, RECEPTION), 'Site measurement'), 'Sign off Site measurement');
  const { sent, bodies } = await doubleClick(page, form, 'Sign off Site measurement');
  const signed = async (): Promise<void> => {
    await expect(pkgCard(page, RECEPTION).locator('h2.ct')).toHaveText(`${RECEPTION} — Shop drawing approval`);
    await expect(signOffForm(pkgCard(page, RECEPTION), 'Site measurement')).toHaveCount(0);
  };
  await signed();
  // the first POST signs the stage off; a second one finds it signed off and is refused on the form that has gone
  expect(bodies[0]).toContain('Site measurement signed off. Next: Shop drawing approval.');
  if (sent === 2) expect(bodies[1]).toContain('Site measurement has already been signed off.');
  const stages = await joineryStageRows(tenant, id);
  expect(stages.filter((s) => s['status'] === 'completed'), `${String(sent)} POSTs`).toHaveLength(1);
  await expectMessage(page, 'Site measurement signed off. Next: Shop drawing approval.');
  await page.reload();
  await signed();
});

test('T-DB-196 · E8 Sign off: a refusal wipes the evidence', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const id = await makePackage(admin, p.id, RECEPTION);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(signOffForm(pkgCard(page, RECEPTION), 'Site measurement'), 'Sign off Site measurement');
  // the refusal comes from a stale form (not from CF-PRJ-21): the stage is signed off behind the page's back
  const stage0 = (await readJoinery(admin, p.id)).items[0]?.stages[0]?.id;
  expectStatus(await admin.post(JOIN_DONE(String(stage0)), {}), 200, 'sign off behind the page');
  await input(form, 'evidenceUrl').fill('https://files.example/rgb01/sample-board.jpg');
  await input(form, 'notes').fill('Sample board approved by the client');
  await press(page, form, 'Sign off Site measurement');
  await expectNotThrottled(page);
  await expectStateRefusal(form, 'Site measurement has already been signed off.');
  await expect(form.getByRole('button', { name: 'Sign off Site measurement', exact: true })).toBeEnabled();
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(input(form, 'evidenceUrl')).toHaveValue('');
      await expect(input(form, 'notes')).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(form, 'evidenceUrl')).toHaveValue('https://files.example/rgb01/sample-board.jpg');
      await expect(input(form, 'notes')).toHaveValue('Sample board approved by the client');
    },
  });
  // the refused sign-off wrote nothing: the stage keeps the API sign-off's own (empty) evidence
  expect((await joineryStageRows(tenant, id))[0]).toMatchObject({ status: 'completed', evidence_url: '', notes: '' });
});

test('T-DB-197 · Duplicate element ids across the nine sign-off forms', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makePackage(admin, p.id, RECEPTION);
  await makePackage(admin, p.id, 'Wardrobe – cabin 2');
  const page = await as('admin');
  await open(page, p.id);
  // stage 1's form of each of two packages: both use id="notes"
  const first = await hydrated(signOffForm(pkgCard(page, RECEPTION), 'Site measurement'), 'Sign off Site measurement');
  const second = await hydrated(signOffForm(pkgCard(page, 'Wardrobe – cabin 2'), 'Site measurement'), 'Sign off Site measurement');
  await second.locator('label', { hasText: /^Note$/ }).click();
  await expectNotThrottled(page);
  await bug('CF-PRJ-28', {
    symptom: async () => {
      // the label focuses the first form's field
      await expect(input(first, 'notes')).toBeFocused();
      await expect(input(second, 'notes')).not.toBeFocused();
    },
    fixed: async () => {
      await expect(input(second, 'notes')).toBeFocused();
    },
  });
});

test('T-DB-198 · L1 Joinery packages: empty', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  await expect(sectionOf(page, 'No packages yet').locator('.empty .es-h')).toHaveText('Nothing in the workshop');
  await expect(packageCards(page)).toHaveCount(0);
});

test('T-DB-199 · L6 Joinery packages: a new package lands in install-date order', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makePackage(admin, p.id, 'Wardrobe', { targetInstallDate: '2027-01-15' });
  await makePackage(admin, p.id, 'Pantry counter');
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(startForm(page), START);
  await input(form, 'name').fill('Reception desk');
  await input(form, 'targetInstallDate').fill('2026-12-10');
  await press(page, form, START);
  await expect(packageCards(page)).toHaveCount(3);
  const order = ['Reception desk — Site measurement', 'Wardrobe — Site measurement', 'Pantry counter — Site measurement'];
  await expect(packageCards(page).locator('h2.ct')).toHaveText(order);
  await page.reload();
  await expect(packageCards(page).locator('h2.ct')).toHaveText(order);
});

test('T-DB-200 · L7 Joinery: an unreachable API is not "Nothing in the workshop"', async ({ tenant, asUser, testId }) => {
  const p = await makeProject(tenant, testId);
  const dead = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await dead.goto(tabPath(p.id, 'joinery'));
  await expectUnreachable(dead);
  await expect(dead.getByText('Nothing in the workshop')).toHaveCount(0);
  await expect(dead.getByText('No packages yet')).toHaveCount(0);
  await expect(dead.locator('main form')).toHaveCount(0);
  await expect(dead.getByRole('button', { name: START })).toHaveCount(0);
});

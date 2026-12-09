import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { ORIGIN } from '../support/env';
import { sha256 } from '../support/files';
import {
  OPERATOR,
  REFUSED_DETAIL,
  REFUSED_MESSAGE,
  RUNTAG,
  SHALINI,
  THROTTLED,
  adminAddress,
  bracket,
  createThroughForm,
  download,
  ensureOrganisation,
  eventLines,
  eventsFor,
  eventsNewerThan,
  field,
  fillOrganisation,
  findOrgRow,
  formValues,
  holdPosts,
  openPlanFor,
  orgRow,
  organisationCount,
  ORG_FIELDS,
  planOf,
  provisionForm,
  provisionSlot,
  provisionViaApi,
  readZip,
  requestExport,
  rowCells,
  slugFor,
  tenantBySlug,
  tenantRowCount,
  waitAnswered,
  waitExported,
  type NewOrganisation,
} from './_helpers';

/**
 * T-ADM: provisioning through the New organisation form (CTL-345) and what it
 * leaves in the table and the events list (CTL-343, CTL-346).
 *
 * The UI rows that reach `POST /platform/v1/tenants` are in this one file
 * (T-ADM-013, 016, 031, 032, 037, 040–045, 050, 062, 063), run in order in one
 * worker — `default` mode rather than `serial`, so a failing bug test does not
 * skip the rest. Some provision through the API (`provisionViaApi`) rather than
 * the form. Every attempt made here is paced by `provisionSlot()` (6 or fewer
 * recorded attempts in the last 60 s) and retries on "Too many provisioning
 * attempts", which is not counted; 040 and 041 repeat only when nothing was
 * attempted, and otherwise fail naming the throttle. The own tenants and the
 * paging filler of the other specs go through the support provisioner, which
 * is not paced and only retries after a throttle.
 *
 * Plan deviations, for the reused database:
 * - every slug ends in `RUNTAG` and every administrator's address carries it in
 *   its local part (`principal_lookup.external_id` is unique deployment-wide,
 *   so the plan's fixed addresses are refused from the second run on);
 * - a "first event line" is asserted at the index the database gives it: the
 *   number of attempts newer than this one, by any module, because other
 *   modules provision while this runs.
 */
test.describe.configure({ mode: 'default' });

function navapath(): NewOrganisation {
  const email = adminAddress('meher.bharucha', 'navapath-interiors.example');
  return {
    slug: slugFor('navapath'),
    legalName: 'Navapath Interiors Private Limited',
    appOrigin: 'https://navapath-interiors.example',
    adminEmail: email,
    adminExternalId: email,
  };
}

function organisation(base: string, legalName: string, local: string, domain: string): NewOrganisation {
  const email = adminAddress(local, domain);
  return { slug: slugFor(base), legalName, appOrigin: `https://${domain}`, adminEmail: email, adminExternalId: email };
}

function createdNotice(slug: string, email: string): string {
  return `${slug} created, with ${email} as its first administrator. They can sign in now.`;
}

/** The refusal banner's title: the server's message, the code and a request id. */
const REFUSAL_TITLE = new RegExp(`^${REFUSED_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(CONFLICT, request [0-9a-f-]{36}\\)$`);

async function openConsole(asUser: (c: string, a?: 'admin') => Promise<Page>): Promise<Page> {
  const page = await asUser(OPERATOR, 'admin');
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Organisations');
  return page;
}

/**
 * The event line for `slug` sits where the database says it must: after the
 * attempts newer than it, on the page as it stands and after a reload. Other
 * modules provision while the page is read, so a count bounds each index. The page
 * as it stands was rendered before the first count, so the line is at most that
 * far down; an attempt made between that render and the count is counted and not
 * on the page (a run failed on exactly that). The reload is rendered between the
 * two counts, so the line may be at either.
 */
async function expectEventLine(page: Page, slug: string, outcome: 'created' | 'refused'): Promise<void> {
  const shown = (await eventLines(page)).findIndex((l) => l.head === `${slug} — ${outcome}`);
  const before = await eventsNewerThan(slug);
  expect(bracket(0, before), `straight away, the first "${slug} — ${outcome}" line is at ${String(shown)}`).toContain(shown);
  await page.reload();
  const lines = await eventLines(page);
  const after = await eventsNewerThan(slug);
  // the FIRST line for the slug is this attempt's (043/044 have older refusals of the same slug just below it)
  const first = lines.findIndex((l) => l.head === `${slug} — ${outcome}`);
  expect(bracket(before, after), `the first "${slug} — ${outcome}" line is at ${String(first)}`).toContain(first);
}

async function principalsOf(tenantId: string): Promise<Array<{ external_id: string; email: string; roles: string[]; disabled_at: unknown }>> {
  const rows = await db.many(`SELECT external_id, email, roles, disabled_at FROM identity.principals WHERE tenant_id = $1 ORDER BY created_at`, [tenantId]);
  return rows.map((r) => ({ external_id: String(r['external_id']), email: String(r['email']), roles: r['roles'] as string[], disabled_at: r['disabled_at'] }));
}

async function countWhere(sql: string, params: readonly unknown[]): Promise<number> {
  return Number(await db.value(sql, params));
}

test('T-ADM-031 · Create an organisation and its first administrator', async ({ asUser, tenant }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  const org = navapath();
  const page = await openConsole(asUser);
  const form = await createThroughForm(page, org);
  await expect(form.getByRole('note')).toHaveText(createdNotice(org.slug, org.adminEmail));
  await expectEventLine(page, org.slug, 'created');

  const created = await tenantBySlug(org.slug);
  expect(created, 'a tenancy.tenants row').toBeDefined();
  const id = created?.id ?? '';
  expect(await principalsOf(id)).toEqual([{ external_id: org.adminExternalId, email: org.adminEmail, roles: ['admin'], disabled_at: null }]);
  expect(await countWhere(`SELECT count(*)::int FROM identity.role_catalog WHERE tenant_id = $1`, [id])).toBe(10);
  // the seed is the same for every provisioned tenant: the pooled tenant's counts are the reference
  const chains = `SELECT count(*)::int FROM workflow.approval_chains WHERE tenant_id = $1 AND is_active`;
  const poolChains = await countWhere(chains, [tenant.id]);
  expect(poolChains).toBeGreaterThan(0);
  expect(await countWhere(chains, [id])).toBe(poolChains);
  const modules = `SELECT count(*)::int FROM tenancy.tenant_modules WHERE tenant_id = $1`;
  expect(await countWhere(modules, [id])).toBe(await countWhere(modules, [tenant.id]));
  const me = await api(org.adminExternalId).get('/api/v1/identity/me/entitlements');
  expect(me.status).toBe(200);

  await page.reload();
  await expectEventLine(page, org.slug, 'created');
});

test('T-ADM-013 · L6: a new organisation appears in the table', async ({ asUser }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  // Plan deviation: an organisation of this test's own, not T-ADM-031's. T-ADM-031
  // ends by calling `me/entitlements` as its administrator (its plan row), which
  // sets Last active, so its row can no longer read "Not yet".
  const org = organisation('l6', 'Navapath Workspaces LLP', 'kavya.menon', 'navapath-workspaces.example');
  // the moment and the count in one statement, so no organisation falls between them
  const start = await db.one(
    `SELECT now()::text AS at, (SELECT count(*)::int FROM tenancy.list_tenants((SELECT id FROM tenancy.platform_principals WHERE external_id = $1))) AS n`,
    [OPERATOR],
  );
  const before = Number(start['n']);
  const startedAt = String(start['at']);
  const res = await provisionViaApi(org);
  const id = String(expectStatus(res, 201, `provision ${org.slug}`).tenantId);

  const page = await openConsole(asUser);
  const sinceAfter = await countWhere(`SELECT count(*)::int FROM tenancy.tenants WHERE created_at >= $1::timestamptz`, [startedAt]);
  const n = Number(/^(\d+) on this deployment$/.exec(await page.locator('header.pgh p.ps').innerText())?.[1]);
  // up by exactly the organisations created since `before` was read: this one, plus any other
  // module's (the count is deployment-wide and other modules provision meanwhile, hence the bracket)
  expect(bracket(before + 1, before + sinceAfter)).toContain(n);

  for (let pass = 0; pass < 2; pass += 1) {
    if (pass === 1) await page.reload();
    const row = await findOrgRow(page, org.slug);
    const cells = await rowCells(row);
    expect(cells).toEqual({
      legalName: 'Navapath Workspaces LLP',
      sub: `${org.slug} · https://navapath-workspaces.example`,
      plan: '—',
      planTitle: 'No plan has been recorded for this organisation.',
      tally: 'Never connected',
      lastActive: 'Not yet',
    });
  }
  expect(await countWhere(`SELECT count(*)::int FROM tenancy.list_tenants((SELECT id FROM tenancy.platform_principals WHERE external_id = $1)) WHERE id = $2`, [OPERATOR, id])).toBe(1);
});

test('T-ADM-016 · Last active moves once the new admin uses the product', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  // Plan deviation: an organisation of its own (see T-ADM-013), so that nobody has used it yet.
  const org = organisation('active', 'Chitrakala Studio Private Limited', 'rohan.deshpande', 'chitrakala-studio.example');
  const id = await ensureOrganisation(org);
  const page = await openConsole(asUser);
  expect((await rowCells(await findOrgRow(page, org.slug))).lastActive).toBe('Not yet');

  const web = await asUser(org.adminExternalId, 'web');
  await web.goto('/');
  await expect(web.getByRole('heading', { level: 1 })).toHaveText(/^Good (morning|afternoon|evening)$/);

  await page.reload();
  const shown = (await rowCells(await findOrgRow(page, org.slug))).lastActive;
  // both calendar days of the one instant the directory holds
  const days = await db.one(
    `SELECT to_char(last_active_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc,
            to_char(last_active_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist
       FROM tenancy.tenant_directory WHERE tenant_id = $1`,
    [id],
  );
  // The two coincide outside 18:30–24:00 UTC; inside that window only the right one passes.
  // That window is the only place the symptom and the fix can be told apart end to end:
  // an in-window `last_active_at` cannot be planted, because `sqlFixture` runs as
  // `app_runtime`, which has no grant on `tenancy.tenant_directory`
  // (`0026_platform_provisioning.sql:123-126`). Outside it both branches pass.
  await bug('CF-RG-03', {
    symptom: async () => {
      expect(shown).toBe(String(days['utc']));
    },
    fixed: async () => {
      expect(shown).toBe(String(days['ist']));
    },
  });
});

test('T-ADM-062 · A new administrator can sign in at the organisation\'s app origin', async ({ asUser }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  // Plan deviation: an organisation of its own, not T-ADM-031's. T-ADM-031's administrator
  // used the product seconds earlier (`me/entitlements`), and `note_tenant_activity`
  // moves Last active at most once in 5 minutes, so its sign-in here could not be seen.
  const org = organisation('signin', 'Navapath Design Build LLP', 'tanvi.kulkarni', 'navapath-designbuild.example');
  const id = await ensureOrganisation(org);
  const activeBefore = await db.one(`SELECT last_active_at, now()::text AS at FROM tenancy.tenant_directory WHERE tenant_id = $1`, [id]);
  expect(activeBefore['last_active_at']).toBeNull();
  const web = await asUser(org.adminExternalId, 'web');
  await web.goto('/');
  await expect(web).toHaveURL(`${ORIGIN.web}/`);
  const dateLine = new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' }).format(new Date());
  await expect(web.locator('header.pgh p.ps')).toHaveText(`${dateLine} · 0 of 6 setup steps done`);
  // Plan deviation: the plan says every tile reads ₹0.00. Margin at risk on an
  // organisation with no cost budget is ABSENT by design (`Absent`, DASH-01:
  // "an absent figure has to look absent"), so it reads "—"; every other tile reads ₹0.00.
  const tiles = web.locator('section.card.tile');
  await expect(tiles).toHaveCount(4);
  const read = await tiles.evaluateAll((els) => els.map((el) => [el.querySelector('h2.ct')?.textContent ?? '', el.querySelector('b.fig')?.textContent ?? '']));
  expect(read).toEqual([
    ['Margin at risk', '—'],
    ['Payables this week', '₹0.00'],
    ['Overdue receivables', '₹0.00'],
    ['Unsigned variations', '₹0.00'],
  ]);

  await web.goto('/settings');
  await expect(web.getByRole('heading', { level: 1 })).toHaveText('Settings');
  // (Next's route announcer is an `alert` too, outside `main`)
  await expect(web.locator('main').getByRole('alert')).toHaveCount(0);

  expect((await principalsOf(id)).map((p) => p.roles)).toEqual([['admin']]);
  // Last active moved forward: from nothing to a moment after this test began
  expect(await db.value(`SELECT last_active_at >= $2::timestamptz FROM tenancy.tenant_directory WHERE tenant_id = $1`, [id, String(activeBefore['at'])])).toBe(true);
});

test('T-ADM-050 · L6: a new attempt appears first', async ({ asUser }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  // Plan deviation: its own Create, so the list is read straight after an attempt this test made.
  const org = organisation('first', 'Sthapatya Design Studio LLP', 'ishita.rao', 'sthapatya-design.example');
  const page = await openConsole(asUser);
  const form = await createThroughForm(page, org);
  await expect(form.getByRole('note')).toHaveText(createdNotice(org.slug, org.adminEmail));
  await expectEventLine(page, org.slug, 'created');
  await page.reload();
  await expectEventLine(page, org.slug, 'created');
});

test('T-ADM-032 · A slug typed in capitals is stored in lower case', async ({ asUser }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  const lower = `rg-kalpavriksha-${RUNTAG}`;
  const email = adminAddress('anand.kulkarni', 'kalpavriksha-interiors.example');
  const org: NewOrganisation = {
    slug: `Rg-Kalpavriksha-${RUNTAG}`,
    legalName: 'Kalpavriksha Interiors Private Limited',
    appOrigin: 'https://kalpavriksha-interiors.example',
    adminEmail: email,
    adminExternalId: email,
  };
  const page = await openConsole(asUser);
  const form = await createThroughForm(page, org);
  await expect(form.getByRole('note')).toHaveText(createdNotice(lower, email));
  expect(await tenantRowCount(lower)).toBe(1);
  expect(await countWhere(`SELECT count(*)::int FROM tenancy.tenants WHERE slug = $1`, [org.slug])).toBe(0);
  await page.reload();
  await expectEventLine(page, lower, 'created');
  expect(await tenantRowCount(lower)).toBe(1);
});

test('T-ADM-037 · E3: a 40-character slug is accepted', async ({ asUser }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  const slug = `rg-adm-forty-${RUNTAG}-`.padEnd(40, 'x');
  expect(slug.length).toBe(40);
  const email = adminAddress('farida.merchant', 'forty-interiors.example');
  const org: NewOrganisation = { slug, legalName: 'Chaalis Interiors Private Limited', appOrigin: 'https://forty-interiors.example', adminEmail: email, adminExternalId: email };
  const page = await openConsole(asUser);
  const form = await createThroughForm(page, org);
  await expect(form.getByRole('note')).toHaveText(createdNotice(slug, email));
  expect(Number(await db.value(`SELECT length(slug) FROM tenancy.tenants WHERE slug = $1`, [slug]))).toBe(40);
  await page.reload();
  await expectEventLine(page, slug, 'created');
});

test('T-ADM-040 · E6: the same slug created from two tabs at once', async ({ asUser }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  const slug = slugFor('twotab');
  const a = await openConsole(asUser);
  const b = await a.context().newPage();
  await b.goto('/');
  const orgA = organisation('twotab', 'Dvipatra Interiors Private Limited', 'sunil.patil', 'dvipatra-interiors.example');
  const orgB = { ...organisation('twotab', 'Dvipatra Interiors Private Limited', 'rekha.nair', 'dvipatra-interiors.example'), slug };
  const formA = provisionForm(a);
  const formB = provisionForm(b);
  const throttled = async (form: typeof formA): Promise<boolean> =>
    (await form.getByRole('alert').allInnerTexts()).some((t) => t.includes(THROTTLED));
  for (let attempt = 0; ; attempt += 1) {
    await fillOrganisation(formA, orgA);
    await fillOrganisation(formB, orgB);
    await provisionSlot();
    await Promise.all([
      formA.getByRole('button', { name: 'Create organisation' }).click(),
      formB.getByRole('button', { name: 'Create organisation' }).click(),
    ]);
    await waitAnswered(a, formA);
    await waitAnswered(b, formB);
    const [ta, tb] = [await throttled(formA), await throttled(formB)];
    if (!ta && !tb) break;
    // Both throttled: nothing was attempted (throttled attempts are not recorded), so wait and repeat.
    // One throttled: the race did not happen, and repeating would only test a duplicate slug.
    if (ta !== tb || attempt >= 5) throw new Error(`the platform throttled ${ta && tb ? 'both tabs repeatedly' : 'one tab'} (other modules' provisioning): the race was not run`);
    await new Promise((r) => setTimeout(r, 7_000));
    await a.reload();
    await b.reload();
  }

  const answers = [
    { note: await formA.getByRole('note').allInnerTexts(), alert: await formA.getByRole('alert').locator('strong.t').allInnerTexts(), email: orgA.adminEmail },
    { note: await formB.getByRole('note').allInnerTexts(), alert: await formB.getByRole('alert').locator('strong.t').allInnerTexts(), email: orgB.adminEmail },
  ];
  const winners = answers.filter((x) => x.note.length === 1);
  const losers = answers.filter((x) => x.alert.length === 1);
  expect(winners.length, 'one tab created it').toBe(1);
  expect(losers.length, 'the other was refused').toBe(1);
  expect(winners[0]?.note).toEqual([createdNotice(slug, winners[0]?.email ?? '')]);
  expect(losers[0]?.alert[0]).toMatch(REFUSAL_TITLE);

  expect(await tenantRowCount(slug)).toBe(1);
  expect((await eventsFor(slug)).map((e) => e.outcome).sort()).toEqual(['created', 'refused']);

  await a.reload();
  const heads = (await eventLines(a)).map((l) => l.head).filter((h) => h.startsWith(`${slug} — `));
  expect(heads.sort()).toEqual([`${slug} — created`, `${slug} — refused`]);
  expect(await tenantRowCount(slug)).toBe(1);
});

test('T-ADM-041 · E7: a double click on Create makes one organisation', async ({ asUser }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  const org = organisation('dbl', 'Dvigun Fitouts Private Limited', 'meera.joshi', 'dvigun-fitouts.example');
  const page = await openConsole(asUser);
  const form = provisionForm(page);
  const button = form.getByRole('button', { name: /Create organisation|Creating…/ });
  await holdPosts(page); // so the pending state can be seen
  for (let attempt = 0; ; attempt += 1) {
    await fillOrganisation(form, org);
    await provisionSlot();
    await button.dblclick();
    await expect(button).toHaveText('Creating…');
    await expect(button).toBeDisabled();
    await waitAnswered(page, form);
    const alerts = await form.getByRole('alert').allInnerTexts();
    if (!alerts.some((t) => t.includes(THROTTLED))) break;
    // throttled by other modules' provisioning: nothing was recorded, so wait and repeat
    if (attempt >= 5) throw new Error('the platform throttled the double click six times: the test did not run');
    await new Promise((r) => setTimeout(r, 7_000));
    await page.reload();
  }
  await expect(form.getByRole('note')).toHaveText(createdNotice(org.slug, org.adminEmail));
  await expect(form.getByRole('alert')).toHaveCount(0);

  expect(await tenantRowCount(org.slug)).toBe(1);
  expect(await eventsFor(org.slug)).toEqual([{ outcome: 'created', detail: '' }]);
  await page.reload();
  await expectEventLine(page, org.slug, 'created');
  expect(await tenantRowCount(org.slug)).toBe(1);
});

test('T-ADM-042 · E8: a duplicate slug wipes all five fields', { tag: ['@bug'] }, async ({ asUser, tenant }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  // Plan deviation: the duplicate is the pooled tenant's slug (always present), not T-ADM-031's.
  const org = { ...organisation('dup', 'Punaravritti Interiors Private Limited', 'vikram.sethi', 'punaravritti.example'), slug: tenant.slug };
  const page = await openConsole(asUser);
  const form = await createThroughForm(page, org);
  await expect(form.getByRole('alert').locator('strong.t')).toHaveText(REFUSAL_TITLE);
  const values = await formValues(form, ORG_FIELDS);

  await bug('CF-PTL-12', {
    symptom: async () => {
      expect(values).toEqual({ slug: '', legalName: '', appOrigin: '', adminEmail: '', adminExternalId: '' });
    },
    fixed: async () => {
      expect(values).toEqual({ ...org });
    },
  });
});

test('T-ADM-043 · A duplicate slug and a reused administrator get the same refusal', async ({ asUser, tenant }) => {
  test.setTimeout(200_000); // two attempts, each may wait out other modules' provisioning (up to 90 s)
  // Plan deviation: (a) reuses the pooled tenant's slug (always present), not T-ADM-031's.
  const refusedBefore = (await eventsFor(tenant.slug)).filter((e) => e.outcome === 'refused').length;
  const page = await openConsole(asUser);

  const a = { ...organisation('dupname', 'Anya Naam Interiors Private Limited', 'nikhil.bhatt', 'anya-naam.example'), slug: tenant.slug };
  const formA = await createThroughForm(page, a);
  const titleA = await formA.getByRole('alert').locator('strong.t').innerText();

  await page.reload();
  const b: NewOrganisation = {
    slug: slugFor('reuse'),
    legalName: 'Punarupayog Interiors Private Limited',
    appOrigin: 'https://punarupayog.example',
    adminEmail: SHALINI,
    adminExternalId: SHALINI,
  };
  const formB = await createThroughForm(page, b);
  const titleB = await formB.getByRole('alert').locator('strong.t').innerText();

  expect(titleA).toMatch(REFUSAL_TITLE);
  expect(titleB).toMatch(REFUSAL_TITLE);
  const withoutId = (t: string): string => t.replace(/request [0-9a-f-]{36}/, 'request …');
  expect(withoutId(titleB)).toBe(withoutId(titleA));

  expect(await tenantRowCount(tenant.slug)).toBe(1);
  expect(await tenantRowCount(b.slug)).toBe(0);
  expect((await eventsFor(tenant.slug)).filter((e) => e.outcome === 'refused').length).toBe(refusedBefore + 1);
  expect(await eventsFor(b.slug)).toEqual([{ outcome: 'refused', detail: REFUSED_DETAIL }]);

  await page.reload();
  // each line at the index of THIS test's attempt (the newest event for its slug), not any older one
  await expectEventLine(page, b.slug, 'refused');
  await expectEventLine(page, tenant.slug, 'refused');
  expect(await tenantRowCount(b.slug)).toBe(0);
});

test('T-ADM-044 · A refused attempt is missing from the events list until a reload', { tag: ['@bug'] }, async ({ asUser, tenant }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  const org = { ...organisation('stale', 'Purana Suchi Interiors Private Limited', 'arjun.kapoor', 'purana-suchi.example'), slug: tenant.slug };
  const refusedBefore = (await eventsFor(tenant.slug)).filter((e) => e.outcome === 'refused').length;
  const page = await openConsole(asUser);
  let linesBefore = await eventLines(page);
  // read again after any throttle reload, so "before" is always the page this attempt was made from
  const form = await createThroughForm(page, org, async () => {
    linesBefore = await eventLines(page);
  });
  await expect(form.getByRole('alert').locator('strong.t')).toHaveText(REFUSAL_TITLE);
  // the attempt is on record at once
  expect((await eventsFor(tenant.slug)).filter((e) => e.outcome === 'refused').length).toBe(refusedBefore + 1);
  const linesAfter = await eventLines(page);

  await bug('CF-PTL-11', {
    symptom: async () => {
      expect(linesAfter).toEqual(linesBefore);
      await page.reload();
      // the line at the index of THIS attempt (the newest event for the slug)
      await expectEventLine(page, tenant.slug, 'refused');
    },
    fixed: async () => {
      expect(linesAfter[await eventsNewerThan(tenant.slug)]?.head).toBe(`${tenant.slug} — refused`);
    },
  });
});

test('T-ADM-045 · An administrator is minted for an address nobody verified', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(150_000); // provisionSlot may wait out other modules' provisioning (up to 90 s)
  const email = adminAddress('director', 'kalpa-fitouts.example');
  const stranger = adminAddress('someone.else', 'elsewhere.example');
  const org: NewOrganisation = {
    slug: slugFor('unverified'),
    legalName: 'Kalpa Fitouts Private Limited',
    appOrigin: 'https://kalpa-fitouts.example',
    adminEmail: email,
    adminExternalId: stranger,
  };
  const page = await openConsole(asUser);
  const form = await createThroughForm(page, org);
  const notice = await form.getByRole('note').allInnerTexts();
  const id = (await tenantBySlug(org.slug))?.id ?? '';
  const principals = await principalsOf(id);
  const entitlements = await api(stranger).get('/api/v1/identity/me/entitlements');
  await page.reload();
  await expectEventLine(page, org.slug, 'created');
  const web = await asUser(stranger, 'web');
  await web.goto('/');

  await bug('RPT-C-10', {
    symptom: async () => {
      expect(notice).toEqual([createdNotice(org.slug, email)]);
      expect(principals).toEqual([{ external_id: stranger, email, roles: ['admin'], disabled_at: null }]);
      expect(entitlements.status).toBe(200);
      await expect(web.getByRole('heading', { level: 1 })).toHaveText(/^Good (morning|afternoon|evening)$/);
      // the web app opens as the administrator (the bar names the role by its key)
      await expect(web.locator('button.me')).toHaveAttribute('aria-label', `Account menu for ${email}, admin`);
    },
    fixed: async () => {
      expect(principals.filter((p) => p.roles.includes('admin') && p.disabled_at === null)).toEqual([]);
      expect(entitlements.status).toBe(403);
      await expect(web.getByRole('heading', { level: 1 })).not.toHaveText(/^Good (morning|afternoon|evening)$/);
    },
  });
});

test('T-ADM-063 · Flow: provision → the table and events agree → set a plan → export', async ({ asUser }) => {
  test.setTimeout(240_000); // provisionSlot (up to 90 s) plus the worker's export job (up to 90 s)
  const org = organisation('flow', 'Kalpataru Fitouts Private Limited', 'devika.iyer', 'kalpataru-fitouts.example');
  const page = await openConsole(asUser);
  const form = await createThroughForm(page, org);
  await expect(form.getByRole('note')).toHaveText(createdNotice(org.slug, org.adminEmail));
  const id = (await tenantBySlug(org.slug))?.id ?? '';
  expect(id).not.toBe('');

  await page.reload();
  const cells = await rowCells(await findOrgRow(page, org.slug));
  expect([cells.tally, cells.lastActive]).toEqual(['Never connected', 'Not yet']);
  await page.goto('/');
  await expectEventLine(page, org.slug, 'created');

  const plan = await openPlanFor(page, id);
  await field(plan, 'tenantId').selectOption(id);
  await field(plan, 'plan').fill('Pilot');
  await plan.getByRole('button', { name: 'Save plan' }).click();
  await expect(plan.getByRole('note')).toHaveText('Plan set to Pilot.');
  await expect(orgRow(page, org.slug).locator('td[data-p="2"]')).toHaveText('Pilot');
  await page.reload();
  // after a reload the row is found by paging: other workers' new organisations push page 1's rows on (T-ADM-024)
  await expect((await findOrgRow(page, org.slug)).locator('td[data-p="2"]')).toHaveText('Pilot');
  expect(await planOf(id)).toBe('Pilot');

  const requested = await requestExport(id);
  const done = await waitExported(id, requested.export.id);
  expect(done.export.state).toBe('exported');
  const url = done.download?.url ?? '';
  const file = await download(url);
  expect(file.status).toBe(200);
  expect(sha256(file.bytes)).toBe(done.export.checksum);
  const entries = readZip(file.bytes);
  const foreign: string[] = [];
  for (const e of entries.filter((x) => x.name.endsWith('.json') && x.name !== 'manifest.json')) {
    const rows = JSON.parse(e.data.toString('utf8')) as Array<Record<string, unknown>>;
    for (const r of rows) {
      if ('tenant_id' in r && r['tenant_id'] !== id) foreign.push(`${e.name}: ${String(r['tenant_id'])}`);
    }
  }
  expect(foreign).toEqual([]);
  const tenants = JSON.parse(entries.find((e) => e.name === 'tenancy.tenants.json')?.data.toString('utf8') ?? '[]') as Array<{ id: string; slug: string }>;
  expect(tenants.map((t) => [t.id, t.slug])).toEqual([[id, org.slug]]);
});

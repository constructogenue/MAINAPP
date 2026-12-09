import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { elementHydrated, formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import { expectOwnBucket } from '../security/_helpers-b';
import {
  STAGE_LABEL,
  STANDARD_TYPED,
  column,
  cards,
  editForm,
  fillLead,
  headerPill,
  leadNamed,
  notice,
  openNewLead,
  pageSub,
  rowOf,
  rupees,
  section,
  stat,
  trackActions,
  type Stage,
} from '../crm/_helpers-a';
import { forms, handovers, openHandover, projectsCoded, refusal, submitForm, leadRow } from '../crm/_helpers-b';
import { card, cellOf, crumbs, listRow, search, stageButtons, sub, tab } from '../projects/_helpers';
import { PROVISION, addTeamMember, as as apiOf, bugJoint, istToday, journeyTenant, open, principalId, testAddress, userOf } from './_helpers';
import { unlinkedClientLogin } from './_helpers-j1';

/**
 * T-JRN-001…014: journey J1, a lead becomes a project (`angles/01-journeys.md`).
 *
 * One serial block in one tenant of its own (`journeyTenant('lead', …)`), as the plan says; the tenant and the roles are
 * described in `_helpers.ts`. A later row assumes the rows before it passed or reproduced their symptom, and takes the
 * lead and the project from the module variables the earlier rows set.
 *
 * **Plan deviations.**
 * - The plan's `companySetup()` is not run: no step of J1 reads the company registration.
 * - T-JRN-005 / 006 / 007 follow the plan's "Journeys and upstream bugs": 005 hands over from Won; while CF-CRM-03 is open
 *   that is refused and leaves TAR-01, and 007 is the workaround (TAR-02). A fix can take two shapes (the button is not
 *   offered for a Won lead, or the hand-over of a Won lead succeeds); the plan names only the second ("handed over").
 *   Both are accepted in 005's fixed branch, and `projectCode` is whatever the lead became. 005 fills the drawer with
 *   everything 007 fills (`handOver`), and checks the `lead_handovers` row when it converts, so 008, 009, 011 and 014 hold
 *   on either path. Once the lead is converted in 005, 006 cannot open the drawer on it: J-15's fixed branch (a prefilled
 *   Contract value) is then unobserved.
 * - T-JRN-013: the plan has the manager open the Overview's Team card. A manager who is not on the team gets "The team did
 *   not load." there (the team read answers 404, `services/host/src/api/team.ts:59`; N-04), so the manager's own view is asserted
 *   and the "Add a member" step (the card's link to the Team page) is taken as the administrator, who sees it
 *   (T-PROJ-069).
 */

test.describe.serial('J1 · a lead becomes a project', () => {
  let tenant: Tenant;
  let leadId = '';
  /** The lead's client name: the plan's standard data, unique to this tenant. */
  const CLIENT = 'Tarangini Biotech Private Limited';
  /** The code the lead became a project under: TAR-02 (the workaround), or TAR-01 when the hand-over of a Won lead worked. */
  let projectCode = 'TAR-02';
  let projectId = '';
  const NAME = 'Tarangini R&D centre, Whitefield';
  const NOTE = 'Client wants handover before Diwali.';
  const HANDED_OVER = 'Handed over. The project exists, this opportunity is marked won against it, and what was confirmed is recorded.';
  /** Set by T-JRN-005: the hand-over of the Won lead was accepted (a fix of CF-CRM-03), so there is no orphan. */
  let convertedIn005 = false;
  let openBefore = -1;

  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    tenant = await journeyTenant('lead', ['admin', 'sales', 'director', 'manager']);
  });

  async function salesOnLead(asUser: (c: string) => Promise<Page>): Promise<Page> {
    const page = await asUser(userOf(tenant, 'sales'));
    await open(page, `/crm/${leadId}`);
    return page;
  }

  async function saveStage(page: Page, stage: Stage): Promise<void> {
    const form = editForm(page);
    await formHydrated(form.locator('[name="clientName"]'));
    await form.locator('[name="stage"]').selectOption(stage);
    await form.getByRole('button', { name: 'Save lead' }).click();
    await expect(notice(form)).toHaveText('Saved.');
  }

  /** The Edit lead stage select just after a save, and after a reload (CF-CRM-01: it keeps the option it was mounted with). */
  async function stageSaved(page: Page, from: Stage, to: Stage): Promise<void> {
    const selectAfterSave = await editForm(page).locator('[name="stage"]').inputValue();
    await expect(headerPill(page)).toHaveText(STAGE_LABEL[to]);
    await expectNotThrottled(page);
    await bug('CF-CRM-01', {
      symptom: async () => {
        expect(selectAfterSave).toBe(from);
      },
      fixed: async () => {
        expect(selectAfterSave).toBe(to);
      },
    });
    await page.reload();
    await expect(headerPill(page)).toHaveText(STAGE_LABEL[to]);
    await expect(editForm(page).locator('[name="stage"]')).toHaveValue(to);
  }

  async function weighted(page: Page): Promise<string> {
    await open(page, '/crm');
    return (await stat(page, 'Pipeline, weighted by stage').locator('.v').textContent()) ?? '';
  }

  /** The drawer, filled the way T-JRN-007 fills it (code, name, value, both confirmations, the LOI and the note), and pressed once. */
  async function handOver(page: Page, code: string): Promise<void> {
    const drawer = await openHandover(page);
    await drawer.locator('[name="code"]').fill(code);
    await drawer.locator('[name="name"]').fill(NAME);
    await drawer.locator('[name="originalValue"]').fill('45,00,000');
    await drawer.locator('[name="scopeConfirmed"]').check();
    await drawer.locator('[name="commercialsConfirmed"]').check();
    await drawer.locator('[name="loiReceived"]').check();
    await drawer.locator('[name="loiDate"]').fill('2026-09-25');
    await drawer.locator('[name="notes"]').fill(NOTE);
    // the answer of the server action itself (the header can prove nothing when the lead is Won already)
    const posts = trackActions(page);
    await submitForm(forms.handover(page));
    expect(await posts.settled()).toBe(1);
  }

  /** What a hand-over leaves: the one `lead_handovers` row, with everything the drawer was given. */
  async function expectHandoverRow(forProject: string): Promise<void> {
    expect(await handovers(leadId)).toEqual([
      {
        project_id: forProject,
        scope_confirmed: true,
        commercials_confirmed: true,
        loi_received: true,
        loi_date: '2026-09-25',
        notes: NOTE,
        handed_by: await principalId(tenant, userOf(tenant, 'sales')),
      },
    ]);
  }

  /** The success sentence, where the person who pressed the button would read it (the drawer unmounts with the conversion). */
  async function expectHandedOverMessage(page: Page): Promise<void> {
    await bug('CF-RG-23', {
      symptom: async () => {
        await expect(page.getByText(HANDED_OVER, { exact: true })).toHaveCount(0);
      },
      fixed: async () => {
        await expect(page.getByText(HANDED_OVER, { exact: true })).toHaveCount(1);
      },
    });
  }

  test('T-JRN-001 · J1.1 Sales records a lead', async ({ asUser }) => {
    // the ONE per-test-bucket probe of this module
    await expectOwnBucket(testAddress());
    const page = await asUser(userOf(tenant, 'sales'));
    await open(page, '/crm');
    const d = await openNewLead(page);
    await fillLead(d, { clientName: CLIENT, ...STANDARD_TYPED });
    await d.getByRole('button', { name: 'Add to pipeline' }).click();
    await expect(notice(d)).toHaveText(`${CLIENT} added to the pipeline.`);
    await d.getByRole('button', { name: 'Close' }).click();
    await expect(rowOf(page, CLIENT)).toHaveCount(1);
    await expect(rowOf(page, CLIENT).locator('.pill')).toHaveText('New');
    await page.reload();
    await expect(rowOf(page, CLIENT)).toHaveCount(1);
    await expect(rowOf(page, CLIENT).locator('.pill')).toHaveText('New');
    const lead = await leadNamed(tenant, CLIENT);
    leadId = lead.id;
    expect(lead).toMatchObject({ stage: 'lead', estimated_value: '450000000', probability_pct: 30, version: 1 });
    await expectNotThrottled(page);
  });

  test('T-JRN-002 · J1.2 Hand-off: the typed contact is not on the lead\'s Contacts', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await salesOnLead(asUser);
    const contacts = section(page, 'Contacts');
    const contactRows = Number(await db.value(`SELECT count(*)::int FROM projects.lead_contacts WHERE tenant_id = $1 AND lead_id = $2`, [tenant.id, leadId]));
    await expectNotThrottled(page);
    await bug('J-03', {
      symptom: async () => {
        await expect(contacts.locator('h2.ct .sub')).toHaveText('0 people');
        await expect(contacts.locator('.empty .es-h')).toHaveText('Nobody recorded');
        expect(contactRows).toBe(0);
      },
      fixed: async () => {
        const row = contacts.locator('table tbody tr').filter({ hasText: 'Meera Joshi' });
        await expect(row).toHaveCount(1);
        expect(contactRows).toBe(1);
      },
    });
  });

  test('T-JRN-003 · J1.3 Qualify; the director sees it move on the board', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await salesOnLead(asUser);
    await saveStage(page, 'qualified');
    await stageSaved(page, 'lead', 'qualified');
    expect(await leadRow(leadId)).toMatchObject({ stage: 'qualified', version: 2 });

    const director = await asUser(userOf(tenant, 'director'));
    await open(director, '/crm/board');
    for (const reloaded of [false, true]) {
      if (reloaded) await director.reload();
      const qualified = column(director, 'Qualified');
      await expect(cards(qualified)).toHaveCount(1);
      await expect(cards(qualified).locator('b')).toHaveText(CLIENT);
      await expect(qualified.locator('.kh > span.num')).toHaveText(rupees('450000000'));
      await expect(cards(column(director, 'New'))).toHaveCount(0);
    }
    await expectNotThrottled(director);
  });

  test('T-JRN-004 · J1.4 Proposal sent, then Negotiating (reload between)', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await salesOnLead(asUser);
    await saveStage(page, 'proposal_shared');
    await stageSaved(page, 'qualified', 'proposal_shared');
    expect(await leadRow(leadId)).toMatchObject({ stage: 'proposal_shared', version: 3 });
    // 40 % of ₹45,00,000 (the weighting is the stage's, not the lead's own 30 %)
    expect(await weighted(page)).toBe('₹18,00,000.00');

    await open(page, `/crm/${leadId}`);
    await saveStage(page, 'negotiation');
    await stageSaved(page, 'proposal_shared', 'negotiation');
    expect(await leadRow(leadId)).toMatchObject({ stage: 'negotiation', version: 4 });
    // 70 % of ₹45,00,000
    expect(await weighted(page)).toBe('₹31,50,000.00');

    const director = await asUser(userOf(tenant, 'director'));
    await open(director, '/crm?stage=negotiation');
    for (const reloaded of [false, true]) {
      if (reloaded) await director.reload();
      await expect(rowOf(director, CLIENT)).toHaveCount(1);
      await expect(rowOf(director, CLIENT).locator('.pill')).toHaveText('Negotiating');
    }
    await expectNotThrottled(director);
  });

  test('T-JRN-005 · J1.5 The natural order, "mark it Won, then hand it over", is refused and leaves an orphan', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await salesOnLead(asUser);
    // the pipeline's open count before the lead is Won: T-JRN-011 expects one fewer once it is handed over
    openBefore = (await apiOf(tenant, 'sales').get<{ totals: { openCount: number } }>('/api/v1/projects/leads?limit=50')).body.totals.openCount;
    expect(openBefore).toBe(1);
    if (!isOpen('RPT-D-23')) {
      // Won is the handover's (RPT-D-23): the form does not offer it, so "mark it Won" is not a step there is, and the lead
      // offers its handover instead, which T-JRN-007 takes. Nothing is refused and nothing is left behind.
      await expect(editForm(page).locator('[name="stage"] option[value="won"]')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Hand over to delivery' })).toHaveCount(1);
      await expectNotThrottled(page);
      expect(await leadRow(leadId)).toMatchObject({ stage: 'negotiation', version: 4, converted_project_id: null });
      expect(await projectsCoded(tenant, 'TAR-01')).toEqual([]);
      return;
    }
    await saveStage(page, 'won');
    await stageSaved(page, 'negotiation', 'won');
    expect(await leadRow(leadId)).toMatchObject({ stage: 'won', version: 5 });

    const offered = await page.getByRole('button', { name: 'Hand over to delivery' }).count();
    let form = forms.handover(page);
    if (offered === 1) {
      await handOver(page, 'TAR-01');
      form = forms.handover(page);
    }
    await expectNotThrottled(page);
    const row = await leadRow(leadId);
    const converted = row['converted_project_id'];
    const orphans = await projectsCoded(tenant, 'TAR-01');
    // what every fix shares (rule 24): a refused hand-over leaves no project row, and an accepted one leaves exactly the lead's
    const noOrphan = async (): Promise<void> => {
      if (converted === null) expect(orphans).toEqual([]);
      else {
        expect(orphans.map((p) => p['id'])).toEqual([converted]);
        // an accepted hand-over leaves what the drawer was given, on the project and in the hand-over record
        expect(orphans.map((p) => p['original_value'])).toEqual(['450000000']);
        await expectHandoverRow(String(converted));
      }
    };
    await bugJoint(['CF-CRM-03', 'RPT-D-2'], {
      today: async () => {
        expect(offered).toBe(1);
        await expect(refusal(form).locator('strong.t')).toHaveText(/^a lead at stage won cannot be converted \(CONFLICT, request [^)]+\)$/);
        await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
        // the orphan: the project the refused hand-over INSERTed, in state Won, with the lead still unconverted
        expect(orphans.map((p) => p['state'])).toEqual(['won']);
        expect(converted).toBeNull();
      },
      shared: noOrphan,
      // both fixed: no orphan, and either the control is not offered for a Won lead or the hand-over of it succeeded
      fixed: async () => {
        await noOrphan();
        expect(offered === 0 || converted !== null).toBe(true);
      },
    });
    convertedIn005 = converted !== null;
    if (convertedIn005) {
      projectCode = 'TAR-01';
      projectId = String(converted);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expectHandedOverMessage(page);
    }
  });

  test('T-JRN-006 · J1.6 Hand-off: the lead\'s value does not carry into the handover', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await salesOnLead(asUser);
    if (convertedIn005) {
      // Not observable: the lead was converted in T-JRN-005 (a fix of CF-CRM-03), so no drawer is offered on it and J-15's
      // prefilled Contract value cannot be read on this lead.
      await expect(page.getByRole('button', { name: 'Hand over to delivery' })).toHaveCount(0);
      return;
    }
    if (isOpen('RPT-D-23')) {
      // marked Won in T-JRN-005: back to Negotiating, from where it can be handed over
      await saveStage(page, 'negotiation');
      await stageSaved(page, 'won', 'negotiation');
      expect(await leadRow(leadId)).toMatchObject({ stage: 'negotiation', version: 6 });
    } else {
      // Won is the handover's (RPT-D-23): the lead never left Negotiating, so there is no move back
      expect(await leadRow(leadId)).toMatchObject({ stage: 'negotiation', version: 4 });
    }
    const drawer = await openHandover(page);
    await expectNotThrottled(page);
    await bug('J-15', {
      symptom: async () => {
        await expect(drawer.locator('[name="originalValue"]')).toHaveValue('');
      },
      fixed: async () => {
        await expect(drawer.locator('[name="originalValue"]')).toHaveValue('45,00,000.00');
      },
    });
    await drawer.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('T-JRN-007 · J1.7 Workaround: hand over from Negotiating', async ({ asUser }) => {
    const page = await salesOnLead(asUser);
    if (!convertedIn005) {
      // `openBefore` was read in T-JRN-005 with the lead in Negotiating; T-JRN-006 put it back there
      expect(openBefore).toBe(1);
      await handOver(page, projectCode);
      // the answer has landed: the re-rendered header reads Won
      await expect(headerPill(page)).toHaveText('Won');
      await expectNotThrottled(page);
      await expectHandedOverMessage(page);
    }
    const projects = await projectsCoded(tenant, projectCode);
    expect(projects).toHaveLength(1);
    const project = projects[0] ?? {};
    projectId = String(project['id']);
    expect(project['state']).toBe('won');
    expect(project['original_value']).toBe('450000000');
    expect(await leadRow(leadId)).toMatchObject({ stage: 'won', converted_project_id: projectId });
    await expectHandoverRow(projectId);
    await page.reload();
    await expect(headerPill(page)).toHaveText('Won');
    await expect(page.getByRole('button', { name: 'Hand over to delivery' })).toHaveCount(0);
  });

  test('T-JRN-008 · J1.8 Hand-off: the project manager finds the project', async ({ asUser }) => {
    // sales handed it over and the project manager reaches only the projects whose team it is on (ADR-0018): the
    // administrator puts the manager on this one, through the Team route
    await addTeamMember(tenant, projectId, userOf(tenant, 'manager'), 'Project manager');
    const page = await asUser(userOf(tenant, 'manager'));
    await open(page, '/projects');
    await tab(page, 'Won').click();
    await expect(page).toHaveURL(/state=won/);
    await search(page, projectCode);
    await expect(listRow(page, projectCode)).toHaveCount(1);
    await expect((await cellOf(page, projectCode, 'Project')).first()).toContainText(NAME);
    await page.getByRole('link', { name: projectCode, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${projectId}$`));
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      await expect(crumbs(page)).toHaveText([projectCode]);
      await expect(page.locator('main header.pgh h1.pt')).toHaveText('Overview');
      await expect(sub(page)).toHaveText(`${NAME} — what on it needs you, then the rest. Not started on site.`);
      await expect(stageButtons(page)).toHaveText(['Start on site', 'Mark lost']);
      const tile = card(page, 'Ordered and billed');
      await expect(tile.locator('p.meaning')).toHaveText(`ordered · 0% billed to ${CLIENT}`);
      await expect(tile).toContainText('Contract₹45,00,000.00');
    }
    const got = (await apiOf(tenant, 'manager').get<{ clientName: string }>(`/api/v1/projects/${projectId}`)).body;
    expect(got.clientName).toBe(CLIENT);
    await expectNotThrottled(page);
  });

  test('T-JRN-009 · J1.9 Hand-off: what sales confirmed is shown nowhere to delivery', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await asUser(userOf(tenant, 'manager'));
    await open(page, `/projects/${projectId}`);
    const hrefs = await page.locator('nav.side-nav[aria-label="Main"] a:not(.nav-plus)').evaluateAll((els) => els.map((e) => e.getAttribute('href') ?? ''));
    const tabs = [...new Set(hrefs.filter((h) => h === `/projects/${projectId}` || h.startsWith(`/projects/${projectId}/`)))];
    const holders: string[] = [];
    for (const href of tabs) {
      await page.goto(href);
      // the tab rendered (its heading) before "the note is not on it" can mean anything. The Team tab is the one known
      // exception, while N-04 is open: a manager who is not on the team gets its refusal, "no such project", not the heading
      const heading = page.locator('main header.pgh h1.pt');
      if (href.endsWith('/team') && isOpen('N-04')) await expect(heading.or(page.locator('main [role="alert"]').filter({ hasText: /no such project/i })), href).toBeVisible();
      else await expect(heading, href).toBeVisible();
      if ((await page.getByText(NOTE).count()) > 0) holders.push(href);
    }
    // the menu was read: the tabs the plan names are among those visited (a tab is a nav entry the manager's role is entitled to)
    expect(tabs).toEqual(
      expect.arrayContaining(['', '/brief', '/design', '/boq', '/commercials', '/team', '/handover'].map((tail) => `/projects/${projectId}${tail}`)),
    );
    const row = await handovers(leadId);
    await expectNotThrottled(page);
    await bug('J-02', {
      symptom: async () => {
        expect(holders).toEqual([]);
        expect(row).toHaveLength(1);
      },
      fixed: async () => {
        // the note is on the project's Overview, in its "From sales" card, with what sales confirmed and the letter of intent
        expect(holders).toContain(`/projects/${projectId}`);
        await open(page, `/projects/${projectId}`);
        const fromSales = card(page, 'From sales');
        await expect(fromSales).toHaveCount(1);
        const facts = fromSales.locator('dl.kv');
        await expect(facts.locator('dt')).toHaveText(['Handed over', 'Scope', 'Commercials', 'Letter of intent']);
        await expect(facts.locator('dd').nth(1)).toHaveText('Confirmed');
        await expect(facts.locator('dd').nth(2)).toHaveText('Confirmed');
        await expect(facts.locator('dd').nth(3)).toHaveText('Received, dated 2026-09-25');
        await expect(fromSales.locator('p')).toHaveText(NOTE);
      },
    });
  });

  test('T-JRN-010 · J1.10 Hand-off back: the converted lead does not point to its project', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await salesOnLead(asUser);
    await expect(headerPill(page)).toHaveText('Won');
    await expectNotThrottled(page);
    await bug('J-01', {
      symptom: async () => {
        await expect(page.locator('main').getByText(`Handed over as ${projectCode}`)).toHaveCount(0);
        await expect(page.locator(`main a[href="/projects/${projectId}"]`)).toHaveCount(0);
        await expect(page.locator('main header.pgh a')).toHaveText(['Sales', 'Leads']);
        await open(page, '/crm?stage=won');
        await expect(rowOf(page, CLIENT)).toHaveCount(1);
        await expect(rowOf(page, CLIENT).locator('.pill')).toHaveText('Won');
        await expect(rowOf(page, CLIENT).locator(`a[href="/projects/${projectId}"]`)).toHaveCount(0);
      },
      fixed: async () => {
        await expect(page.locator('main').getByText(`Handed over as ${projectCode}`)).toBeVisible();
        await expect(page.locator('main').getByRole('link', { name: new RegExp(projectCode) })).toHaveAttribute('href', `/projects/${projectId}`);
      },
    });
  });

  test('T-JRN-011 · J1.11 The pipeline counts the win', async ({ asUser }) => {
    const sales = apiOf(tenant, 'sales');
    const totals = (
      await sales.get<{ totals: { openCount: number; wonThisQuarter: { count: number; value: string } } }>('/api/v1/projects/leads?limit=50')
    ).body.totals;
    // one fewer open than before the hand-over, and the lead is counted among this quarter's wins at its value
    expect(totals.openCount).toBe(openBefore - 1);
    // The win counts for the quarter it was closed in, in India's calendar (`closed_on` against the quarter of India's today):
    // whatever day the run falls on, the lead is counted exactly when its close day is in the current quarter, so a run that
    // crosses an IST quarter boundary between the hand-over and this step still holds
    const today = await istToday();
    const quarterStart = `${today.slice(0, 4)}-${['01', '04', '07', '10'][Math.floor((Number(today.slice(5, 7)) - 1) / 3)] ?? ''}-01`;
    const closedOn = String((await leadRow(leadId))['closed_on']);
    const counted = closedOn >= quarterStart;
    expect(totals.wonThisQuarter).toMatchObject(counted ? { count: 1, value: '450000000' } : { count: 0, value: '0' });
    const page = await asUser(userOf(tenant, 'director'));
    await open(page, '/crm');
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      await expect(pageSub(page)).toHaveText(`₹0.00 in the pipeline · 0 open · ${counted ? '1' : '0'} won this quarter`);
      await expect(stat(page, 'Won this quarter').locator('.v')).toHaveText(counted ? '₹45,00,000.00' : '₹0.00');
    }
    await expectNotThrottled(page);
  });

  test('T-JRN-012 · J1.12 The PM starts on site', async ({ asUser }) => {
    const page = await asUser(userOf(tenant, 'manager'));
    await open(page, `/projects/${projectId}`);
    // a stage move's form carries no idempotency key (`ActionButton`): React owning the button is what says it can be pressed
    await elementHydrated(stageButtons(page).first());
    await stageButtons(page).filter({ hasText: 'Start on site' }).click();
    await expect(stageButtons(page)).toHaveText(['Mark handed over', 'Close project']);
    const row = await db.one(
      `SELECT state, started_on::text AS started_on, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc,
              to_char(updated_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist
         FROM projects.projects WHERE id = $1`,
      [projectId],
    );
    expect(row['state']).toBe('in_progress');
    // the Overview prints the server's stamp as it is
    await expect(sub(page)).toContainText(`On site since ${String(row['started_on'])}.`);
    await page.reload();
    await expect(sub(page)).toContainText(`On site since ${String(row['started_on'])}.`);
    await expectNotThrottled(page);
    // CF-RG-20: the route stamps the database's UTC day; the plan's "today IST" is the fix. The symptom and the fix differ only
    // between 18:30 and 24:00 UTC (00:00 to 05:30 IST), when the UTC day is the IST day before: at any other hour both read
    // the same day, so a run then cannot tell the open state from the fixed one.
    await bug('CF-RG-20', {
      symptom: async () => {
        expect(row['started_on']).toBe(row['utc']);
      },
      fixed: async () => {
        expect(row['started_on']).toBe(row['ist']);
        expect(row['started_on']).toBe(await istToday());
      },
    });
    await open(page, '/projects?state=in_progress');
    await expect(listRow(page, projectCode)).toHaveCount(1);
    await open(page, '/projects?state=won');
    await expect(listRow(page, projectCode)).toHaveCount(0);
  });

  test('T-JRN-013 · J1.13 The PM cannot add the team or the client\'s login', { tag: ['@bug'] }, async ({ asUser }) => {
    const manager = await asUser(userOf(tenant, 'manager'));
    await open(manager, `/projects/${projectId}`);
    const team = card(manager, 'Team');
    // the Overview rendered before the Team card's presence is read; the card's words are N-04's Actual and are read below
    await expect(manager.locator('main header.pgh h1.pt')).toHaveText('Overview');
    await expectNotThrottled(manager);
    const managerSees = (await team.count()) === 1 ? ((await team.textContent()) ?? '') : '';
    // the administrator's Team page, which holds the manager since the hand-off (J1.8)
    const admin = await asUser(userOf(tenant, 'admin'));
    await open(admin, `/projects/${projectId}/team`);
    await expect(admin.locator('main header.pgh h1.pt')).toHaveText('Team');
    await expectNotThrottled(admin);
    // "The team did not load" is N-04's Actual (the team read answers 404 to a manager who is not on the team)
    await bug('N-04', {
      symptom: async () => {
        expect(managerSees).toContain('The team did not load');
      },
      fixed: async () => {
        expect(managerSees).not.toContain('The team did not load');
      },
    });
    await bug('CF-PRJ-14', {
      symptom: async () => {
        await expect(admin.locator('main form')).toHaveCount(0);
        await expect(admin.locator('main').getByRole('button')).toHaveCount(0);
        await expect(admin.locator('main .empty a')).toHaveCount(0);
      },
      fixed: async () => {
        const addMember = /^Add a (member|person)$/;
        await expect(admin.locator('main').getByRole('button', { name: addMember }).or(admin.locator('main').getByRole('link', { name: addMember }))).toHaveCount(1);
      },
    });
  });

  test('T-JRN-014 · J1.14 Workaround: the admin adds the team and gives the client access', async ({ asUser }) => {
    const managerEmail = userOf(tenant, 'manager');
    await addTeamMember(tenant, projectId, managerEmail, 'Project manager');
    const members = await db.many(`SELECT designation FROM projects.project_members WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, projectId]);
    expect(members).toEqual([{ designation: 'Project manager' }]);

    const login = await unlinkedClientLogin(tenant, 'Tarangini');
    const admin = await asUser(userOf(tenant, 'admin'));
    await open(admin, '/settings/client-access');
    const row = admin.locator('table.tbl tbody tr').filter({ has: admin.locator('td', { hasText: login.email }) });
    await expect(row).toHaveCount(1);
    const grant = row.locator('form:has(> .actions)');
    await formHydrated(grant.locator('[name="projectId"]'));
    await grant.locator('[name="projectId"]').selectOption({ label: NAME });
    await grant.getByRole('button', { name: 'Give access' }).click();
    await expect(row.locator('td[data-label="Can see"]')).toContainText(NAME);
    const links = await db.many(`SELECT subject_kind, subject_id::text AS subject_id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, login.principalId]);
    expect(links).toEqual([{ subject_kind: 'client', subject_id: projectId }]);
    await admin.reload();
    await expect(row.locator('td[data-label="Can see"]')).toContainText(NAME);

    // the Overview's Team card: the manager, and the client who signs for the project
    const manager = await asUser(managerEmail);
    await open(manager, `/projects/${projectId}`);
    const rows = card(manager, 'Team').locator('ul.who-list > li');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).locator('b')).toHaveText(managerEmail);
    await expect(rows.nth(0).locator('small')).toHaveText('Project manager');
    await expect(rows.nth(1).locator('b')).toHaveText(login.email);
    await expect(rows.nth(1).locator('small')).toHaveText(`signs for ${CLIENT}`);

    // the client signs in on the client portal and finds the project
    const client = await asUser(login.email, 'client-portal');
    await client.goto('/');
    // by role: the route's loading fallback leaves a second, hidden `h1.pt` reading the same in the DOM (full run of 2026-11-04)
    await expect(client.getByRole('heading', { level: 1, name: 'Your projects', exact: true })).toBeVisible();
    await expect(client.locator('ul.list li')).toHaveCount(1);
    await expect(client.locator('ul.list li b')).toHaveText(NAME);
    await client.reload();
    await expect(client.locator('ul.list li b')).toHaveText(NAME);
    await expectNotThrottled(client);
  });
});

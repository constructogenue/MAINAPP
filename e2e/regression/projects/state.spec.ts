import type { Dialog, Page, Request } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { rerouteActionsToDead } from '../support/dead-api';
import { elementHydrated, formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import {
  FINAL_HINT,
  banner,
  field,
  holdActions,
  open,
  project,
  projectRow,
  refusal,
  stageButton,
  stageButtons,
  stageForm,
  sub,
  userOf,
  type ProjectWire,
} from './_helpers';

/**
 * The Overview's stage moves (`stage-form.tsx`, `actions.ts` moveProject) and
 * the handover gate between them and Close › Handover.
 *
 * Pooled tenant: every row moves only a project it created.
 *
 * The dates the moves stamp: CF-RG-20. The route stamps `CURRENT_DATE` on a
 * database whose clock is UTC (`services/projects/src/api/routes.ts:524-525`),
 * so the stamp is the UTC day of the move, which between 18:30 and 24:00 UTC
 * (00:00–05:30 IST) is yesterday in India. `stampedDay` compares the stamp
 * with both days of the move's own instant (the row's `updated_at`).
 * Accepted limit (as T-ADM-016): the stamp is the server's own clock, which a
 * test cannot move and `sqlFixture` cannot plant without bypassing the route
 * under test, so outside 18:30–24:00 UTC the symptom and the fix coincide and
 * both pass; inside that window only the right one does.
 */

/** The UTC and the IST calendar day of the instant the move was written (`updated_at`). */
async function moveDays(projectId: string): Promise<{ utc: string; ist: string }> {
  const row = await db.one(
    `SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc, to_char(updated_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist
       FROM projects.projects WHERE id = $1`,
    [projectId],
  );
  return { utc: String(row['utc']), ist: String(row['ist']) };
}

/** CF-RG-20: the stamped day is the move's UTC day while open, its IST day once fixed. */
async function stampedDay(page: Page, stamp: unknown, days: { utc: string; ist: string }): Promise<void> {
  await expectNotThrottled(page);
  await bug('CF-RG-20', {
    symptom: async () => {
      expect(stamp).toBe(days.utc);
    },
    fixed: async () => {
      expect(stamp).toBe(days.ist);
    },
  });
}

/**
 * Every native dialog the page opens, accepted. CF-PRJ-05's fix asks in the page (`ActionButton`'s dialog), never with a
 * `confirm()`: the fixed branch asserts none was opened.
 */
function recordDialogs(page: Page): Dialog[] {
  const seen: Dialog[] = [];
  page.on('dialog', (d) => {
    seen.push(d);
    void d.accept();
  });
  return seen;
}

/** The state pill the fix would draw on the Overview. */
function statePill(page: Page, label: string) {
  return page.locator('main .pill').filter({ hasText: new RegExp(`^${label}$`) });
}

/**
 * CF-PRJ-04, straight after the click and before any navigation: `moveProject`
 * answers "<code> is now <state>." but the form unmounts with the move, so the
 * message never reaches the screen (the CF-RG-23 family, rule 18).
 */
async function movedMessage(page: Page, p: ProjectWire, label: string): Promise<void> {
  await expectNotThrottled(page);
  await bug('CF-PRJ-04', {
    symptom: async () => {
      await expect(page.getByText(`${p.code} is now ${label}.`)).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.getByText(`${p.code} is now ${label}.`)).toBeVisible();
    },
  });
}

async function overview(page: Page, p: ProjectWire): Promise<void> {
  await open(page, `/projects/${p.id}`);
  // a stage move's form carries no idempotency key (`ActionButton`): React owning the button is what says it can be pressed
  await elementHydrated(stageButtons(page).first());
}

test('T-PROJ-049 · Move Lead → Won ("Mark won")', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'lead');
  const before = await projectRow(p.id);
  const page = await as('manager');
  await overview(page, p);
  await stageButton(page, 'Mark won').click();
  await expect(stageButtons(page)).toHaveText(['Start on site', 'Mark lost']);
  await movedMessage(page, p, 'won');
  const after = await projectRow(p.id);
  expect(after['state']).toBe('won');
  expect(after['version']).toBe(Number(before['version']) + 1);
  expect(after['started_on']).toBeNull();
  expect(after['handed_over_on']).toBeNull();
  await page.reload();
  await expect(stageButtons(page)).toHaveText(['Start on site', 'Mark lost']);
  await expectNotThrottled(page);
  await bug('CF-PRJ-04', {
    symptom: async () => {
      await overview(page, p);
      await expect(statePill(page, 'Won')).toHaveCount(0);
    },
    fixed: async () => {
      await overview(page, p);
      await expect(statePill(page, 'Won')).toHaveCount(1);
    },
  });
});

/** The CF-PRJ-04/05 rows that move a project to a final state with one click. */
async function finalMove(
  page: Page,
  p: ProjectWire,
  button: string,
  to: 'lost' | 'closed',
): Promise<void> {
  const dialogs = recordDialogs(page);
  const before = await projectRow(p.id);
  await overview(page, p);
  // every action POST from the first press on: the fix asks before anything is sent
  const sent: string[] = [];
  const onRequest = (r: Request): void => {
    if (r.method() === 'POST' && r.headers()['next-action'] !== undefined) sent.push(r.url());
  };
  page.on('request', onRequest);
  await stageButton(page, button).click();
  await expectNotThrottled(page);
  await bug(['CF-PRJ-04', 'CF-PRJ-05'], {
    symptom: async () => {
      // the move happens at once: no confirm(), no in-page confirmation, and no message
      await expect(page.getByText(FINAL_HINT)).toBeVisible();
      expect(dialogs).toHaveLength(0);
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
      expect((await projectRow(p.id))['state']).toBe(to);
      await expect(page.getByText(`${p.code} is now ${to}.`)).toHaveCount(0);
      await expect(statePill(page, to === 'lost' ? 'Lost' : 'Closed')).toHaveCount(0);
    },
    fixed: async () => {
      // the button asks first, naming the project and that the move is final (`stage-form.tsx`)
      const asked = page.getByRole('alertdialog');
      const word = to === 'lost' ? 'Lost' : 'Closed';
      await expect(asked.getByRole('heading', { level: 2 })).toHaveText(to === 'lost' ? `Mark ${p.code} lost?` : `Close ${p.code}?`);
      await expect(asked.locator('p')).toHaveText(
        `${word} is final: nothing moves ${p.code} out of it, and nothing on it can be raised or changed afterwards. Everything on it stays readable.`,
      );
      // Cancel (which has the focus) moves nothing and sends nothing: the project is as it was, and the button is still offered
      await expect(asked.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
      await asked.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(asked).toHaveCount(0);
      await expect(stageButton(page, button)).toBeVisible();
      const kept = await projectRow(p.id);
      expect([kept['state'], kept['version']]).toEqual([before['state'], before['version']]);
      expect(sent, 'no action sent by the press or the cancel').toEqual([]);
      // pressed again and confirmed by the dialog's own button, it moves; nothing was asked natively
      await stageButton(page, button).click();
      await asked.getByRole('button', { name: button, exact: true }).click();
      expect(dialogs).toHaveLength(0);
      await expect(page.getByText(FINAL_HINT)).toBeVisible();
      expect((await projectRow(p.id))['state']).toBe(to);
      await expect(page.getByText(`${p.code} is now ${to}.`)).toBeVisible();
      await expect(statePill(page, to === 'lost' ? 'Lost' : 'Closed')).toHaveCount(1);
    },
  });
  page.off('request', onRequest);
  await page.reload();
  await expect(page.getByText(FINAL_HINT)).toBeVisible();
  await expect(stageButtons(page)).toHaveCount(0);
  // and the state stays named after the reload (CF-PRJ-04)
  if (!isOpen('CF-PRJ-04')) await expect(statePill(page, to === 'lost' ? 'Lost' : 'Closed')).toHaveCount(1);
}

test('T-PROJ-050 · Move Lead → Lost ("Mark lost"): one click, final', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'lead');
  await finalMove(await as('manager'), p, 'Mark lost', 'lost');
});

test('T-PROJ-051 · Move Won → In progress ("Start on site") stamps the start date', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'won');
  const page = await as('manager');
  await overview(page, p);
  await expect(sub(page)).toContainText('Not started on site.');
  await stageButton(page, 'Start on site').click();
  await expect(stageButtons(page)).toHaveText(['Mark handed over', 'Close project']);
  await movedMessage(page, p, 'in progress');
  const row = await projectRow(p.id);
  expect(row['state']).toBe('in_progress');
  const started = String(row['started_on']);
  // the Overview prints the server's stamp as it is
  await expect(sub(page)).toContainText(`On site since ${started}.`);
  await page.reload();
  await expect(sub(page)).toContainText(`On site since ${started}.`);
  await expect(stageButtons(page)).toHaveText(['Mark handed over', 'Close project']);
  await stampedDay(page, row['started_on'], await moveDays(p.id));
  await expectNotThrottled(page);
  await bug('CF-PRJ-04', {
    symptom: async () => {
      await expect(statePill(page, 'In progress')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(statePill(page, 'In progress')).toHaveCount(1);
    },
  });
});

test('T-PROJ-052 · Move Won → Lost', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'won');
  await finalMove(await as('manager'), p, 'Mark lost', 'lost');
});

test('T-PROJ-053 · Move In progress → Handed over stamps the handover date', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const before = await projectRow(p.id);
  const page = await as('manager');
  await overview(page, p);
  await stageButton(page, 'Mark handed over').click();
  await expect(stageButtons(page)).toHaveText(['Close project']);
  await movedMessage(page, p, 'handed over');
  const row = await projectRow(p.id);
  expect(row['state']).toBe('handed_over');
  expect(row['started_on']).toBe(before['started_on']);
  const handed = String(row['handed_over_on']);
  await expect(sub(page)).toContainText(`Handed over on ${handed}.`);
  await page.reload();
  await expect(sub(page)).toContainText(`Handed over on ${handed}.`);
  await expect(stageButtons(page)).toHaveText(['Close project']);
  await stampedDay(page, row['handed_over_on'], await moveDays(p.id));
  await expectNotThrottled(page);
  await bug('CF-PRJ-04', {
    symptom: async () => {
      await expect(statePill(page, 'Handed over')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(statePill(page, 'Handed over')).toHaveCount(1);
    },
  });
});

test('T-PROJ-054 · Move In progress → Closed: one click, final', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  await finalMove(await as('manager'), p, 'Close project', 'closed');
});

test('T-PROJ-055 · Move Handed over → Closed', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'handed_over');
  await finalMove(await as('manager'), p, 'Close project', 'closed');
});

test('T-PROJ-057 · A stale stage button is refused', async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'won');
  const a = await as('manager');
  const b = await as('manager');
  await overview(a, p);
  await overview(b, p);
  await stageButton(a, 'Start on site').click();
  await expect(stageButtons(a)).toHaveText(['Mark handed over', 'Close project']);
  // tab B still shows the won project's buttons
  const stale = stageForm(b, 'Mark lost');
  await stageButton(b, 'Mark lost').click();
  // a move to a final state asks first (CF-PRJ-05): confirmed, it is the server that refuses the stale one
  const asked = b.getByRole('alertdialog');
  await expect(asked).toContainText('Lost is final');
  await asked.getByRole('button', { name: 'Mark lost', exact: true }).click();
  await expect(refusal(stale).locator('strong.t')).toHaveText(/^A project that is in progress cannot be moved to lost\. \(CONFLICT, request [^)]+\)$/);
  await expect(refusal(stale).locator('p')).toHaveText('Nothing changed.');
  expect((await projectRow(p.id))['state']).toBe('in_progress');
  await b.reload();
  await expect(stageButtons(b)).toHaveText(['Mark handed over', 'Close project']);
});

test('T-PROJ-058 · E4 finance and sales move a project', { tag: ['@bug'] }, async ({ as, apiAs, tenant, testId }) => {
  const forFinance = await project(tenant, testId, 'won', { label: 'finance' });
  const forSales = await project(tenant, testId, 'won', { label: 'sales' });
  const page = await as('finance');
  await open(page, `/projects/${forFinance.id}`);
  const drawn = (await stageButton(page, 'Start on site').count()) > 0;
  if (drawn) {
    await elementHydrated(stageButton(page, 'Start on site'));
    await stageButton(page, 'Start on site').click();
    // answered: the move happened, or the form refused it
    await expect(stageButton(page, 'Mark handed over').or(refusal(stageForm(page, 'Start on site')))).toBeVisible();
  }
  const res = await apiAs('sales').post(`/api/v1/projects/${forSales.id}/state`, { state: 'lost' });
  await expectNotThrottled(page);
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      expect(drawn).toBe(true);
      expect((await projectRow(forFinance.id))['state']).toBe('in_progress');
      expect(res.status).toBe(200);
      expect((await projectRow(forSales.id))['state']).toBe('lost');
    },
    fixed: async () => {
      expect(drawn).toBe(false);
      expect(res.status).toBe(403);
      expect((await projectRow(forFinance.id))['state']).toBe('won');
      expect((await projectRow(forSales.id))['state']).toBe('won');
    },
  });
});

test('T-PROJ-059 · E5 a stage move with the API down', async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'won');
  const before = await projectRow(p.id);
  const page = await as('manager');
  await overview(page, p);
  await rerouteActionsToDead(page, 'web');
  await stageButton(page, 'Start on site').click();
  const form = stageForm(page, 'Start on site');
  await expect(refusal(form).locator('strong.t')).toHaveText('The API is not reachable. Nothing was saved.');
  // a stage move is a one-button action (`ActionButton`, CF-PRJ-05), whose refusal says this beneath the reason
  await expect(refusal(form).locator('p')).toHaveText('Nothing changed.');
  const after = await projectRow(p.id);
  expect(after['state']).toBe('won');
  expect(after['version']).toBe(before['version']);
  expect(after['started_on']).toBeNull();
});

test('T-PROJ-060 · E7 double click on Start on site', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'won');
  const before = await projectRow(p.id);
  const page = await as('manager');
  await overview(page, p);
  // the action is held for 1.5 s so the pending state can be seen (holdActions)
  await holdActions(page, `/projects/${p.id}`);
  // the first of the won project's two forms (in_progress, lost): held by position, since its label changes to "Moving…"
  await expect(stageButtons(page)).toHaveText(['Start on site', 'Mark lost']);
  const form = page.locator('main header.pgh .pgh-a form').nth(0);
  await form.locator('button[type="submit"]').dblclick();
  await expect(form.locator('button[type="submit"]')).toHaveText('Moving…');
  await expect(form.locator('button[type="submit"]')).toBeDisabled();
  await expect(stageButtons(page)).toHaveText(['Mark handed over', 'Close project']);
  const after = await projectRow(p.id);
  expect(after['state']).toBe('in_progress');
  expect(after['version']).toBe(Number(before['version']) + 1);
  await page.reload();
  expect((await projectRow(p.id))['version']).toBe(Number(before['version']) + 1);
  // started_on set once, on the move's day (CF-RG-20: its UTC day while open)
  await stampedDay(page, after['started_on'], await moveDays(p.id));
});

/** Rows of `projects.handover_records` for a project. */
async function handoverRecords(projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.handover_records WHERE project_id = $1`, [projectId]));
}

test('T-PROJ-061 · Mark handed over is allowed with an open critical snag and no handover record', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  // a critical item, raised and left open (Handover is switched on in every pooled tenant)
  expectStatus(
    await api(userOf(tenant, 'manager')).post(`/api/v1/design-build/handover/projects/${p.id}/items`, {
      kind: 'defect',
      severity: 'critical',
      description: 'Fire-rated door to the server room does not self-close',
      roomLabel: 'Server room',
    }),
    201,
    'raise a critical handover item',
  );
  const page = await as('manager');
  await overview(page, p);
  await stageButton(page, 'Mark handed over').click();
  // each branch waits for its own answer: the moved buttons, or the form's refusal
  await expectNotThrottled(page);
  await bug('RPT-D-22', {
    symptom: async () => {
      await expect(stageButtons(page)).toHaveText(['Close project']);
      expect((await projectRow(p.id))['state']).toBe('handed_over');
      expect(await handoverRecords(p.id)).toBe(0);
    },
    fixed: async () => {
      const form = stageForm(page, 'Mark handed over');
      // refused, and the refusal points to Close › Handover (the plan's words)
      await expect(refusal(form)).toHaveCount(1);
      await expect(refusal(form)).toContainText(/Close\s*[›>]\s*Handover/);
      expect((await projectRow(p.id))['state']).toBe('in_progress');
    },
  });
});

test('T-PROJ-062 · "Hand it over" on the Handover page does not move the project', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const page = await as('manager');
  await open(page, `/projects/${p.id}/handover`);
  const section = page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: /^Hand it over$/ }) });
  const form = section.locator('form');
  await formHydrated(field(form, 'notes'));
  await field(form, 'notes').fill('Keys and the O&M manuals handed to the client’s facilities lead');
  await form.getByRole('button', { name: 'Hand it over' }).click();
  await expect(page.locator('main section.card h2.ct').filter({ hasText: /^Handed over$/ })).toBeVisible();
  expect(await handoverRecords(p.id)).toBe(1);
  await page.reload();
  await expect(page.locator('main section.card h2.ct').filter({ hasText: /^Handed over$/ })).toBeVisible();

  await overview(page, p);
  await expectNotThrottled(page);
  await bug('CF-PRJ-06', {
    symptom: async () => {
      await expect(stageButtons(page)).toHaveText(['Mark handed over', 'Close project']);
      expect((await projectRow(p.id))['state']).toBe('in_progress');
      expect(await handoverRecords(p.id)).toBe(1);
    },
    fixed: async () => {
      await expect(stageButtons(page)).toHaveText(['Close project']);
      expect((await projectRow(p.id))['state']).toBe('handed_over');
      // and the banner shows on its pages
      await open(page, `/projects/${p.id}/handover`);
      await expect(banner(page).locator('strong.t')).toHaveText(/^Read-only · handed over on \d{4}-\d{2}-\d{2}$/);
    },
  });
});

test('T-PROJ-063 · "Mark handed over" creates no handover record', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const page = await as('manager');
  await overview(page, p);
  await stageButton(page, 'Mark handed over').click();
  await expect(stageButtons(page)).toHaveText(['Close project']);
  expect((await projectRow(p.id))['state']).toBe('handed_over');
  await open(page, `/projects/${p.id}/handover`);
  await expectNotThrottled(page);
  await bug(['CF-PRJ-06', 'RPT-D-22'], {
    symptom: async () => {
      await expect(page.getByRole('button', { name: 'Hand it over' })).toBeVisible();
      await expect(page.locator('main section.card h2.ct').filter({ hasText: /^Handed over$/ })).toHaveCount(0);
      expect(await handoverRecords(p.id)).toBe(0);
    },
    fixed: async () => {
      await expect(page.locator('main section.card h2.ct').filter({ hasText: /^Handed over$/ })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Hand it over' })).toHaveCount(0);
      expect(await handoverRecords(p.id)).toBe(1);
    },
  });
});

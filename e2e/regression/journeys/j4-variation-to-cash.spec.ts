import type { Locator } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { gstin, isoDate } from '../support/ids';
import { attachSignedApproval } from '../support/evidence';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { enableAllModules, type Tenant } from '../support/tenants';
import { db } from '../support/db';
import { confirmationOf, fact, fillReceipt, inr, openInvoice, openRaiseForm, oweCard, raiseButton, receiptButton, receiptForm, statOf } from '../money/_helpers';
import {
  card,
  coByNumber,
  decideForm,
  expectConfirmation,
  fillDecision,
  fillRaise,
  openRaise,
  pagePath,
  raiseCO,
  statValue,
  submitAndWait,
} from '../variations/_helpers';
import { PROVISION, asApi, clientAccess, companySetup, journeyTenant, open, principalId, projectAt, userOf } from './_helpers';
import { approvalRowsFor, invoiceRowJ, originalValue, receiptsOf } from './_helpers-j3j4';
import { paneDecision, queueTable } from '../orders/_helpers';
import { elementHydrated, formHydrated } from '../support/hydration';

/**
 * J4 (T-JRN-051 to 062): the project manager raises a variation; the client, finance and the portal follow it to an
 * invoice and a receipt. One serial journey in a tenant of its own (see `_helpers.ts`).
 *
 * Plan deviation (T-JRN-055): the plan has the PM record the client's approval; the director does, as this step is not about
 * a role refusal (rule 27: the decision route may come to ask for a module or an action the manager lacks; T-JRN-091 is
 * the role test). Its `decided_by` fixed value is the director's id for the same reason.
 *
 * The client's own approval never saves (CF-PTL-01), so T-JRN-055 is the workaround while that ID is open. Once it is
 * closed T-JRN-054 approves CO-04 itself, T-JRN-055 has nothing left to record and says so: its CF-RG-23-independent
 * RPT-C-28 branch (who a staff-recorded approval is attributed to) is then not observed by this journey.
 */

const NUMBER = 'CO-04';
const TITLE = 'Additional fume hood exhaust ducting, wet lab';
const SIGNATORY = 'Elizabeth Kuriakose';
const STAFF_SIGNATORY = 'Elizabeth Kuriakose (by email, portal failed)';
const INVOICE_DATE = '2026-09-29';
const EXPECTED_ON = isoDate(45);

let tenant: Tenant;
let project: { id: string; code: string; name: string };
let client: { email: string };
let directorId: string;
let invoice: { id: string; number: string; total: string };

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  // site attaches the client's signed approval a staff-recorded approval names (RPT-C-28)
  tenant = await journeyTenant('var', ['admin', 'manager', 'proc', 'finance', 'director', 'site']);
  await companySetup(tenant, '29');
  const p = await projectAt(tenant, { code: 'ANU-09', name: 'Anuvanshik Lifesciences pilot plant', clientName: 'Anuvanshik Lifesciences Pvt Ltd', originalValue: '6400000000' });
  project = { id: p.id, code: p.code, name: p.name };
  client = await clientAccess(tenant, p.id, SIGNATORY);
  directorId = await principalId(tenant, userOf(tenant, 'director'));
});

test('T-JRN-051 · J4.1 The PM raises a variation', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'manager'));
  const form = await openRaise(page, project.id);
  await fillRaise(form, { number: NUMBER, title: TITLE, costImpact: '3,85,000' });
  await form.getByRole('button', { name: 'Raise variation' }).click();
  await expect(form.locator('.notice[role="note"]')).toHaveText(`${NUMBER} raised as a draft.`);
  const check = async (): Promise<void> => {
    await expect(card(page, NUMBER).locator('.pill')).toHaveText('Draft');
    await expect(card(page, NUMBER).locator('.num > .num')).toHaveText('₹3,85,000.00');
  };
  await check();
  await page.reload();
  await check();
  const row = await coByNumber(project.id, NUMBER);
  expect([row['state'], row['cost_impact'], row['title'], row['version']]).toEqual(['draft', '38500000', TITLE, 1]);
  await expectNotThrottled(page);
});

test('T-JRN-052 · J4.2 Sent to the client, skipping the internal review chain', { tag: ['@bug'] }, async ({ asUser }) => {
  const manager = await asUser(userOf(tenant, 'manager'));
  await manager.goto(pagePath(project.id));
  // the card's one submit button, found without its label: J-12's fix may rename the send ("Send for review")
  const send = card(manager, NUMBER).locator('form button[type="submit"]');
  await expect(send).toHaveCount(1);
  await formHydrated(send);
  await submitAndWait(manager, send);
  const check = async (): Promise<void> => {
    await expect(card(manager, NUMBER).locator('.pill')).toHaveText('Waiting for client');
  };
  await expectNotThrottled(manager);
  // The send confirmation is never drawn: the send form unmounts when the card moves on (CF-RG-23). Read straight after the
  // answer, with the card's new state on screen, before anything reloads the page; while J-12 is open only, since its fix
  // puts the variation into internal review first and the wording of the answer is then unobserved.
  if (isOpen('J-12')) {
    await check();
    await expectConfirmation(manager, 'Sent to the client.');
  }
  const row = await coByNumber(project.id, NUMBER);
  const approvals = await approvalRowsFor(tenant, 'change_order', String(row['id']));
  const proc = await asUser(userOf(tenant, 'proc'));
  await open(proc, '/approvals');
  await expect(proc.getByRole('heading', { level: 1, name: 'Approvals' })).toBeVisible();
  await expectNotThrottled(proc);
  await bug('J-12', {
    symptom: async () => {
      await check();
      expect([row['state'], row['version']]).toEqual(['pending_client', 2]);
      expect(approvals).toBe(0);
      await expect(proc.getByText('Nothing is waiting', { exact: true })).toBeVisible();
      await expect(proc.locator('main').getByText(NUMBER)).toHaveCount(0);
      await manager.reload();
      await check();
    },
    fixed: async () => {
      // J-12 is fixed: the send is held for the "Variation internal review" chain (Pending Internal Review, proc), whatever
      // screen it is approved on: nothing has been approved yet, and the variation is not with the client.
      expect(row['state']).not.toBe('pending_client');
      expect(approvals).toBe(0);
      // Then proc approves CO-04 on /approvals, and only then is it with the client, which the steps after this one need.
      const queued = queueTable(proc).locator('tbody tr').filter({ hasText: NUMBER });
      await expect(queued).toHaveCount(1);
      await queued.click();
      const approve = paneDecision(proc).getByRole('button', { name: 'Approve', exact: true });
      await elementHydrated(approve);
      const answered = proc.waitForResponse((r) => r.request().method() === 'POST');
      await approve.click();
      await answered;
      expect(await approvalRowsFor(tenant, 'change_order', String(row['id']))).toBe(1);
      const after = await coByNumber(project.id, NUMBER);
      expect(after['state']).toBe('pending_client');
      await manager.reload();
      await check();
    },
  });
});

test('T-JRN-053 · J4.3 Hand-off: the client sees the variation', async ({ asUser }) => {
  const page = await asUser(client.email, 'client-portal');
  await page.goto(`/projects/${project.id}/variations`);
  await expect(page.getByRole('heading', { level: 1, name: 'Variations' })).toBeVisible();
  await expectNotThrottled(page);
  const waiting = page.locator('div.variation', { hasText: NUMBER });
  await expect(waiting.locator('.vh b')).toHaveText(`${NUMBER} — ${TITLE}`);
  await expect(waiting.locator('.vh .pill')).toHaveText('Waiting for you');
  await expect(waiting.locator('div.num')).toContainText('₹3,85,000.00');
  await expect(page.locator('h1.pt + p.ps')).toContainText('1 awaiting your signature · 1 in total');
});

test('T-JRN-054 · J4.4 The client\'s approval always fails', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(client.email, 'client-portal');
  await page.goto(`/projects/${project.id}/variations`);
  const waiting = page.locator('div.variation', { hasText: NUMBER });
  const form = waiting.locator('form');
  await expect(form.getByRole('button', { name: `Approve ${NUMBER}` })).toBeVisible();
  // the portal has no `formHydrated` marker: a submit before React owns the form is a native GET, so wait for it
  await page.waitForFunction(() => {
    const f = document.querySelector('div.variation form');
    return f !== null && Object.keys(f).some((k) => k.startsWith('__reactProps'));
  });
  await form.locator('input[name="signedBy"]').fill(SIGNATORY);
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  await form.getByRole('button', { name: `Approve ${NUMBER}` }).click();
  await answered;
  await expectNotThrottled(page);
  const row = await coByNumber(project.id, NUMBER);
  await bug('CF-PTL-01', {
    symptom: async () => {
      await expect(form.locator('.notice')).toHaveText(/^Something went wrong on our side\. \(INTERNAL, request [^)]+\)$/);
      await expect(form.locator('input[name="signedBy"]')).toHaveValue('');
      expect([row['state'], row['version']]).toEqual(['pending_client', 2]);
      await page.reload();
      await expect(page.locator('div.variation', { hasText: NUMBER }).locator('.vh .pill')).toHaveText('Waiting for you');
    },
    fixed: async () => {
      // the card moves to "Decided", so the form (and any message it held) unmounts: read the settled page
      expect(row['state']).toBe('client_approved');
      await page.reload();
      const decided = page.locator('main table.tbl tbody tr, table.tbl tbody tr', { hasText: NUMBER });
      await expect(decided.locator('.pill')).toHaveText('You signed off');
    },
  });
});

test('T-JRN-055 · J4.5 Workaround: the PM records the client\'s approval, attributed only to a typed name', { tag: ['@bug'] }, async ({ asUser }) => {
  // not a role test: the director holds change_orders and every action the decision route could come to ask for (rule 27)
  if (isOpen('CF-PTL-01')) {
    // the client's signed approval, attached by site, which the recorded approval names (RPT-C-28)
    const co = await coByNumber(project.id, NUMBER);
    await attachSignedApproval(asApi(userOf(tenant, 'site')), { id: String(co['id']), projectId: project.id });
  }
  const page = await asUser(userOf(tenant, 'director'));
  await page.goto(pagePath(project.id));
  await expectNotThrottled(page);
  if (!isOpen('CF-PTL-01')) {
    // CF-PTL-01 is fixed: the client approved CO-04 in the portal (T-JRN-054), so there is nothing for the PM to record
    // and RPT-C-28's staff-recorded branch is NOT observed by this journey (it is T-CO-039 / T-JRN-091's).
    await expect(card(page, NUMBER).locator('.pill')).toHaveText('Signed off');
    expect((await coByNumber(project.id, NUMBER))['state']).toBe('client_approved');
  } else {
    const form = await decideForm(page, NUMBER);
    await fillDecision(form, 'approve', STAFF_SIGNATORY);
    await submitAndWait(page, form.getByRole('button', { name: 'Record the decision' }));
    await expectNotThrottled(page);
    const check = async (): Promise<void> => {
      await expect(card(page, NUMBER).locator('.pill')).toHaveText('Signed off');
      await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹6,43,85,000.00');
    };
    await check();
    await page.reload();
    await check();
    const row = await coByNumber(project.id, NUMBER);
    expect(row['state']).toBe('client_approved');
    await bug('RPT-C-28', {
      symptom: async () => {
        expect(row['decided_by']).toBe(STAFF_SIGNATORY);
      },
      fixed: async () => {
        expect(row['decided_by']).toBe(directorId);
        await expect(card(page, NUMBER).locator('p.muted')).toContainText(SIGNATORY);
      },
    });
  }
});

test('T-JRN-056 · J4.6 Hand-off: the approved variation never reaches the contract value', { tag: ['@bug'] }, async ({ asUser }) => {
  const staff = await asUser(userOf(tenant, 'manager'));
  await staff.goto(pagePath(project.id));
  await expectNotThrottled(staff);
  await expect(statValue(staff, 'Contract, with signed-off variations')).toHaveText('₹6,43,85,000.00');
  const header = ((await staff.locator('header.pgh p.ps .nowrap').textContent()) ?? '').trim();
  await staff.goto(`/projects/${project.id}`);
  const tile = staff.locator('main .tile').filter({ hasText: 'Ordered and billed' });
  await expect(tile).toHaveCount(1);
  const overview = (await tile.textContent()) ?? '';
  await staff.goto(`/projects?q=${encodeURIComponent(project.code)}`);
  const listRow = staff.locator('main').locator('tr, li').filter({ has: staff.getByRole('link', { name: project.code, exact: true }) });
  await expect(listRow).toHaveCount(1);
  const list = (await listRow.textContent()) ?? '';
  const cp = await asUser(client.email, 'client-portal');
  await cp.goto(`/projects/${project.id}`);
  await expectNotThrottled(cp);
  const portalValue = cp.locator('.stat').filter({ has: cp.locator('.l').getByText('Contract value', { exact: true }) }).locator('.v');
  await expect(portalValue).toBeVisible();
  const portal = (await portalValue.textContent()) ?? '';
  const stored = await originalValue(tenant, project.id);

  // rule 24, per ID: the header, tile and list follow CF-PRJ-07 and RPT-F-9; the portal's figure follows CF-PTL-08 and
  // RPT-F-9. A figure is asserted exactly only while every ID it follows is open; once one closes, only that the page
  // still draws a contract value; with all three closed, the variation is in every one of them.
  await bug(['CF-PRJ-07', 'CF-PTL-08', 'RPT-F-9'], {
    symptom: async () => {
      if (isOpen('CF-PRJ-07') && isOpen('RPT-F-9')) {
        expect(header).toBe('contract ₹6,40,00,000.00');
        expect(overview).toContain('₹6,40,00,000.00');
        expect(overview).not.toContain('₹6,43,85,000.00');
        expect(list).toContain('₹6,40,00,000.00');
        expect(list).not.toContain('₹6,43,85,000.00');
        expect(stored).toBe('6400000000');
      } else {
        expect(header).toMatch(/^contract ₹[\d,]+\.\d{2}$/);
      }
      if (isOpen('CF-PTL-08') && isOpen('RPT-F-9')) expect(portal).toBe('₹6,40,00,000.00');
      else expect(portal).toMatch(/^₹[\d,]+\.\d{2}$/);
    },
    fixed: async () => {
      expect(header).toBe('contract ₹6,43,85,000.00');
      expect(overview).toContain('₹6,43,85,000.00');
      expect(list).toContain('₹6,43,85,000.00');
      expect(portal).toBe('₹6,43,85,000.00');
    },
  });
});

test('T-JRN-057 · J4.7 Raising an invoice inside the project does not preselect it', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'finance'));
  const form = await openRaiseForm(page, `/projects/${project.id}/client-billing`);
  await expectNotThrottled(page);
  const select = form.locator('select[name="projectId"]');
  await bug('J-15', {
    symptom: async () => {
      await expect(select).toHaveValue('');
      await expect(select.locator('option:checked')).toHaveText('Choose…');
    },
    fixed: async () => {
      await expect(select).toHaveValue(project.id);
    },
  });
  // J-15-INV (split from J-15): what the invoice bills. Today the form has no choice of a milestone or a variation
  const bills = form.locator('[name*="milestone" i], [name*="variation" i]');
  await bug('J-15-INV', {
    symptom: async () => {
      await expect(bills).toHaveCount(0);
    },
    fixed: async () => {
      // the form offers what the invoice may bill, a choice only where there is something to choose: the signed variation
      // CO-04, and no milestone choice, as the project has none yet (J4.13 adds one, and is offered it)
      await expect(form.locator('[name*="milestone" i]')).toHaveCount(0);
      await expect(form.locator('select[name="changeOrderId"]')).toHaveCount(1);
      await expect(form.locator('select[name="changeOrderId"] option')).toHaveText(['—', `${NUMBER} · ${TITLE}`]);
    },
  });
});

test('T-JRN-058 · J4.8 The raised invoice lands on the firm-level list', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'finance'));
  const form = await openRaiseForm(page, `/projects/${project.id}/client-billing`);
  await form.locator('select[name="projectId"]').selectOption(project.id);
  await fillInvoice(form);
  await raiseButton(form).click();
  await expect(page).toHaveURL(/[?&]invoice=[0-9a-f-]{36}$/);
  await expectNotThrottled(page);
  const id = new URL(page.url()).searchParams.get('invoice') ?? '';
  const row = await invoiceRowJ(tenant, id);
  expect(row.projectId).toBe(project.id);
  expect(row.state).toBe('issued');
  invoice = { id, number: row.number, total: row.total };
  await bug('CF-MNY-13', {
    symptom: async () => {
      expect(new URL(page.url()).pathname).toBe('/money/client-billing');
    },
    fixed: async () => {
      expect(new URL(page.url()).pathname).toBe(`/projects/${project.id}/client-billing`);
    },
  });
});

async function fillInvoice(form: Locator): Promise<void> {
  await form.locator('input[name="taxableAmount"]').fill('3,85,000');
  await form.locator('input[name="placeOfSupply"]').fill('36');
  await form.locator('input[name="invoiceDate"]').fill(INVOICE_DATE);
  await form.locator('input[name="expectedOn"]').fill(EXPECTED_ON);
  await form.locator('input[name="clientGstin"]').fill(gstin(`client:${tenant.slug}`, '36'));
  await form.locator('textarea[name="description"]').fill('Additional fume hood exhaust ducting, wet lab (CO-04)');
}

test('T-JRN-059 · J4.9 Invoice arithmetic, inter-state', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'finance'));
  const p = await openInvoice(page, invoice);
  const check = async (): Promise<void> => {
    await expect(p.locator('h2.pane-t')).toContainText(`Tax invoice ${invoice.number}`);
    await expect(fact(p, 'Place of supply')).toHaveText('36 · across states');
    await expect(fact(p, 'Taxable value')).toHaveText('₹3,85,000.00');
    await expect(fact(p, 'GST at 18%')).toContainText('₹69,300.00');
    await expect(fact(p, 'GST at 18%')).toContainText('IGST — the site is in another state');
    await expect(fact(p, 'GST at 18%').locator('.pill')).toHaveText('Provisional');
    await expect(fact(p, 'Round off')).toHaveText('₹0.00');
    await expect(fact(p, 'Invoice total')).toHaveText('₹4,54,300.00');
    await expect(fact(p, 'Due')).toContainText('₹4,54,300.00');
  };
  await check();
  await page.reload();
  await check();
  expect(invoice.number).toMatch(/^INV\/2026-27\/\d{4}$/);
  const row = await invoiceRowJ(tenant, invoice.id);
  expect([row.taxable, row.igst, row.cgst, row.sgst, row.total, row.provisional, row.clientGstin]).toEqual([
    '38500000',
    '6930000',
    '0',
    '0',
    '45430000',
    true,
    gstin(`client:${tenant.slug}`, '36'),
  ]);
  await expectNotThrottled(page);
});

test('T-JRN-060 · J4.10 Hand-off: the client sees the invoice', async ({ asUser }) => {
  const page = await asUser(client.email, 'client-portal');
  await page.goto(`/projects/${project.id}/billing`);
  await expect(page.getByRole('heading', { level: 1, name: 'Billing' })).toBeVisible();
  await expectNotThrottled(page);
  const item = page.locator('ul.card-list li.card', { hasText: invoice.number });
  await expect(item).toHaveCount(1);
  const kv = (label: string) => item.locator('dl.kv dt', { hasText: new RegExp(`^${label}$`) }).locator('xpath=following-sibling::dd[1]');
  await expect(kv('Taxable value')).toHaveText('₹3,85,000.00');
  await expect(kv('CGST · SGST · IGST')).toContainText('₹69,300.00');
  await expect(kv('Due')).toHaveText(`₹4,54,300.00 · expected ${EXPECTED_ON}`);
  await expect(item.locator('.amt')).toContainText('₹4,54,300.00');
});

test('T-JRN-061 · J4.11 A receipt cannot record the TDS the client deducted', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'finance'));
  const p = await receiptForm(page, invoice);
  const receipt = p.locator('form').filter({ has: page.locator('input[name="amount"]') });
  const names = await receipt
    .locator('input[name], select[name], textarea[name]')
    .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).name).filter((n) => n !== 'idempotencyKey' && !n.startsWith('$')));
  const tdsField = receipt.getByLabel(/TDS/i);
  const hasTds = (await tdsField.count()) > 0;
  await fillReceipt(p, '4,46,600', INVOICE_DATE);
  if (hasTds) await tdsField.fill('7,700');
  await receiptButton(p).click();
  await expectNotThrottled(page);
  // asserted only while J-11 is open: its fix adds the TDS field and settles the invoice, and the form's confirmation
  // after that (its wording, and whether the pane stays drawn once the invoice clears) is unobserved
  if (isOpen('J-11')) await expect(confirmationOf(p)).toHaveText(`Recorded against ${invoice.number}.`);
  const settled = await openInvoice(page, invoice);
  expect(await receiptsOf(tenant, invoice.id)).toEqual([{ amount: '44660000', receivedOn: INVOICE_DATE, reference: '' }]);
  await bug('J-11', {
    symptom: async () => {
      expect(names).toEqual(['amount', 'receivedOn', 'reference']);
      expect(hasTds).toBe(false);
      await expect(fact(settled, 'Received')).toHaveText('₹4,46,600.00');
      await expect(fact(settled, 'Due')).toHaveText(`₹7,700.00 · expected ${EXPECTED_ON}`);
    },
    fixed: async () => {
      expect(hasTds).toBe(true);
      await expect(fact(settled, 'Due')).toContainText('₹0.00');
    },
  });
});

test('T-JRN-062 · J4.12 Ageing never clears', { tag: ['@bug'] }, async ({ asUser }) => {
  const finance = asApi(userOf(tenant, 'finance'));
  const ageing = expectStatus(await finance.get<{ total: string; openCount: number }>('/api/v1/money/client-invoices/ageing'), 200, 'ageing');
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, '/money/client-billing');
  const owe = oweCard(page, 'Total receivables');
  await expect(owe).toBeVisible();
  const cp = await asUser(client.email, 'client-portal');
  await cp.goto(`/projects/${project.id}/billing`);
  await expect(cp.getByRole('heading', { level: 1, name: 'Billing' })).toBeVisible();
  await expectNotThrottled(cp);
  const item = cp.locator('ul.card-list li.card', { hasText: invoice.number });
  const due = item.locator('dl.kv dt', { hasText: /^Due$/ }).locator('xpath=following-sibling::dd[1]');
  await bug('J-11', {
    symptom: async () => {
      expect([ageing.total, ageing.openCount]).toEqual(['770000', 1]);
      await expect(owe.locator('.owe-total .fig')).toHaveText(inr('770000'));
      await expect(owe).toContainText('1 invoice unpaid · 0 past the expected date');
      await expect(due).toHaveText(`₹7,700.00 · expected ${EXPECTED_ON}`);
      await expect(statOf(cp, 'Due').locator('.v')).toHaveText('₹7,700.00');
    },
    fixed: async () => {
      expect(ageing.openCount).toBe(0);
      await expect(owe).toContainText('nothing is owed');
      await expect(statOf(cp, 'Due').locator('.v')).toHaveText('₹0.00');
    },
  });
});

test('T-JRN-092 · J4.13 An invoice bills a milestone or a signed-off variation, and each shows "Billed on" the invoice', async ({ asUser }) => {
  const admin = asApi(userOf(tenant, 'admin'));
  const finance = asApi(userOf(tenant, 'finance'));
  await enableAllModules(userOf(tenant, 'admin'));
  expectStatus(
    await admin.post(`/api/v1/design-build/milestones/projects/${project.id}`, { name: 'Glazing installed', trade: 'Glazing', plannedStart: '2026-10-01', plannedFinish: '2026-10-15' }),
    201,
    'add the milestone',
  );
  const milestoneId = String(await db.value(`SELECT id::text FROM projects.delivery_milestones WHERE tenant_id = $1 AND project_id = $2 AND name = 'Glazing installed'`, [tenant.id, project.id]));
  // CO-04 was signed off earlier in this journey: the one variation an invoice may bill
  const signed = await db.one(`SELECT id::text AS id, state FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2 AND number = $3`, [tenant.id, project.id, NUMBER]);
  expect(signed['state']).toBe('client_approved');
  const page = await asUser(userOf(tenant, 'finance'));

  // one milestone: through the form
  const first = await openRaiseForm(page, `/projects/${project.id}/client-billing`);
  await fillInvoice(first);
  await first.locator('select[name="milestoneId"]').selectOption({ label: 'Glazing installed' });
  await raiseButton(first).click();
  await expect(page).toHaveURL(/[?&]invoice=[0-9a-f-]{36}$/);
  const forMilestone = new URL(page.url()).searchParams.get('invoice') ?? '';
  const milestoneInvoice = await db.one(`SELECT number, milestone_id::text AS milestone_id, change_order_id::text AS change_order_id FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [tenant.id, forMilestone]);
  expect(milestoneInvoice).toMatchObject({ milestone_id: milestoneId, change_order_id: null });

  // one signed-off variation: through the form
  const second = await openRaiseForm(page, `/projects/${project.id}/client-billing`);
  await fillInvoice(second);
  // "—" is none (the choice's own); the one variation signed off is the only one offered
  await expect(second.locator('select[name="changeOrderId"] option')).toHaveText(['—', `${NUMBER} · ${TITLE}`]);
  await second.locator('select[name="changeOrderId"]').selectOption(String(signed['id']));
  await raiseButton(second).click();
  await expect(page).toHaveURL(/[?&]invoice=[0-9a-f-]{36}$/);
  const forVariation = new URL(page.url()).searchParams.get('invoice') ?? '';
  const variationInvoice = await db.one(`SELECT number, milestone_id::text AS milestone_id, change_order_id::text AS change_order_id FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [tenant.id, forVariation]);
  expect(variationInvoice).toMatchObject({ milestone_id: null, change_order_id: String(signed['id']) });

  // each invoice's own pane names what it bills, straight away and after a reload
  for (const [id, said] of [[forMilestone, 'The milestone Glazing installed'], [forVariation, `The variation ${NUMBER} · ${TITLE}`]] as const) {
    await page.goto(`/projects/${project.id}/client-billing?invoice=${id}`);
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      await expect(fact(page.locator('main'), 'Bills')).toHaveText(said);
    }
  }

  // each shows what billed it, straight away on its own page and after a reload, to the project's manager, who works those
  // pages (finance raises invoices and is outside the Projects pages: "Outside your role")
  const manager = await asUser(userOf(tenant, 'manager'));
  for (const reloaded of [false, true]) {
    await manager.goto(`/projects/${project.id}/milestones`);
    if (reloaded) await manager.reload();
    // the milestone's own row in the table (the "Next fortnight" card above it names the milestone too, and bills nothing)
    await expect(manager.locator('main tr').filter({ hasText: 'Glazing installed' }).filter({ hasText: `Billed on ${String(milestoneInvoice['number'])}` })).toHaveCount(1);
    await manager.goto(`/projects/${project.id}/change-orders`);
    if (reloaded) await manager.reload();
    await expect(manager.locator('main').getByText(`Billed on ${String(variationInvoice['number'])}.`, { exact: true })).toHaveCount(1);
  }

  // the refusals, by field
  const before = Number(await db.value(`SELECT count(*)::int FROM finance.client_invoices WHERE tenant_id = $1`, [tenant.id]));
  const third = await openRaiseForm(page, `/projects/${project.id}/client-billing`);
  await fillInvoice(third);
  await third.locator('select[name="milestoneId"]').selectOption({ label: 'Glazing installed' });
  await third.locator('select[name="changeOrderId"]').selectOption(String(signed['id']));
  await raiseButton(third).click();
  await expect(third.getByRole('alert')).toContainText('An invoice bills one milestone or one variation, not both.');
  // and on the field it names: the variation's choice, marked and saying why
  const variationField = third.locator('.field', { has: page.locator('select[name="changeOrderId"]') });
  await expect(variationField.locator('select')).toHaveAttribute('aria-invalid', 'true');
  await expect(variationField.locator('.err')).toHaveText('An invoice bills one milestone or one variation, not both.');
  const body = (extra: Record<string, unknown>): Record<string, unknown> => ({
    projectId: project.id,
    invoiceDate: INVOICE_DATE,
    expectedOn: EXPECTED_ON,
    taxableAmount: '38500000',
    placeOfSupply: '36',
    // the contract's other fields, as the form sends them: no certification date, no client GSTIN
    certifiedOn: null,
    clientGstin: null,
    description: 'A refused invoice',
    ...extra,
  });
  const other = await projectAt(tenant, { code: 'ANU-10', name: 'Anuvanshik Lifesciences annexe', clientName: 'Anuvanshik Lifesciences Pvt Ltd' });
  expectStatus(
    await admin.post(`/api/v1/design-build/milestones/projects/${other.id}`, { name: 'Flooring laid', trade: 'Flooring', plannedStart: '2026-10-01', plannedFinish: '2026-10-15' }),
    201,
    'add the other project\'s milestone',
  );
  const foreign = String(await db.value(`SELECT id::text FROM projects.delivery_milestones WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, other.id]));
  const draft = await raiseCO(admin, project.id, { number: 'CO-05', title: 'Not yet signed off', costImpact: '100000' });
  const refusals: Array<[string, Record<string, unknown>, string, string]> = [
    ['both', { milestoneId, changeOrderId: String(signed['id']) }, 'changeOrderId', 'An invoice bills one milestone or one variation, not both.'],
    ['a milestone of another project', { milestoneId: foreign }, 'milestoneId', 'That milestone is not on this project.'],
    ['a variation not signed off', { changeOrderId: draft.id }, 'changeOrderId', 'Only a variation the client has signed off is billed.'],
  ];
  for (const [what, extra, path, message] of refusals) {
    const res = await finance.post<{ code?: string; message?: string }>('/api/v1/money/client-invoices', body(extra));
    expect(res.status, what).toBe(400);
    // said by field, as the plan row has it: the field named, with the same sentence
    expect(res.body, what).toMatchObject({ code: 'VALIDATION_FAILED', message, details: [{ path, reason: message }] });
  }
  expect(Number(await db.value(`SELECT count(*)::int FROM finance.client_invoices WHERE tenant_id = $1`, [tenant.id])), 'nothing was raised by a refusal').toBe(before);
  await expectNotThrottled(page);
});

import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { attachSignedApproval } from '../support/evidence';
import { deleterOf } from '../documents/_helpers';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';

// The decide form is drawn for, and the route answers to, `record_client_decision`, a director's by default
// (RPT-C-28); these rows record decisions, so they run as the director rather than the administrator.
import {
  SIGNATORY,
  VO1,
  VO2,
  VO3,
  VO4,
  card,
  coPath,
  coRow,
  daysOf,
  decideCO,
  expectConfirmation,
  decideForm,
  expectCrashPage,
  expectNoCrash,
  field,
  fillDecision,
  handOver,
  listCOs,
  makeProject,
  padTo,
  pagePath,
  principalId,
  raiseCO,
  statDelta,
  statValue,
  submitAndWait,
  userOf,
  waitAnswered,
  waitingCO,
  coByNumber,
  sendForm,
} from './_helpers';
import { settleChain } from '../support/decisions';
import { formatRupees } from '../../../packages/money/src/format';
import { paneDecision } from '../orders/_helpers';
import { elementHydrated } from '../support/hydration';

/** T-CO: Record the decision (`forms.tsx` DecideChangeOrderForm, `actions.ts` decideChangeOrder). */

const STALE_2_3 = 'this change order was modified by someone else (expected version 2, found 3)';

/** The decided line on a card: the signatory and the day, with the UTC/IST rule (rule 14). */
async function expectDecidedLine(page: Page, number: string, id: string, signedBy: string): Promise<void> {
  const line = card(page, number).locator('p.muted');
  const days = await daysOf(id, 'decided_at');
  if (days.utc === days.ist) {
    await expect(line).toHaveText(`${signedBy} · ${days.ist}`);
    return;
  }
  await expectNotThrottled(page);
  await bug('O-14', {
    symptom: async () => {
      await expect(line).toHaveText(`${signedBy} · ${days.utc}`);
    },
    fixed: async () => {
      await expect(line).toHaveText(`${signedBy} · ${days.ist}`);
    },
  });
}

/** Every POST the page sends, counted from now. */
function countPosts(page: Page): () => number {
  let n = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST') n += 1;
  });
  return () => n;
}

test('T-CO-033 · Record the client\'s approval, and the contract value moves', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await waitingCO(apiAs('admin'), p1.id, VO1);
  // site attaches the client's signed approval on the variation's card (RPT-C-28): the upload form there
  const onSite = await as('site');
  await onSite.goto(pagePath(p1.id));
  const attach = card(onSite, 'VO-01').locator('form').filter({ has: onSite.getByRole('button', { name: 'Upload' }) });
  await expect(attach.locator('p.hint').first()).toHaveText("The client's signed approval of VO-01, attached to it.");
  await formHydrated(attach.getByRole('button', { name: 'Upload' }));
  const signed = `VO-01 signed ${testId}.pdf`;
  await attach.locator('input[name="file"]').setInputFiles({
    name: signed,
    mimeType: 'application/pdf',
    buffer: Buffer.from(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj
% ${signed}
trailer << /Root 1 0 R >>
%%EOF
`, 'latin1'),
  });
  await submitAndWait(onSite, attach.getByRole('button', { name: 'Upload' }));
  await expect(attach.locator('.notice[role="note"]')).toHaveText(`${signed} stored and registered.`);
  // the write landed against the variation, stamped with its project, and the card says so after a reload
  const attached = await db.many(`SELECT id::text AS id, project_id::text AS project_id FROM workflow.documents WHERE entity_type = 'change_order' AND entity_id = $1`, [vo1.id]);
  expect(attached.map((r) => r['project_id'])).toEqual([p1.id]);
  await onSite.reload();
  await expect(card(onSite, 'VO-01').locator('p.muted').first()).toHaveText(`Attached: ${signed}`);

  const page = await as('director');
  await page.goto(pagePath(p1.id));
  const form = await decideForm(page, 'VO-01');
  // the newest attached is chosen as the evidence
  await expect(form.locator('select[name="evidenceDocumentId"] option:checked')).toHaveText(signed);
  await fillDecision(form, 'approve', SIGNATORY);
  await submitAndWait(page, form.getByRole('button', { name: 'Record the decision' }));

  const check = async (): Promise<void> => {
    await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Signed off');
    await expectDecidedLine(page, 'VO-01', vo1.id, SIGNATORY);
    await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,24,72,000.00');
    await expect(statDelta(page, 'Contract, with signed-off variations')).toHaveText('1 signed off');
  };
  await check();
  const row = await coRow(vo1.id);
  expect(row['state']).toBe('client_approved');
  // the typed signatory is `signed_by`; `decided_by` is the director who recorded it (RPT-C-28)
  expect(row['signed_by']).toBe(SIGNATORY);
  expect(row['decided_by']).toBe(await principalId(tenant, userOf(tenant, 'director')));
  expect(row['decided_at']).not.toBeNull();
  expect(row['version']).toBe(3);
  expect((await listCOs(apiAs('admin'), p1.id)).contract.current).toBe('1247200000');
  // The Overview's figure is asserted by T-CO-054.
  await expectConfirmation(page, 'Approved by the client.');
  await page.reload();
  await check();
});

test('T-CO-034 · Record the client\'s rejection', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo2 = await waitingCO(apiAs('admin'), p1.id, VO2);
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  const form = await decideForm(page, 'VO-02');
  await fillDecision(form, 'reject', SIGNATORY);
  await submitAndWait(page, form.getByRole('button', { name: 'Record the decision' }));

  const check = async (): Promise<void> => {
    await expect(card(page, 'VO-02').locator('.pill')).toHaveText('Declined by client');
    await expect(statValue(page, 'Declined or withdrawn')).toHaveText('1');
    await expect(statDelta(page, 'Declined or withdrawn')).toHaveText('VO-02');
    await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,20,00,000.00');
  };
  await check();
  expect((await coRow(vo2.id))['state']).toBe('client_rejected');
  expect((await listCOs(apiAs('admin'), p1.id)).contract.current).toBe('1200000000');
  await expectConfirmation(page, 'Rejected.');
  await page.reload();
  await check();
});

test('T-CO-036 · E1 Record the decision: no decision, or no signatory', async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await waitingCO(apiAs('admin'), p1.id, VO1);
  // the client's signed approval, attached by site: the decide form names the newest attached (RPT-C-28)
  await attachSignedApproval(apiAs('site'), vo1);
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  const form = await decideForm(page, 'VO-01');
  const posts = countPosts(page);

  await field(form, 'signedBy').fill(SIGNATORY);
  await expect(field(form, 'decision')).toHaveValue('');
  await form.getByRole('button', { name: 'Record the decision' }).click();
  expect(await field(form, 'decision').evaluate((el) => (el as HTMLSelectElement).matches(':invalid'))).toBe(true);

  await field(form, 'decision').selectOption('approve');
  await field(form, 'signedBy').fill('');
  await form.getByRole('button', { name: 'Record the decision' }).click();
  expect(await field(form, 'signedBy').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);

  await expect(form.locator('.notice')).toHaveCount(0);
  expect(posts(), 'no request was sent').toBe(0);
  const row = await coRow(vo1.id);
  expect(row['state']).toBe('pending_client');
  expect(row['version']).toBe(2);

  // the client's signed approval is removed after the page drew it (a pending variation's files can be replaced): the
  // approval is refused in words on the form, nothing is written, and once reloaded "Client approved" is not offered
  // until something is attached again (RPT-C-28)
  const attached = String(await db.value(`SELECT id::text FROM workflow.documents WHERE entity_type = 'change_order' AND entity_id = $1`, [vo1.id]));
  expectStatus(await api(await deleterOf(tenant)).del(`/api/v1/workflow/documents/${attached}`), [200, 204], 'remove the attached approval');
  await fillDecision(form, 'approve', SIGNATORY);
  await submitAndWait(page, form.getByRole('button', { name: 'Record the decision' }));
  await expect(form.getByRole('alert')).toContainText('That document is not attached to this variation. Attach the signed approval here, then choose it.');
  const after = await coRow(vo1.id);
  expect([after['state'], after['version'], after['decided_by']]).toEqual(['pending_client', 2, null]);
  await page.reload();
  const again = await decideForm(page, 'VO-01');
  await expect(field(again, 'decision').locator('option[value="approve"]')).toHaveCount(0);
  await expect(field(again, 'decision').locator('option[value="reject"]')).toHaveCount(1);
  await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Waiting for client');
});

test('T-CO-038 · E3 Record the decision: a signatory over 200 characters crashes', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  test.setTimeout(30_000);
  const p1 = await makeProject(tenant, testId);
  const vo1 = await waitingCO(apiAs('admin'), p1.id, VO1);
  // the client's signed approval, attached by site: the decide form names the newest attached (RPT-C-28)
  await attachSignedApproval(apiAs('site'), vo1);
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  const form = await decideForm(page, 'VO-01');
  const long = padTo(`${SIGNATORY}, for and on behalf of the board `, 201);
  await fillDecision(form, 'approve', long);
  await form.getByRole('button', { name: 'Record the decision' }).click();
  await waitAnswered(page, form);
  const row = await coRow(vo1.id);
  expect(row['state']).toBe('pending_client');
  expect(row['version']).toBe(2);
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(form.getByRole('alert')).toContainText('Signed by');
      // CF-PRJ-13 (a refusal resets the form) is T-CO-045's subject; wait for it here
      if (!isOpen('CF-PRJ-13')) await expect(field(form, 'signedBy')).toHaveValue(long);
    },
  });
});

test('T-CO-039 · E4 Record the decision: any staff login can manufacture a client\'s approval', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  // two projects, one waiting VO-01 each: one for the site login's form, one for the zero-role POST. Site reaches
  // Variations without `record_client_decision` (sales no longer reaches them since N-06, and would be refused by the
  // module, not by the power under test)
  const pSales = await makeProject(tenant, testId, { suffix: 'S' });
  const pZero = await makeProject(tenant, testId, { suffix: 'Z' });
  const voSales = await waitingCO(admin, pSales.id, VO1);
  const voZero = await waitingCO(admin, pZero.id, VO1);

  const page = await as('site');
  await page.goto(pagePath(pSales.id));
  // `count()` does not wait: let the streamed page replace its loading fallback before asking whether the form is drawn
  await expect(page.getByRole('heading', { level: 1, name: 'Variations', exact: true })).toBeVisible();
  await expect(card(page, 'VO-01')).toHaveCount(1);
  const formShown = (await card(page, 'VO-01').getByRole('button', { name: 'Record the decision' }).count()) === 1;
  if (formShown) {
    const form = await decideForm(page, 'VO-01');
    await fillDecision(form, 'approve', 'Client');
    await submitAndWait(page, form.getByRole('button', { name: 'Record the decision' }));
  }
  const zeroRes = await apiAs('zero').post<{ state?: string }>(`${coPath(pZero.id)}/${voZero.id}/decide`, {
    decision: 'approve',
    signedBy: 'Client',
    expectedVersion: 2,
  });
  await expectNotThrottled(page);
  await bug(['RPT-C-28', 'N-01'], {
    symptom: async () => {
      expect(formShown).toBe(true);
      await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Signed off');
      await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,24,72,000.00');
      const sales = await coRow(voSales.id);
      expect([sales['state'], sales['decided_by']]).toEqual(['client_approved', 'Client']);
      await page.reload();
      await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Signed off');
      expect((await listCOs(admin, pSales.id)).contract.current).toBe('1247200000');
      expect(zeroRes.status).toBe(200);
      expect(zeroRes.body.state).toBe('client_approved');
      expect((await listCOs(admin, pZero.id)).contract.current).toBe('1247200000');
    },
    fixed: async () => {
      expect(formShown).toBe(false);
      expect(zeroRes.status).toBe(403);
      expect((await coRow(voSales.id))['state']).toBe('pending_client');
      expect((await coRow(voZero.id))['state']).toBe('pending_client');
    },
  });
});

/** Two tabs on one waiting VO-01: B loaded before A acts. */
async function staleTabs(
  as: (role: 'director') => Promise<Page>,
  projectId: string,
): Promise<{ a: Page; b: Page; formB: import('@playwright/test').Locator }> {
  const a = await as('director');
  const b = await as('director');
  await a.goto(pagePath(projectId));
  await b.goto(pagePath(projectId));
  const formA = await decideForm(a, 'VO-01');
  const formB = await decideForm(b, 'VO-01');
  await fillDecision(formA, 'approve', SIGNATORY);
  await submitAndWait(a, formA.getByRole('button', { name: 'Record the decision' }));
  await expect(card(a, 'VO-01').locator('.pill')).toHaveText('Signed off');
  await a.reload();
  await expect(card(a, 'VO-01').locator('.pill')).toHaveText('Signed off');
  await fillDecision(formB, 'reject', 'Anita Menon, Nirmaan Infra (Projects)');
  await submitAndWait(b, formB.getByRole('button', { name: 'Record the decision' }));
  await expect(formB.getByRole('alert').locator('.t')).toContainText(STALE_2_3);
  return { a, b, formB };
}

test('T-CO-041 · E6 Record the decision from a stale tab', async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await waitingCO(apiAs('admin'), p1.id, VO1);
  // the client's signed approval, attached by site: the decide form names the newest attached (RPT-C-28)
  await attachSignedApproval(apiAs('site'), vo1);
  const { formB } = await staleTabs(as, p1.id);
  await expect(formB.getByRole('alert').locator('p')).toHaveText('Nothing was saved.');
  const row = await coRow(vo1.id);
  expect(row['state']).toBe('client_approved');
  expect(row['version']).toBe(3);
  // the typed signatory is `signed_by`; `decided_by` is the director who recorded it (RPT-C-28)
  expect(row['signed_by']).toBe(SIGNATORY);
  expect(row['decided_by']).toBe(await principalId(tenant, userOf(tenant, 'director')));
});

test('T-CO-042 · E6 A retry of the decision after the stale refusal keeps failing', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await waitingCO(apiAs('admin'), p1.id, VO1);
  // the client's signed approval, attached by site: the decide form names the newest attached (RPT-C-28)
  await attachSignedApproval(apiAs('site'), vo1);
  const { b, formB } = await staleTabs(as, p1.id);
  // choose again: CF-PRJ-13 cleared the form after the refusal
  await fillDecision(formB, 'reject', 'Anita Menon, Nirmaan Infra (Projects)');
  await submitAndWait(b, formB.getByRole('button', { name: 'Record the decision' }));
  expect((await coRow(vo1.id))['state']).toBe('client_approved');
  await expectNotThrottled(b);
  await bug('CF-PRJ-26', {
    symptom: async () => {
      await expect(formB.getByRole('alert').locator('.t')).toContainText(STALE_2_3);
      await expect(card(b, 'VO-01').locator('.pill')).toHaveText('Waiting for client');
    },
    fixed: async () => {
      await expect(card(b, 'VO-01').locator('.pill')).toHaveText('Signed off');
      await expect(card(b, 'VO-01').locator('form')).toHaveCount(0);
    },
  });
});

test('T-CO-043 · E7 Record the decision: a double click applies the money once', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await waitingCO(apiAs('admin'), p1.id, VO1);
  // the client's signed approval, attached by site: the decide form names the newest attached (RPT-C-28)
  await attachSignedApproval(apiAs('site'), vo1);
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  const form = await decideForm(page, 'VO-01');
  await fillDecision(form, 'approve', SIGNATORY);
  await submitAndWait(page, form.getByRole('button', { name: 'Record the decision' }), 'dblclick');
  await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Signed off');
  await expect(page.locator('main').getByRole('alert')).toHaveCount(0);
  expect((await coRow(vo1.id))['version']).toBe(3);
  expect((await listCOs(apiAs('admin'), p1.id)).contract.current).toBe('1247200000');
  await expectConfirmation(page, 'Approved by the client.');
  await page.reload();
  await expect(statValue(page, 'Contract, with signed-off variations')).toHaveText('₹1,24,72,000.00');
});

test('T-CO-045 · E8 Record the decision: a refusal clears the signatory', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  // the client's signed approval, attached by site: the first tab's approval names it (RPT-C-28)
  await attachSignedApproval(apiAs('site'), await waitingCO(apiAs('admin'), p1.id, VO1));
  const { b, formB } = await staleTabs(as, p1.id);
  await expectNotThrottled(b);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(field(formB, 'signedBy')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(formB, 'signedBy')).toHaveValue('Anita Menon, Nirmaan Infra (Projects)');
    },
  });
});

test('T-CO-046 · Recording a decision on a handed-over project is accepted', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  // waiting before the move (RPT-D-22 path)
  const vo1 = await waitingCO(apiAs('admin'), p.id, VO1);
  // the client's signed approval, attached by site: the decide form names the newest attached (RPT-C-28)
  const evidence = await attachSignedApproval(apiAs('site'), vo1);
  const ph = await handOver(tenant, p);
  const page = await as('director');
  await page.goto(pagePath(ph.id));
  await expect(page.locator('.notice.info .t')).toHaveText(`Read-only · handed over on ${String(ph.handedOverOn)}`);
  // CF-PRJ-09's variation decision, split from it (2026-11-17)
  await bug('CF-PRJ-09-VO', {
    // pinned on the row and the card: the logged "Approved by the client." is never painted (CF-RG-23)
    symptom: async () => {
      const form = await decideForm(page, 'VO-01');
      await fillDecision(form, 'approve', SIGNATORY);
      await submitAndWait(page, form.getByRole('button', { name: 'Record the decision' }));
      await expectNotThrottled(page);
      await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Signed off');
      const row = await coRow(vo1.id);
      expect([row['state'], row['project_id']]).toEqual(['client_approved', ph.id]);
      await page.reload();
      await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Signed off');
    },
    fixed: async () => {
      // a control is drawn only where it works: no decision is offered on a handed-over project, the card says why, and a
      // waiting variation can still be withdrawn, so it is not stranded
      const vo = card(page, 'VO-01');
      await expect(vo.getByRole('button', { name: 'Record the decision' })).toHaveCount(0);
      await expect(vo.locator('.notice .t')).toHaveText('No longer decided');
      await expect(vo.getByRole('button', { name: 'Withdraw', exact: true })).toBeVisible();
      // and the server refuses one sent anyway, in the banner's words
      const res = await apiAs('director').post<{ code: string; message: string }>(`${coPath(ph.id)}/${vo1.id}/decide`, {
        decision: 'approve',
        signedBy: SIGNATORY,
        expectedVersion: vo1.version,
        evidenceDocumentId: evidence,
      });
      await expectNotThrottled(page);
      expect([res.status, res.body.code]).toEqual([409, 'CONFLICT']);
      expect(res.body.message).toBe(
        'This project has been handed over: nothing else on it can be raised or changed, so this variation can no longer be decided.',
      );
      expect((await coRow(vo1.id))['state']).toBe('pending_client');
    },
  });
});

test('T-CO-047 · Duplicate element ids across the decide forms', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const p1 = await makeProject(tenant, testId);
  await waitingCO(admin, p1.id, VO1);
  await waitingCO(admin, p1.id, VO2);
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  await decideForm(page, 'VO-01');
  const two = await decideForm(page, 'VO-02');
  await two.locator('label', { hasText: 'Signed by' }).click();
  await expectNotThrottled(page);
  await bug('CF-PRJ-28', {
    symptom: async () => {
      await expect(field(card(page, 'VO-01'), 'signedBy')).toBeFocused();
      expect(await page.locator('[id="signedBy"]').count()).toBe(2);
      expect(await page.locator('[id="decision"]').count()).toBe(2);
    },
    fixed: async () => {
      await expect(field(two, 'signedBy')).toBeFocused();
      // every id on the page is unique
      const ids = await page.locator('[id]').evaluateAll((els) => els.map((e) => e.id));
      expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    },
  });
});

test('T-CO-048 · A variation cannot be withdrawn, or revised after a rejection', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const p1 = await makeProject(tenant, testId);
  const vo3 = await raiseCO(admin, p1.id, VO3);
  await waitingCO(admin, p1.id, VO2);
  // recorded by the director, who holds `record_client_decision` (RPT-C-28)
  await decideCO(apiAs('director'), await waitingCO(admin, p1.id, VO4), 'reject');
  const page = await as('director');
  await page.goto(pagePath(p1.id));
  await expect(page.locator('div.variation')).toHaveCount(3);
  const withdraw = (n: string) => card(page, n).getByRole('button', { name: /withdraw/i });
  const revise = card(page, 'VO-04').getByRole('button', { name: /revise/i });
  const res = await admin.post<{ state?: string }>(`${coPath(p1.id)}/${vo3.id}/withdraw`, { expectedVersion: 1 });
  await expectNotThrottled(page);
  await bug('CF-PRJ-17', {
    symptom: async () => {
      await expect(withdraw('VO-03')).toHaveCount(0);
      await expect(withdraw('VO-02')).toHaveCount(0);
      await expect(revise).toHaveCount(0);
      await expect(card(page, 'VO-04').locator('form')).toHaveCount(0);
      expect(res.status).toBe(404);
      expect((await coRow(vo3.id))['state']).toBe('draft');
    },
    fixed: async () => {
      await expect(withdraw('VO-03')).toHaveCount(1);
      await expect(withdraw('VO-02')).toHaveCount(1);
      await expect(revise).toHaveCount(1);
      expect(res.status).toBe(200);
      expect(res.body.state).toBe('withdrawn');
      expect((await coRow(vo3.id))['state']).toBe('withdrawn');
      // each does what it says, on the page: Withdraw asks first; Revise puts a client's no back to a draft
      await page.reload();
      const waiting = card(page, 'VO-02');
      await elementHydrated(waiting.getByRole('button', { name: /withdraw/i }));
      await waiting.getByRole('button', { name: /withdraw/i }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Withdraw', exact: true }).click();
      await expect(waiting.locator('.pill')).toHaveText('Withdrawn');
      await elementHydrated(revise);
      await revise.click();
      await expect(card(page, 'VO-04').locator('.pill')).toHaveText('Draft');
      await page.reload();
      await expect(card(page, 'VO-02').locator('.pill')).toHaveText('Withdrawn');
      await expect(card(page, 'VO-04').locator('.pill')).toHaveText('Draft');

      // sent for review and declined from the queue: back on its card with why, corrected on the screen, sent again, and with the client once approved
      const revised = await coRow(String((await coByNumber(p1.id, 'VO-04'))['id']));
      const id = String(revised['id']);
      expectStatus(await admin.post(`${coPath(p1.id)}/${id}/submit`, { expectedVersion: Number(revised['version']) }), 200, 'send VO-04 for review');
      const proc = await as('proc');
      await proc.goto(`/approvals?decision=${encodeURIComponent(`change_order:${id}`)}`);
      const decision = paneDecision(proc);
      await elementHydrated(decision.getByRole('button', { name: 'Decline', exact: true }));
      await decision.locator('textarea[name="remarks"]').fill('Price the labour.');
      await decision.getByRole('button', { name: 'Decline', exact: true }).click();
      await expect.poll(async () => (await coRow(id))['state']).toBe('draft');
      await page.reload();
      await expect(card(page, 'VO-04')).toContainText('Price the labour.');
      await card(page, 'VO-04').getByRole('link', { name: 'Edit' }).click();
      const edit = page.locator('#edit form');
      await elementHydrated(edit.getByRole('button', { name: 'Save the draft' }));
      await expect(edit.locator('input[name="costImpact"]')).toHaveValue(formatRupees(String(revised['cost_impact'])));
      await edit.locator('input[name="costImpact"]').fill('1,23,456.50');
      await edit.getByRole('button', { name: 'Save the draft' }).click();
      await expect.poll(async () => String((await coRow(id))['cost_impact'])).toBe('12345650');
      await page.goto(pagePath(p1.id));
      const again = await sendForm(page, 'VO-04');
      await submitAndWait(page, again.getByRole('button', { name: 'Send for review' }));
      await expect(card(page, 'VO-04').locator('.pill')).toHaveText('In review');
      await expect(card(page, 'VO-04')).not.toContainText('Price the labour.');
      await settleChain(tenant, 'change_order', id);
      await page.reload();
      await expect(card(page, 'VO-04').locator('.pill')).toHaveText('Waiting for client');

      // a credit, saved untouched through the screen, is the same credit
      const credit = await raiseCO(admin, p1.id, { number: 'VO-09', title: 'Omit carpet tiles', costImpact: '-8550050' });
      await page.goto(`${pagePath(p1.id)}?edit=${credit.id}#edit`);
      const again2 = page.locator('#edit form');
      await elementHydrated(again2.getByRole('button', { name: 'Save the draft' }));
      await expect(again2.locator('input[name="costImpact"]')).toHaveValue('-85,500.50');
      await again2.getByRole('button', { name: 'Save the draft' }).click();
      await expect.poll(async () => Number((await coRow(credit.id))['version'])).toBe(credit.version + 1);
      expect(String((await coRow(credit.id))['cost_impact'])).toBe('-8550050');

      // and a draft worth nothing is withdrawn like any other
      const nothing = await raiseCO(admin, p1.id, { number: 'VO-10', title: 'A note, not a variation', costImpact: '0' });
      expectStatus(await admin.post(`${coPath(p1.id)}/${nothing.id}/withdraw`, { expectedVersion: nothing.version }), 200, 'withdraw a zero draft');
      expect((await coRow(nothing.id))['state']).toBe('withdrawn');
    },
  });
});

test('T-CO-062 · At phone width, the decide form is usable without sideways scrolling', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await waitingCO(apiAs('admin'), p1.id, VO1);
  // the client's signed approval, attached by site: the decide form names the newest attached (RPT-C-28)
  await attachSignedApproval(apiAs('site'), vo1);
  const page = await as('director');
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(pagePath(p1.id));
  const form = await decideForm(page, 'VO-01');
  const box = await card(page, 'VO-01').boundingBox();
  if (box === null) throw new Error('VO-01 card has no box');
  for (const name of ['decision', 'signedBy']) {
    const f = await field(form, name).boundingBox();
    if (f === null) throw new Error(`${name} has no box`);
    expect(f.x, `${name} starts inside the card`).toBeGreaterThanOrEqual(box.x);
    expect(f.x + f.width, `${name} ends inside the card`).toBeLessThanOrEqual(box.x + box.width);
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, 'no horizontal page scroll').toBe(0);

  await fillDecision(form, 'approve', SIGNATORY);
  await submitAndWait(page, form.getByRole('button', { name: 'Record the decision' }));
  await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Signed off');
  expect((await coRow(vo1.id))['state']).toBe('client_approved');
  await expectConfirmation(page, 'Approved by the client.');
  await page.reload();
  await expect(card(page, 'VO-01').locator('.pill')).toHaveText('Signed off');
});

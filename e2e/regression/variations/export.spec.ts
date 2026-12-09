import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { sqlFixture } from '../support/db';
import { captureDownload, csvRecords, parseCsv, UTF8_BOM, type CapturedFile } from '../support/files';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { todayIST } from '../support/ids';
import {
  SIGNATORY,
  VO1,
  VO2,
  VO3,
  card,
  daysOf,
  decideCO,
  makeProject,
  pagePath,
  raiseCO,
  waitingCO,
  type ChangeOrderWire,
} from './_helpers';

/** T-CO: the variations export (`/export/variations`, `apps/web/app/(shell)/export/lists.ts` `variations`). */

const HEADER = ['Number', 'Title', 'Cost impact', 'State', 'Decided on'];

async function exportFrom(page: Page, projectId: string): Promise<CapturedFile> {
  await page.goto(pagePath(projectId));
  return captureDownload(page, () => page.locator('header.pgh').getByRole('link', { name: 'Export', exact: true }).click());
}

/** P1 with VO-01 approved, VO-02 waiting and VO-03 draft (the T-CO-056 fixture); the decision recorded by `recorder` (RPT-C-28). */
async function threeStates(apiAdmin: import('../support/api').Api, projectId: string, recorder: import('../support/api').Api, uploader: import('../support/api').Api): Promise<ChangeOrderWire> {
  const vo1 = await decideCO(recorder, await waitingCO(apiAdmin, projectId, VO1), 'approve', uploader);
  await waitingCO(apiAdmin, projectId, VO2);
  await raiseCO(apiAdmin, projectId, VO3);
  return vo1;
}

test('T-CO-056 · Export gives a CSV of the variations', async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await threeStates(apiAs('admin'), p1.id, apiAs('director'), apiAs('site'));
  const page = await as('admin');

  const res = await page.request.get(`/export/variations?projectId=${p1.id}`);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toBe('text/csv; charset=utf-8');

  const file = await exportFrom(page, p1.id);
  const text = file.bytes.toString('utf8');
  expect(text.startsWith(UTF8_BOM), 'a byte-order mark').toBe(true);
  const rows = parseCsv(text);
  expect(rows[0]).toEqual(HEADER);
  const days = await daysOf(vo1.id, 'decided_at');
  const decidedOn = rows[1]?.[4];
  expect(rows.slice(1).map((r) => r.slice(0, 4))).toEqual([
    ['VO-01', VO1.title, '4,72,000.00', 'Signed off'],
    ['VO-02', VO2.title, '-85,500.50', 'Waiting for client'],
    ['VO-03', VO3.title, '1,25,000.00', 'Draft'],
  ]);
  expect([rows[2]?.[4], rows[3]?.[4]]).toEqual(['', '']);
  if (days.utc === days.ist) {
    expect(decidedOn).toBe(days.ist);
  } else {
    // between 00:00 and 05:30 IST the export prints the UTC day (rule 14)
    await expectNotThrottled(page);
    await bug('O-14', {
      symptom: async () => {
        expect(decidedOn).toBe(days.utc);
      },
      fixed: async () => {
        expect(decidedOn).toBe(days.ist);
      },
    });
  }
  // the money cell is quoted because it holds commas
  expect(text).toContain('VO-01,Additional glass partition – MD cabin,"4,72,000.00",Signed off,');
});

test('T-CO-057 · The export prints raw state codes', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await threeStates(apiAs('admin'), p1.id, apiAs('director'), apiAs('site'));
  const page = await as('admin');
  const { records } = csvRecords((await exportFrom(page, p1.id)).bytes.toString('utf8'));
  const states = records.map((r) => r['State']);
  await expectNotThrottled(page);
  await bug('O-15', {
    symptom: async () => {
      expect(states).toEqual(['client_approved', 'pending_client', 'draft']);
    },
    fixed: async () => {
      expect(states).toEqual(['Signed off', 'Waiting for client', 'Draft']);
    },
  });
});

test('T-CO-058 · The export filename does not name the project', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId, { suffix: '1' });
  const p2 = await makeProject(tenant, testId, { suffix: '2' });
  await raiseCO(apiAs('admin'), p1.id, VO1);
  await raiseCO(apiAs('admin'), p2.id, VO1);
  const page = await as('admin');
  const one = await exportFrom(page, p1.id);
  const two = await exportFrom(page, p2.id);
  // the route names the file with India's day (`export/[list]/route.ts`)
  const day = todayIST();
  await expectNotThrottled(page);
  await bug('O-07', {
    symptom: async () => {
      expect([one.suggestedName, two.suggestedName]).toEqual([`variations-${day}.csv`, `variations-${day}.csv`]);
    },
    fixed: async () => {
      expect(one.suggestedName).toContain(p1.code);
      expect(two.suggestedName).toContain(p2.code);
    },
  });
});

test('T-CO-059 · The decided date is the UTC day in both the export and the card', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  // a director records the client's decision (`record_client_decision`, RPT-C-28)
  const vo1 = await decideCO(apiAs('director'), await waitingCO(apiAs('admin'), p1.id, VO1), 'approve', apiAs('site'));
  // 02:00 IST on 29 Sep. No route sets a decision's moment: the server stamps now()
  await sqlFixture(
    'no route sets decided_at: the decide route stamps the server clock',
    tenant.id,
    `UPDATE projects.change_orders SET decided_at = $2::timestamptz WHERE tenant_id = $1 AND id = $3`,
    ['2026-09-28T20:30:00Z', vo1.id],
  );
  const page = await as('admin');
  await page.goto(pagePath(p1.id));
  const line = card(page, 'VO-01').locator('p.muted');
  const { records } = csvRecords((await exportFrom(page, p1.id)).bytes.toString('utf8'));
  expect(records).toHaveLength(1);
  const decidedOn = records[0]?.['Decided on'];
  await expectNotThrottled(page);
  await bug('O-14', {
    symptom: async () => {
      await expect(line).toHaveText(`${SIGNATORY} · 2026-09-28`);
      expect(decidedOn).toBe('2026-09-28');
    },
    fixed: async () => {
      await expect(line).toHaveText(`${SIGNATORY} · 2026-09-29`);
      expect(decidedOn).toBe('2026-09-29');
    },
  });
});

test('T-CO-060 · A zero-role login can export the variations', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await raiseCO(apiAs('admin'), p1.id, VO1);
  const page = await as('zero');
  const res = await page.request.get(`/export/variations?projectId=${p1.id}`);
  const body = await res.text();
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      expect(res.status()).toBe(200);
      expect(res.headers()['content-type']).toBe('text/csv; charset=utf-8');
      expect(parseCsv(body)[1]?.slice(0, 2)).toEqual(['VO-01', VO1.title]);
    },
    fixed: async () => {
      expect(res.status()).toBe(403);
      expect(body).not.toContain(VO1.title);
    },
  });
});

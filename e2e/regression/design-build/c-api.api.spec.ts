import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { briefRead, db } from '../support/db';
import { expectStatus } from '../support/api';
import {
  DB,
  addSelection,
  asApi,
  decideSelectionApi,
  expectApiNotThrottled,
  makeProject,
  selectionRow,
  userOf,
} from './_helpers-c';

/**
 * T-DB-346 and T-DB-347: the two API rows that close the section (brief statements and alternative decisions). Both
 * routes answer a refused body with the first issue's message only and no `details` (`'CF-RG-80'`); the plan's "path" is
 * the fix.
 */

test('T-DB-346 · E2 Add a statement: an unknown kind', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const briefId = await saveDraftBrief(admin, p1.id);
  const count = async (): Promise<number> =>
    Number(await db.value(`SELECT count(*)::int FROM projects.brief_statements WHERE tenant_id = $1 AND brief_id = $2`, [tenant.id, briefId]));
  expect(await count()).toBe(0);
  const res = await admin.post(`${DB}/brief/${briefId}/statements`, { kind: 'note', body: 'x' });
  await expectApiNotThrottled();
  expect(res.status).toBe(400);
  expect((res.body as { code?: string }).code).toBe('VALIDATION_FAILED');
  expect(await count()).toBe(0);
  await bug('CF-RG-80', {
    symptom: async () => {
      expect(res.body).toEqual({
        code: 'VALIDATION_FAILED',
        message: 'Invalid option: expected one of "decision_maker"|"client_supplied"|"assumption"|"exclusion"',
        requestId: expect.any(String),
      });
    },
    fixed: async () => {
      expect((res.body as { details?: Array<{ path: string }> }).details?.map((d) => d.path)).toEqual(['kind']);
    },
  });
});

test('T-DB-347 · E2 Decide an alternative: `approve` must be a boolean', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const selectionId = await addSelection(admin, p1.id, { itemName: 'Boardroom table, walnut', roomLabel: 'Boardroom', unitPricePaise: '25000000', quantity: 1 });
  await decideSelectionApi(admin, selectionId, 'approved');
  expectStatus(
    await admin.post(`${DB}/selections/${selectionId}/substitutions`, { proposedSpec: 'Boardroom table, oak', reason: 'Lead time', priceDeltaPaise: '-500000', leadTimeDeltaDays: -14 }),
    201,
    'propose alternative',
  );
  const listed = expectStatus(await admin.get<{ items: Array<{ id: string; substitutions: Array<{ id: string; status: string }> }> }>(`${DB}/selections/projects/${p1.id}`), 200, 'read selections');
  const substitutionId = listed.items.find((s) => s.id === selectionId)?.substitutions[0]?.id;
  if (substitutionId === undefined) throw new Error('the alternative was not listed');
  const stored = async (): Promise<{ status: string; price: string }> => {
    const sub = await db.one(`SELECT status FROM projects.selection_substitutions WHERE tenant_id = $1 AND id = $2`, [tenant.id, substitutionId]);
    return { status: String(sub['status']), price: String((await selectionRow(tenant, selectionId))['unit_price_paise']) };
  };
  expect(await stored()).toEqual({ status: 'pending', price: '25000000' });
  const res = await admin.post(`${DB}/substitutions/${substitutionId}/decide`, { approve: 'yes' });
  await expectApiNotThrottled();
  expect(res.status).toBe(400);
  expect((res.body as { code?: string }).code).toBe('VALIDATION_FAILED');
  // still pending, and the price is unchanged
  expect(await stored()).toEqual({ status: 'pending', price: '25000000' });
  await bug('CF-RG-80', {
    symptom: async () => {
      expect(res.body).toEqual({ code: 'VALIDATION_FAILED', message: 'Say whether it is approved.', requestId: expect.any(String) });
    },
    fixed: async () => {
      expect((res.body as { details?: Array<{ path: string }> }).details?.map((d) => d.path)).toEqual(['approve']);
    },
  });
});

/** A brief that is still a draft (version 1, nothing issued), as the plan's fixture. */
async function saveDraftBrief(admin: ReturnType<typeof asApi>, projectId: string): Promise<string> {
  const saved = expectStatus(
    await admin.put<{ id: string; status: string; version: number }>(`${DB}/brief/projects/${projectId}`, { ...(await briefRead(projectId)), scopeSummary: 'Fit-out of level 4' }),
    200,
    'save brief',
  );
  expect(saved).toMatchObject({ status: 'draft', version: 1 });
  return saved.id;
}

test('T-DB-348 · Add a deliverable: a link that is not a web address is refused on its field, and a web address is kept', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const rows = async (name: string): Promise<unknown[]> =>
    (await db.many(`SELECT file_url FROM projects.design_deliverables WHERE tenant_id = $1 AND project_id = $2 AND name = $3`, [tenant.id, p1.id, name])).map((r) => r['file_url']);
  await bug('CF-RG-107', {
    symptom: async () => {
      const res = await admin.post(`${DB}/deliverables/projects/${p1.id}`, { name: `${testId} script link`, fileUrl: 'javascript:alert(1)' });
      expect(res.status).toBe(201);
    },
    fixed: async () => {
      for (const [what, link] of [
        ['a script address', 'javascript:alert(document.cookie)'],
        ['a data address', 'data:text/html,<script>alert(1)</script>'],
        ['a file path', 'C:\\drawings\\gfc.pdf'],
        ['a web address with a space in it', 'https://drive.example.test/a b.pdf'],
      ] as const) {
        const name = `${testId} ${what}`;
        const res = await admin.post<{ code?: string; details?: Array<{ path: string; reason: string }> }>(`${DB}/deliverables/projects/${p1.id}`, { name, fileUrl: link });
        await expectApiNotThrottled();
        expect(res.status, what).toBe(400);
        expect(res.body.code, what).toBe('VALIDATION_FAILED');
        expect(res.body.details, what).toEqual([{ path: 'fileUrl', reason: 'A link to the file is a web address starting http:// or https://, or nothing.' }]);
        expect(await rows(name), `${what}: nothing stored`).toEqual([]);
      }
    },
  });
  // a web address is kept as typed, and no link at all is kept as none
  const kept = `${testId} drive link`;
  expectStatus(await admin.post(`${DB}/deliverables/projects/${p1.id}`, { name: kept, fileUrl: 'https://drive.example.test/gfc-rev2.pdf' }), 201, 'a web address');
  expect(await rows(kept)).toEqual(['https://drive.example.test/gfc-rev2.pdf']);
  const bare = `${testId} no link`;
  expectStatus(await admin.post(`${DB}/deliverables/projects/${p1.id}`, { name: bare }), 201, 'no link');
  expect(await rows(bare)).toEqual(['']);
});
